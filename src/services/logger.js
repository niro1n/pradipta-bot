import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import config from "../config/config.js";
import supabase from "./database.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOG_DIR = path.join(__dirname, "..", "..", "logs");
const SYSTEM_LOG_FILE = path.join(LOG_DIR, "system.log");
const ERROR_LOG_FILE = path.join(LOG_DIR, "error.log");

const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MEMORY_LOGS = 200;
const DEDUPE_WINDOW_MS = 3 * 60 * 1000;
const DB_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const DB_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DB_RETENTION_DAYS = 14;
const DISCORD_BATCH_FLUSH_MS = 1200;

const recentLogs = [];
const dedupeMap = new Map();
const discordLogQueue = [];
let discordFlushTimer = null;
let logDirReady = false;
let discordClient = null;
let dbTableAvailable = true;
let dbRetryAfter = 0;
let lastPruneAt = 0;

function getSecretsList() {
  return [
    config.discord?.token,
    config.supabase?.secretKey,
    config.supabase?.publishableKey,
    config.youtube?.apiKey,
  ].filter((s) => typeof s === "string" && s.length >= 8);
}

export function stripEmojis(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(
      /[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]/gu,
      ""
    )
    .replace(/[↔•・]/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function sanitizeLogText(input) {
  if (input === null || input === undefined) return "";
  let text =
    typeof input === "string"
      ? input
      : input instanceof Error
        ? input.message || String(input)
        : String(input);

  for (const secret of getSecretsList()) {
    text = text.replaceAll(secret, "[REDACTED]");
  }
  return stripEmojis(text);
}

export function extractErrorDetails(error) {
  if (!error) return null;

  const msg = sanitizeLogText(
    typeof error === "string" ? error : error.message || String(error)
  );
  const cause = error?.cause || {};
  const code =
    error?.code ||
    cause?.code ||
    (msg.match(/code=([A-Z0-9_]+)/i)?.[1] ?? null);
  const syscall =
    error?.syscall ||
    cause?.syscall ||
    (msg.match(/syscall=([a-z0-9_]+)/i)?.[1] ?? null);
  const host =
    error?.hostname ||
    cause?.hostname ||
    (msg.match(/host=([a-z0-9.-]+)/i)?.[1] ?? null);
  const endpoint = msg.match(/endpoint=([^\s,)]+)/i)?.[1] ?? null;
  const details = error?.details ? sanitizeLogText(error.details) : null;
  const hint = error?.hint ? sanitizeLogText(error.hint) : null;

  return {
    name: error?.name || "Error",
    message: msg,
    code: code || undefined,
    syscall: syscall || undefined,
    host: host || undefined,
    endpoint: endpoint || undefined,
    details: details || undefined,
    hint: hint || undefined,
  };
}

export function diagnoseErrorCause(message, metadata = null) {
  const combined = `${message || ""} ${JSON.stringify(metadata || {})}`;

  if (
    combined.includes("10062") ||
    combined.includes("Unknown interaction")
  ) {
    return "Interaksi Discord kedaluwarsa karena waktu respons melebihi batas 3 detik Discord API (latensi jaringan container ke Discord terlalu tinggi atau token interaksi sudah habis).";
  }

  if (
    combined.includes("40060") ||
    combined.includes("already been acknowledged")
  ) {
    return "Interaksi sudah direspons sebelumnya (kemungkinan klik ganda atau ada lebih dari satu instance bot yang aktif).";
  }

  if (
    combined.includes("50035") ||
    combined.includes("Invalid Form Body")
  ) {
    return "Payload atau komponen pesan yang dikirim ke Discord API tidak valid (contoh: duplikasi custom_id atau format field melebihi batas).";
  }

  if (
    combined.includes("50001") ||
    combined.includes("50013") ||
    combined.includes("Missing Access") ||
    combined.includes("Missing Permissions")
  ) {
    return "Bot tidak memiliki izin (permission) untuk membaca atau mengirim pesan di channel Discord tersebut.";
  }

  if (
    combined.includes("EAI_AGAIN") ||
    combined.includes("ENOTFOUND") ||
    combined.includes("getaddrinfo")
  ) {
    return "Gagal melakukan resolusi DNS dari server hosting ke domain tujuan (gangguan DNS atau koneksi keluar pada container hosting).";
  }

  if (
    combined.includes("UND_ERR_CONNECT_TIMEOUT") ||
    combined.includes("ETIMEDOUT") ||
    combined.includes("TimeoutError") ||
    combined.includes("AbortError") ||
    combined.includes("aborted due to timeout")
  ) {
    return "Koneksi ke server tujuan melebihi batas waktu (timeout 8-10 detik) karena jaringan container lambat atau server tujuan tidak merespons.";
  }

  if (
    combined.includes("ECONNRESET") ||
    combined.includes("UND_ERR_SOCKET") ||
    combined.includes("socket hang up")
  ) {
    return "Koneksi soket TCP terputus secara tiba-tiba oleh server tujuan atau firewall jaringan hosting (connection reset).";
  }

  if (combined.includes("fetch failed")) {
    return "Permintaan HTTP gagal dikirim dari container server (koneksi jaringan keluar dari server hosting ke endpoint tujuan terputus sementara).";
  }

  if (
    combined.includes("quotaExceeded") ||
    combined.includes("dailyLimitExceeded")
  ) {
    return "Kuota harian YouTube Data API v3 telah mencapai batas maksimal dan bot sedang menerapkan masa jeda (cooldown 30 menit).";
  }

  if (
    combined.includes("bukan TikTok") ||
    combined.includes("bukan YouTube") ||
    combined.includes("tidak valid") ||
    combined.includes("tidak ditemukan") ||
    combined.includes("tidak dikenali")
  ) {
    return "Input URL atau username yang dimasukkan pengguna tidak sesuai format platform atau akun tidak ditemukan secara publik.";
  }

  return null;
}

function sanitizeMetadata(meta) {
  if (!meta || typeof meta !== "object") return null;
  try {
    const raw = JSON.stringify(meta, (_key, value) => {
      if (value instanceof Error) {
        return extractErrorDetails(value);
      }
      if (typeof value === "bigint") {
        return value.toString();
      }
      if (typeof value === "string") {
        return sanitizeLogText(value);
      }
      return value;
    });
    if (!raw || raw === "{}") return null;
    return JSON.parse(sanitizeLogText(raw));
  } catch {
    return null;
  }
}

function shouldThrottle(level, category, message) {
  const now = Date.now();
  if (dedupeMap.size > 500) {
    for (const [k, expiresAt] of dedupeMap.entries()) {
      if (now > expiresAt) dedupeMap.delete(k);
    }
  }

  const key = `${level}:${category}:${message}`;
  const expiresAt = dedupeMap.get(key) || 0;
  if (now < expiresAt) {
    return true;
  }

  dedupeMap.set(key, now + DEDUPE_WINDOW_MS);
  return false;
}

async function ensureLogDir() {
  if (logDirReady) return;
  await mkdir(LOG_DIR, { recursive: true });
  logDirReady = true;
}

async function rotateIfNeeded(filePath) {
  try {
    const info = await stat(filePath);
    if (info.size >= MAX_LOG_FILE_BYTES) {
      await rename(filePath, `${filePath}.1`).catch(() => {});
    }
  } catch {}
}

async function writeToFileLog(entry) {
  try {
    await ensureLogDir();
    const line = `${JSON.stringify(entry)}\n`;

    await rotateIfNeeded(SYSTEM_LOG_FILE);
    await appendFile(SYSTEM_LOG_FILE, line, "utf8");

    if (entry.level === "error" || entry.level === "warn") {
      await rotateIfNeeded(ERROR_LOG_FILE);
      await appendFile(ERROR_LOG_FILE, line, "utf8");
    }
  } catch {}
}

async function pruneOldDatabaseLogs() {
  const now = Date.now();
  if (now - lastPruneAt < DB_PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;

  const cutoffIso = new Date(
    now - DB_RETENTION_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  await supabase
    .from("system_logs")
    .delete()
    .lt("created_at", cutoffIso)
    .catch(() => {});
}

async function writeToDatabaseLog(entry) {
  const now = Date.now();
  if (!dbTableAvailable && now < dbRetryAfter) {
    return;
  }

  try {
    const { error } = await supabase.from("system_logs").insert({
      level: entry.level,
      category: entry.category,
      message: entry.message,
      metadata: entry.metadata,
      created_at: entry.timestamp,
    });

    if (error) {
      if (
        error.code === "PGRST205" ||
        error.code === "42P01" ||
        String(error.message || "").includes("system_logs")
      ) {
        dbTableAvailable = false;
        dbRetryAfter = now + DB_RETRY_COOLDOWN_MS;
      }
      return;
    }

    dbTableAvailable = true;
    pruneOldDatabaseLogs().catch(() => {});
  } catch {}
}

function formatWibTimestamp(isoString) {
  try {
    const date = new Date(isoString);
    const formatted = new Intl.DateTimeFormat("id-ID", {
      timeZone: config.bot?.timezone || "Asia/Jakarta",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date);
    return `${formatted.replace(/\./g, ":")} WIB`;
  } catch {
    return isoString;
  }
}

function formatDiscordLogBlock(entry) {
  const lines = [
    `[${formatWibTimestamp(entry.timestamp)}] [${entry.level.toUpperCase()}] [${entry.category}]`,
    `Pesan    : ${entry.message}`,
  ];

  const location = entry.metadata?.location || null;
  const cause = entry.metadata?.cause || null;

  if (location) {
    lines.push(`Lokasi   : ${location}`);
  }
  if (cause) {
    lines.push(`Penyebab : ${cause}`);
  }

  if (entry.metadata) {
    const restMeta = { ...entry.metadata };
    delete restMeta.location;
    delete restMeta.cause;
    if (Object.keys(restMeta).length > 0) {
      lines.push(`Detail   : ${JSON.stringify(restMeta)}`);
    }
  }

  return lines.join("\n");
}

async function flushDiscordLogQueue() {
  discordFlushTimer = null;
  if (discordLogQueue.length === 0) return;

  const logChannelId = config.channels?.logChannelId;
  if (!logChannelId || !discordClient?.isReady?.()) {
    return;
  }

  const batch = discordLogQueue.splice(0, discordLogQueue.length);

  try {
    const channel =
      discordClient.channels.cache.get(logChannelId) ??
      (await discordClient.channels.fetch(logChannelId).catch(() => null));

    if (!channel || !channel.isTextBased()) return;

    let currentChunk = "";
    for (const entry of batch) {
      const block = formatDiscordLogBlock(entry);
      if (currentChunk.length + block.length + 10 > 1900) {
        if (currentChunk) {
          await channel.send({
            content: `\`\`\`text\n${currentChunk}\n\`\`\``,
            allowedMentions: { parse: [] },
          });
        }
        currentChunk = block;
      } else {
        currentChunk = currentChunk ? `${currentChunk}\n\n${block}` : block;
      }
    }

    if (currentChunk) {
      await channel.send({
        content: `\`\`\`text\n${currentChunk}\n\`\`\``,
        allowedMentions: { parse: [] },
      });
    }
  } catch {}
}

function enqueueDiscordLog(entry) {
  const logChannelId = config.channels?.logChannelId;
  if (!logChannelId) return;

  if (discordLogQueue.length > 50) {
    discordLogQueue.shift();
  }
  discordLogQueue.push(entry);

  if (!discordClient?.isReady?.()) {
    return;
  }

  if (!discordFlushTimer) {
    discordFlushTimer = setTimeout(() => {
      flushDiscordLogQueue().catch(() => {});
    }, DISCORD_BATCH_FLUSH_MS);
    discordFlushTimer.unref?.();
  }
}

function recordEntry(
  level,
  category,
  rawMessage,
  metadata = null,
  { persistDb = level !== "info", sendDiscord = level !== "info" || persistDb } = {}
) {
  const timestamp = new Date().toISOString();
  const cleanCategory = stripEmojis(String(category || "SYSTEM"))
    .replace(/^\[|\]$/g, "")
    .trim()
    .toUpperCase();
  const message = sanitizeLogText(rawMessage);
  const baseMeta = sanitizeMetadata(metadata) || {};

  if (level === "error" || level === "warn") {
    const autoCause = baseMeta.cause || diagnoseErrorCause(message, baseMeta);
    if (autoCause) {
      baseMeta.cause = sanitizeLogText(autoCause);
    }
  }

  const cleanMeta = Object.keys(baseMeta).length > 0 ? baseMeta : null;

  const entry = {
    timestamp,
    level,
    category: cleanCategory,
    message,
    metadata: cleanMeta,
  };

  if (recentLogs.length >= MAX_MEMORY_LOGS) {
    recentLogs.shift();
  }
  recentLogs.push(entry);

  const metaSuffix = cleanMeta ? ` | ${JSON.stringify(cleanMeta)}` : "";
  const formattedLine = `[${cleanCategory}] ${message}${metaSuffix}`;

  if (level === "error") {
    console.error(formattedLine);
  } else if (level === "warn") {
    console.warn(formattedLine);
  } else {
    console.log(formattedLine);
  }

  const throttled =
    (level === "error" || level === "warn") &&
    shouldThrottle(level, cleanCategory, message);

  writeToFileLog(entry).catch(() => {});

  if (persistDb && !throttled) {
    writeToDatabaseLog(entry).catch(() => {});
  }

  if (sendDiscord && !throttled) {
    enqueueDiscordLog(entry);
  }

  return entry;
}

export function attachLoggerClient(client) {
  discordClient = client;
  if (discordLogQueue.length > 0 && !discordFlushTimer) {
    discordFlushTimer = setTimeout(() => {
      flushDiscordLogQueue().catch(() => {});
    }, 500);
    discordFlushTimer.unref?.();
  }
}

export function getRecentLogs({ level = null, category = null, limit = 50 } = {}) {
  let list = recentLogs;
  if (level) {
    list = list.filter((item) => item.level === level);
  }
  if (category) {
    const target = category.toUpperCase();
    list = list.filter((item) => item.category === target);
  }
  return list.slice(-Math.max(1, limit));
}

export const logger = {
  info(category, message, metadata = null, options = {}) {
    return recordEntry("info", category, message, metadata, options);
  },
  warn(category, message, metadata = null, options = {}) {
    return recordEntry("warn", category, message, metadata, {
      persistDb: true,
      sendDiscord: true,
      ...options,
    });
  },
  error(category, message, metadata = null, options = {}) {
    return recordEntry("error", category, message, metadata, {
      persistDb: true,
      sendDiscord: true,
      ...options,
    });
  },
};

export default logger;
