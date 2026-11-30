import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import config from "../config/config.js";
import supabase from "./database.js";
import logger from "./logger.js";
import { resolveYouTubeChannel } from "./youtube.js";
import { resolveTikTokAccount } from "./tiktok.js";
import { fetchStreamerStats } from "./presenceService.js";

const PANEL_TITLE = "STREAM REGISTRATION";
const LEGACY_PANEL_TITLES = new Set([
  "STREAM REGISTRATION",
  "Stream Registration",
  "STREAM NOTIFICATION REGISTRATION",
]);

const EMBED_COLOR = 0x2b2d31;
const SUCCESS_COLOR = 0x2ecc71;
const DANGER_COLOR = 0xed4245;

const SELECTION_TTL_MS = 60 * 60 * 1000;
const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const OWNED_ACCOUNT_CACHE_TTL_MS = 30 * 60 * 1000;

export const selectedPlatforms = new Map();
export const pendingRegistrations = new Map();
const ownedAccountsCache = new Map();
const memberCacheByDiscordId = new Map();
const activeEphemeralByUser = new Map();
const STREAMERS_CACHE_TTL_MS = 30 * 1000;
let cachedRegisteredStreamers = null;
let cachedStreamersFetchedAt = 0;
let panelRefreshPromise = null;

function pruneExpiredStates() {
  const now = Date.now();
  for (const [key, value] of selectedPlatforms.entries()) {
    if (!value || now > value.expiresAt) {
      selectedPlatforms.delete(key);
    }
  }
  for (const [key, value] of pendingRegistrations.entries()) {
    if (!value || now > value.expiresAt) {
      pendingRegistrations.delete(key);
    }
  }
  for (const [key, value] of ownedAccountsCache.entries()) {
    if (!value || now > value.expiresAt) {
      ownedAccountsCache.delete(key);
    }
  }
}

export async function registerActiveEphemeral(
  discordUserId,
  interaction,
  autoDeleteMs = 0
) {
  if (!discordUserId || !interaction) return;

  const existing = activeEphemeralByUser.get(discordUserId);
  if (existing) {
    if (existing.timer) clearTimeout(existing.timer);
    if (existing.interaction && existing.interaction !== interaction) {
      existing.interaction.deleteReply?.().catch(() => {});
    }
  }

  let timer = null;
  if (autoDeleteMs > 0) {
    timer = setTimeout(() => {
      const current = activeEphemeralByUser.get(discordUserId);
      if (current?.interaction === interaction) {
        activeEphemeralByUser.delete(discordUserId);
      }
      interaction.deleteReply?.().catch(() => {});
    }, autoDeleteMs);
    timer.unref?.();
  }

  activeEphemeralByUser.set(discordUserId, { interaction, timer });
}

export function scheduleEphemeralAutoDelete(
  discordUserId,
  interaction,
  autoDeleteMs
) {
  if (!discordUserId || !interaction || autoDeleteMs <= 0) return;

  const existing = activeEphemeralByUser.get(discordUserId);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }

  const targetInteraction = existing?.interaction || interaction;
  const timer = setTimeout(() => {
    const current = activeEphemeralByUser.get(discordUserId);
    if (current?.interaction === targetInteraction) {
      activeEphemeralByUser.delete(discordUserId);
    }
    targetInteraction.deleteReply?.().catch(() => {});
  }, autoDeleteMs);
  timer.unref?.();

  activeEphemeralByUser.set(discordUserId, {
    interaction: targetInteraction,
    timer,
  });
}

export async function handleCloseEphemeral(interaction) {
  await interaction.deferUpdate();
  const existing = activeEphemeralByUser.get(interaction.user.id);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  activeEphemeralByUser.delete(interaction.user.id);
  await interaction.deleteReply?.().catch(() => {});
}

export function setSelectedPlatform(discordUserId, platform) {
  pruneExpiredStates();
  selectedPlatforms.set(discordUserId, {
    platform,
    expiresAt: Date.now() + SELECTION_TTL_MS,
  });
}

export function getSelectedPlatform(discordUserId) {
  pruneExpiredStates();
  const entry = selectedPlatforms.get(discordUserId);
  if (!entry || Date.now() > entry.expiresAt) {
    selectedPlatforms.delete(discordUserId);
    return null;
  }
  return entry.platform;
}

export function clearUserRegistrationState(discordUserId) {
  pendingRegistrations.delete(discordUserId);
}

function cacheOwnedAccount(discordUserId, account) {
  if (!discordUserId || !account?.id) return;
  ownedAccountsCache.set(`${discordUserId}:${account.id}`, {
    account,
    expiresAt: Date.now() + OWNED_ACCOUNT_CACHE_TTL_MS,
  });
}

function getCachedOwnedAccount(discordUserId, accountId) {
  pruneExpiredStates();
  const key = `${discordUserId}:${accountId}`;
  const entry = ownedAccountsCache.get(key);
  if (!entry || Date.now() > entry.expiresAt) {
    ownedAccountsCache.delete(key);
    return null;
  }
  return entry.account;
}

function removeCachedOwnedAccount(discordUserId, accountId) {
  ownedAccountsCache.delete(`${discordUserId}:${accountId}`);
}

function formatPlatformName(platform) {
  return platform === "youtube" ? "YouTube" : "TikTok";
}

export function updateRegisteredStreamersCache(accounts) {
  if (!Array.isArray(accounts)) return;
  cachedRegisteredStreamers = accounts;
  cachedStreamersFetchedAt = Date.now();
}

async function fetchRegisteredStreamers({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (
    !forceRefresh &&
    Array.isArray(cachedRegisteredStreamers) &&
    now - cachedStreamersFetchedAt < STREAMERS_CACHE_TTL_MS
  ) {
    return cachedRegisteredStreamers;
  }

  const { data: accounts, error } = await supabase
    .from("stream_accounts")
    .select(
      "id, member_id, platform, username, profile_url, is_live, family_members(discord_user_id, discord_username)"
    )
    .eq("is_active", true)
    .order("created_at", { ascending: true });

  if (error || !accounts) {
    if (error) {
      logger.error(
        "REGISTRATION",
        `Gagal memuat daftar streamer dari Supabase: ${error.message}`,
        {
          location: "src/services/registration.js -> fetchRegisteredStreamers",
          errorDetails: error.details || error.message,
          usingCachedFallback: Array.isArray(cachedRegisteredStreamers),
        }
      );
    }
    return cachedRegisteredStreamers || [];
  }

  updateRegisteredStreamersCache(accounts);
  return accounts;
}

const STREAMERS_PAGE_SIZE = 15;

export function buildRegistrationPanelPayload(accounts = []) {
  const youtubeAccounts = accounts.filter((a) => a.platform === "youtube");
  const tiktokAccounts = accounts.filter((a) => a.platform === "tiktok");
  const uniqueMemberIds = new Set(
    accounts
      .map((a) => a.member_id || a.family_members?.discord_user_id)
      .filter(Boolean)
  );

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(PANEL_TITLE)
    .setDescription(
      "Daftarkan akun YouTube atau TikTok kamu cukup satu kali biar notifikasi live dan konten baru otomatis dikirim ke server."
    )
    .addFields(
      {
        name: "TOTAL STREAMERS",
        value: `${uniqueMemberIds.size} Streamer`,
        inline: true,
      },
      {
        name: "YOUTUBE",
        value: `${youtubeAccounts.length} Channel`,
        inline: true,
      },
      {
        name: "TIKTOK",
        value: `${tiktokAccounts.length} Akun`,
        inline: true,
      }
    );

  const selectRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId("reg_select_platform")
      .setPlaceholder("Select Platform")
      .addOptions(
        {
          label: "YouTube",
          value: "youtube",
        },
        {
          label: "TikTok",
          value: "tiktok",
        }
      )
  );

  const buttonRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("reg_open_modal")
      .setLabel("Register Account")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId("reg_my_accounts")
      .setLabel("My Accounts")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("reg_view_streamers")
      .setLabel("Streamers")
      .setStyle(ButtonStyle.Secondary)
  );

  return {
    embeds: [embed],
    components: [selectRow, buttonRow],
    allowedMentions: {
      parse: [],
    },
  };
}

export async function handleViewStreamers(
  interaction,
  { platformFilter = "all", page = 0, inlineUpdate = false } = {}
) {
  const hasWarmCache = Array.isArray(cachedRegisteredStreamers);
  let allAccounts;

  if (hasWarmCache) {
    allAccounts = cachedRegisteredStreamers;
    if (Date.now() - cachedStreamersFetchedAt >= STREAMERS_CACHE_TTL_MS) {
      fetchRegisteredStreamers({ forceRefresh: true }).catch(() => {});
    }
  } else {
    if (inlineUpdate) {
      await interaction.deferUpdate();
    } else {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await registerActiveEphemeral(interaction.user.id, interaction);
    }
    allAccounts = await fetchRegisteredStreamers({ forceRefresh: true });
  }

  const youtubeAccounts = allAccounts.filter((a) => a.platform === "youtube");
  const tiktokAccounts = allAccounts.filter((a) => a.platform === "tiktok");

  const activeFilter = ["all", "youtube", "tiktok"].includes(platformFilter)
    ? platformFilter
    : "all";

  const filtered =
    activeFilter === "youtube"
      ? youtubeAccounts
      : activeFilter === "tiktok"
        ? tiktokAccounts
        : allAccounts;

  const totalPages = Math.max(
    1,
    Math.ceil(filtered.length / STREAMERS_PAGE_SIZE)
  );
  const safePage = Math.min(Math.max(0, Number(page) || 0), totalPages - 1);
  const startIdx = safePage * STREAMERS_PAGE_SIZE;
  const pageItems = filtered.slice(startIdx, startIdx + STREAMERS_PAGE_SIZE);

  const lines =
    pageItems.length === 0
      ? ["Belum ada streamer terdaftar."]
      : pageItems.map((acc, i) => {
          const num = startIdx + i + 1;
          const discordId = acc.family_members?.discord_user_id;
          const ownerTag = discordId
            ? `<@${discordId}>`
            : acc.family_members?.discord_username || acc.username;
          const platformBadge =
            activeFilter === "all"
              ? ` · \`${formatPlatformName(acc.platform)}\``
              : "";
          const liveBadge = acc.is_live ? " · `LIVE`" : "";
          return `${num}. ${ownerTag} · [${acc.username}](${acc.profile_url})${platformBadge}${liveBadge}`;
        });

  const titleSuffix =
    activeFilter === "youtube"
      ? ` — YOUTUBE (${youtubeAccounts.length})`
      : activeFilter === "tiktok"
        ? ` — TIKTOK (${tiktokAccounts.length})`
        : ` (${allAccounts.length} AKUN)`;

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(`REGISTERED STREAMERS${titleSuffix}`)
    .setDescription(lines.join("\n"));

  if (totalPages > 1) {
    embed.setFooter({
      text: `HALAMAN ${safePage + 1} DARI ${totalPages}`,
    });
  }

  const filterRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("reg_streamers_tab:all:0:tab")
      .setLabel(`All (${allAccounts.length})`)
      .setStyle(
        activeFilter === "all" ? ButtonStyle.Primary : ButtonStyle.Secondary
      ),
    new ButtonBuilder()
      .setCustomId("reg_streamers_tab:youtube:0:tab")
      .setLabel(`YouTube (${youtubeAccounts.length})`)
      .setStyle(
        activeFilter === "youtube" ? ButtonStyle.Primary : ButtonStyle.Secondary
      ),
    new ButtonBuilder()
      .setCustomId("reg_streamers_tab:tiktok:0:tab")
      .setLabel(`TikTok (${tiktokAccounts.length})`)
      .setStyle(
        activeFilter === "tiktok" ? ButtonStyle.Primary : ButtonStyle.Secondary
      ),
    new ButtonBuilder()
      .setCustomId("reg_close_ephemeral")
      .setLabel("Close")
      .setStyle(ButtonStyle.Secondary)
  );

  const components = [filterRow];

  if (totalPages > 1) {
    const pageRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`reg_streamers_tab:${activeFilter}:${safePage - 1}:prev`)
        .setLabel("Prev")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage <= 0),
      new ButtonBuilder()
        .setCustomId(`reg_streamers_tab:${activeFilter}:${safePage + 1}:next`)
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(safePage >= totalPages - 1)
    );
    components.push(pageRow);
  }

  if (hasWarmCache) {
    if (inlineUpdate) {
      await interaction.update({
        content: null,
        embeds: [embed],
        components,
        allowedMentions: {
          parse: [],
        },
      });
    } else {
      await interaction.reply({
        embeds: [embed],
        components,
        flags: MessageFlags.Ephemeral,
        allowedMentions: {
          parse: [],
        },
      });
      await registerActiveEphemeral(interaction.user.id, interaction);
    }
  } else {
    await interaction.editReply({
      content: null,
      embeds: [embed],
      components,
      allowedMentions: {
        parse: [],
      },
    });
  }

  scheduleEphemeralAutoDelete(interaction.user.id, interaction, 60000);
}

async function performRegistrationPanelSync(client) {
  const channelId = config.channels.registerChannelId;
  if (!channelId) {
    logger.warn(
      "REGISTRATION",
      "REGISTER_CHANNEL_ID belum dikonfigurasi, melewati inisialisasi panel."
    );
    return null;
  }

  const channel =
    client.channels.cache.get(channelId) ??
    (await client.channels.fetch(channelId).catch(() => null));

  if (!channel || !channel.isTextBased()) {
    logger.error(
      "REGISTRATION",
      `Channel registrasi (${channelId}) tidak ditemukan atau bukan text channel.`,
      { channelId }
    );
    return null;
  }

  const registeredAccounts = await fetchRegisteredStreamers({
    forceRefresh: true,
  });
  fetchStreamerStats().catch(() => {});
  const payload = buildRegistrationPanelPayload(registeredAccounts);

  let messages;
  try {
    messages = await channel.messages.fetch({ limit: 25 });
  } catch (err) {
    logger.warn(
      "REGISTRATION",
      `Gagal membaca daftar pesan di #${channel.name}: ${err.message}`,
      { channelId }
    );
    return null;
  }

  const matchingPanels = [...messages.values()]
    .filter(
      (msg) =>
        msg.author?.id === client.user.id &&
        LEGACY_PANEL_TITLES.has(msg.embeds?.[0]?.title)
    )
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp);

  if (matchingPanels.length > 0) {
    const [primaryPanel, ...duplicates] = matchingPanels;
    if (duplicates.length > 0) {
      await Promise.all(duplicates.map((dup) => dup.delete().catch(() => {})));
    }

    const updatedPanel = await primaryPanel.edit(payload);
    logger.info(
      "REGISTRATION",
      `Panel registrasi diperbarui di #${channel.name} (id: ${updatedPanel.id}).`
    );
    return updatedPanel;
  }

  const created = await channel.send(payload);
  logger.info(
    "REGISTRATION",
    `Panel registrasi baru dibuat di #${channel.name} (id: ${created.id}).`,
    { messageId: created.id },
    { persistDb: true }
  );
  return created;
}

export async function ensureRegistrationPanel(client) {
  if (panelRefreshPromise) {
    return panelRefreshPromise;
  }

  panelRefreshPromise = performRegistrationPanelSync(client).finally(() => {
    panelRefreshPromise = null;
  });

  return panelRefreshPromise;
}

async function resolveFamilyMemberByDiscordId(discordUserId) {
  const cached = memberCacheByDiscordId.get(discordUserId);
  if (cached) return cached;

  const { data: member } = await supabase
    .from("family_members")
    .select("id, discord_user_id, discord_username")
    .eq("discord_user_id", discordUserId)
    .maybeSingle();

  if (member) {
    if (memberCacheByDiscordId.size > 500) {
      memberCacheByDiscordId.clear();
    }
    memberCacheByDiscordId.set(discordUserId, member);
  }

  return member || null;
}

export async function getOrCreateFamilyMember(discordUser) {
  const discordUserId = discordUser.id;
  const discordUsername = discordUser.tag || discordUser.username;

  const { data: existing, error: fetchError } = await supabase
    .from("family_members")
    .select("*")
    .eq("discord_user_id", discordUserId)
    .maybeSingle();

  if (fetchError) {
    throw new Error(`Gagal memeriksa data anggota: ${fetchError.message}`);
  }

  if (existing) {
    if (existing.discord_username !== discordUsername) {
      await supabase
        .from("family_members")
        .update({ discord_username: discordUsername })
        .eq("id", existing.id);
      existing.discord_username = discordUsername;
    }
    memberCacheByDiscordId.set(discordUserId, existing);
    return existing;
  }

  const { data: created, error: insertError } = await supabase
    .from("family_members")
    .insert({
      discord_user_id: discordUserId,
      discord_username: discordUsername,
    })
    .select("*")
    .single();

  if (insertError) {
    throw new Error(`Gagal menyimpan data anggota: ${insertError.message}`);
  }

  memberCacheByDiscordId.set(discordUserId, created);
  return created;
}

async function findExistingStreamAccount({
  platform,
  platformUserId,
  username,
  excludeAccountId = null,
}) {
  const normalizedUsername = String(username || "").trim();
  const normalizedPlatformId = String(platformUserId || "").trim();

  let query = supabase
    .from("stream_accounts")
    .select("id, member_id, platform, username, platform_user_id")
    .eq("platform", platform);

  if (excludeAccountId) {
    query = query.neq("id", excludeAccountId);
  }

  if (normalizedPlatformId && normalizedUsername) {
    query = query.or(
      `platform_user_id.eq.${normalizedPlatformId},username.ilike.${normalizedUsername}`
    );
  } else if (normalizedPlatformId) {
    query = query.eq("platform_user_id", normalizedPlatformId);
  } else if (normalizedUsername) {
    query = query.ilike("username", normalizedUsername);
  }

  const { data: accounts, error } = await query.limit(1);
  if (error) {
    throw new Error(`Gagal memeriksa duplikasi akun: ${error.message}`);
  }

  return accounts?.[0] || null;
}

async function resolvePlatformAccount(platform, rawInput) {
  if (platform === "youtube") {
    return resolveYouTubeChannel(rawInput);
  }
  if (platform === "tiktok") {
    return resolveTikTokAccount(rawInput);
  }
  throw new Error("Platform tidak didukung.");
}

export async function handlePlatformSelect(interaction) {
  const platform = interaction.values?.[0];
  if (!["youtube", "tiktok"].includes(platform)) {
    await interaction.reply({
      content: "Pilihan platform nggak valid.",
      flags: MessageFlags.Ephemeral,
    });
    await registerActiveEphemeral(interaction.user.id, interaction, 5000);
    return;
  }

  setSelectedPlatform(interaction.user.id, platform);
  await interaction.deferUpdate();
}

export async function handleOpenRegisterModal(interaction) {
  const platform = getSelectedPlatform(interaction.user.id);

  if (!platform) {
    await interaction.reply({
      content:
        "Pilih platform (**YouTube** atau **TikTok**) dulu di menu **Select Platform**.",
      flags: MessageFlags.Ephemeral,
    });
    await registerActiveEphemeral(interaction.user.id, interaction, 5000);
    return;
  }

  const label = formatPlatformName(platform);

  const modal = new ModalBuilder()
    .setCustomId(`reg_modal:${platform}`)
    .setTitle(`REGISTER ${label.toUpperCase()} ACCOUNT`);

  const placeholder =
    platform === "youtube"
      ? "@username atau https://www.youtube.com/@username"
      : "@username atau https://www.tiktok.com/@username";

  const input = new TextInputBuilder()
    .setCustomId("account_input")
    .setLabel(`USERNAME ATAU URL ${label.toUpperCase()}`)
    .setStyle(TextInputStyle.Short)
    .setPlaceholder(placeholder)
    .setRequired(true)
    .setMaxLength(200);

  modal.addComponents(new ActionRowBuilder().addComponents(input));
  await interaction.showModal(modal);
}

export async function handleRegisterModalSubmit(interaction, platform) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await registerActiveEphemeral(interaction.user.id, interaction);

  if (!["youtube", "tiktok"].includes(platform)) {
    await interaction.editReply({
      content: "Platform nggak valid, silakan coba lagi dari panel.",
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 6000);
    return;
  }

  const rawInput = interaction.fields.getTextInputValue("account_input");
  const resolved = await resolvePlatformAccount(platform, rawInput);

  const duplicate = await findExistingStreamAccount({
    platform: resolved.platform,
    platformUserId: resolved.platformUserId,
    username: resolved.username,
  });

  if (duplicate) {
    await interaction.editReply({
      content: `Akun ${formatPlatformName(platform)} \`${resolved.username}\` udah terdaftar.`,
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 6000);
    return;
  }

  pendingRegistrations.set(interaction.user.id, {
    discordUserId: interaction.user.id,
    ...resolved,
    expiresAt: Date.now() + CONFIRMATION_TTL_MS,
  });

  const confirmEmbed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle("CONFIRM STREAM ACCOUNT")
    .setDescription(
      "Cek lagi detail akun di bawah sebelum disimpan."
    )
    .addFields(
      {
        name: "PLATFORM",
        value: formatPlatformName(resolved.platform),
        inline: true,
      },
      {
        name: "ACCOUNT",
        value: `[${resolved.username}](${resolved.profileUrl})`,
        inline: true,
      },
      {
        name: "MONITORING",
        value: "Active",
        inline: true,
      }
    );

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("reg_confirm_yes")
      .setLabel("Confirm")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId("reg_confirm_no")
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Secondary)
  );

  await interaction.editReply({
    embeds: [confirmEmbed],
    components: [row],
  });
}

export async function handleConfirmRegistration(interaction, confirmed) {
  await interaction.deferUpdate();

  if (!confirmed) {
    clearUserRegistrationState(interaction.user.id);
    await interaction.editReply({
      content: "Pendaftaran akun dibatalkan.",
      embeds: [],
      components: [],
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 4000);
    return;
  }

  pruneExpiredStates();
  const pending = pendingRegistrations.get(interaction.user.id);

  if (
    !pending ||
    pending.discordUserId !== interaction.user.id ||
    Date.now() > pending.expiresAt
  ) {
    clearUserRegistrationState(interaction.user.id);
    await interaction.editReply({
      content:
        "Sesi konfirmasi udah habis, silakan ulangi dari panel.",
      embeds: [],
      components: [],
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 5000);
    return;
  }

  const memberRecord = await getOrCreateFamilyMember(interaction.user);

  const duplicate = await findExistingStreamAccount({
    platform: pending.platform,
    platformUserId: pending.platformUserId,
    username: pending.username,
  });

  if (duplicate) {
    clearUserRegistrationState(interaction.user.id);
    await interaction.editReply({
      content: `Akun ${formatPlatformName(pending.platform)} \`${pending.username}\` udah terdaftar.`,
      embeds: [],
      components: [],
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 6000);
    return;
  }

  const { data: insertedAccount, error: insertError } = await supabase
    .from("stream_accounts")
    .insert({
      member_id: memberRecord.id,
      platform: pending.platform,
      username: pending.username,
      profile_url: pending.profileUrl,
      platform_user_id: pending.platformUserId,
      is_active: true,
      is_live: false,
    })
    .select("*")
    .single();

  clearUserRegistrationState(interaction.user.id);

  if (insertError) {
    throw new Error(`Gagal menyimpan akun ke database: ${insertError.message}`);
  }

  if (insertedAccount) {
    cacheOwnedAccount(interaction.user.id, insertedAccount);
    logger.info(
      "REGISTRATION",
      `Akun baru terdaftar: ${pending.platform}:${pending.username} oleh ${interaction.user.username}`,
      {
        accountId: insertedAccount.id,
        platform: pending.platform,
        username: pending.username,
        discordUserId: interaction.user.id,
      },
      { persistDb: true }
    );
  }

  if (interaction.client) {
    ensureRegistrationPanel(interaction.client).catch(() => {});
  }

  const successEmbed = new EmbedBuilder()
    .setColor(SUCCESS_COLOR)
    .setTitle("ACCOUNT REGISTERED")
    .setDescription(
      "Akun berhasil didaftarkan. Notifikasi bakal otomatis dikirim waktu kamu mulai live."
    )
    .addFields(
      {
        name: "PLATFORM",
        value: formatPlatformName(pending.platform),
        inline: true,
      },
      {
        name: "ACCOUNT",
        value: `[${pending.username}](${pending.profileUrl})`,
        inline: true,
      },
      {
        name: "STATUS",
        value: "Active",
        inline: true,
      }
    );

  const actionRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("reg_my_accounts_inline")
      .setLabel("My Accounts")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId("reg_close_ephemeral")
      .setLabel("Close")
      .setStyle(ButtonStyle.Secondary)
  );

  await interaction.editReply({
    content: null,
    embeds: [successEmbed],
    components: [actionRow],
  });

  scheduleEphemeralAutoDelete(interaction.user.id, interaction, 15000);
}

export async function buildMyAccountsPayload(
  discordUser,
  { selectedAccountId = null, notice = null } = {}
) {
  const member = await resolveFamilyMemberByDiscordId(discordUser.id);

  const emptyEmbed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle("MY ACCOUNTS")
    .setDescription(
      notice
        ? `${notice}\n\nBelum ada akun yang terdaftar. Pilih platform di panel lalu klik **Register Account**.`
        : "Belum ada akun yang terdaftar. Pilih platform di panel lalu klik **Register Account**."
    );

  const closeOnlyRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("reg_close_ephemeral")
      .setLabel("Close")
      .setStyle(ButtonStyle.Secondary)
  );

  if (!member) {
    return {
      isEmpty: true,
      payload: {
        content: null,
        embeds: [emptyEmbed],
        components: [closeOnlyRow],
      },
    };
  }

  const { data: accounts, error } = await supabase
    .from("stream_accounts")
    .select("*")
    .eq("member_id", member.id)
    .order("created_at", { ascending: true });

  if (error) {
    throw new Error(`Gagal memuat daftar akun: ${error.message}`);
  }

  if (!accounts || accounts.length === 0) {
    return {
      isEmpty: true,
      payload: {
        content: null,
        embeds: [emptyEmbed],
        components: [closeOnlyRow],
      },
    };
  }

  for (const acc of accounts) {
    cacheOwnedAccount(discordUser.id, acc);
  }

  const activeAccount =
    accounts.find((a) => a.id === selectedAccountId) || accounts[0];

  const baseDesc =
    "Daftar akun streaming yang terhubung ke Discord kamu.";
  const description = notice ? `*${notice}*\n\n${baseDesc}` : baseDesc;

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle("MY ACCOUNTS")
    .setDescription(description);

  for (const [idx, acc] of accounts.entries()) {
    const platformLabel = formatPlatformName(acc.platform).toUpperCase();
    const liveBadge = acc.is_live ? "LIVE" : "Offline";
    const isSelected = acc.id === activeAccount.id;
    const prefix = isSelected && accounts.length > 1 ? "▸ " : "";

    embed.addFields({
      name: `${prefix}${idx + 1}. ${platformLabel}`,
      value: `[${acc.username}](${acc.profile_url})\n\`Active · ${liveBadge}\``,
      inline: true,
    });
  }

  const components = [];

  if (accounts.length > 1) {
    const options = accounts.slice(0, 25).map((acc, idx) => ({
      label: `${idx + 1}. ${formatPlatformName(acc.platform)} — ${acc.username}`,
      value: acc.id,
      default: acc.id === activeAccount.id,
    }));

    components.push(
      new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId("acc_manage_select")
          .setPlaceholder("Select Account")
          .addOptions(options)
      )
    );
  }

  const actionRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`acc_edit_btn:${activeAccount.id}`)
      .setLabel("Edit")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`acc_delete_btn:${activeAccount.id}`)
      .setLabel("Remove")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId("reg_close_ephemeral")
      .setLabel("Close")
      .setStyle(ButtonStyle.Secondary)
  );

  components.push(actionRow);

  return {
    isEmpty: false,
    payload: {
      content: null,
      embeds: [embed],
      components,
    },
  };
}

export async function handleMyAccounts(
  interaction,
  { inlineUpdate = false } = {}
) {
  if (inlineUpdate) {
    await interaction.deferUpdate();
  } else {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await registerActiveEphemeral(interaction.user.id, interaction);
  }

  const { isEmpty, payload } = await buildMyAccountsPayload(interaction.user);
  await interaction.editReply(payload);

  if (isEmpty) {
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 8000);
  } else {
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 60000);
  }
}

export async function handleManageAccountSelect(interaction) {
  await interaction.deferUpdate();
  const accountId = interaction.values?.[0];
  const { payload } = await buildMyAccountsPayload(interaction.user, {
    selectedAccountId: accountId,
  });
  await interaction.editReply(payload);
  scheduleEphemeralAutoDelete(interaction.user.id, interaction, 60000);
}

export async function getVerifiedOwnedAccount(discordUserId, accountId) {
  if (!discordUserId || !accountId) {
    return { member: null, account: null };
  }

  const member = await resolveFamilyMemberByDiscordId(discordUserId);
  if (!member) {
    return { member: null, account: null };
  }

  const { data: account } = await supabase
    .from("stream_accounts")
    .select("*")
    .eq("id", accountId)
    .eq("member_id", member.id)
    .maybeSingle();

  if (account) {
    cacheOwnedAccount(discordUserId, account);
  }

  return { member, account };
}

export async function handleEditAccountSelect(
  interaction,
  explicitAccountId = null
) {
  const accountId = explicitAccountId || interaction.values?.[0];
  if (!accountId) {
    await interaction.reply({
      content: "Akun yang dipilih tidak valid.",
      flags: MessageFlags.Ephemeral,
    });
    await registerActiveEphemeral(interaction.user.id, interaction, 5000);
    return;
  }

  let account = getCachedOwnedAccount(interaction.user.id, accountId);
  if (!account) {
    const verified = await getVerifiedOwnedAccount(
      interaction.user.id,
      accountId
    );
    account = verified.account;
  }

  if (!account) {
    await interaction.reply({
      content: "Akun tidak ditemukan atau kamu tidak memiliki akses ke akun ini.",
      flags: MessageFlags.Ephemeral,
    });
    await registerActiveEphemeral(interaction.user.id, interaction, 5000);
    return;
  }

  const label = formatPlatformName(account.platform);
  const modal = new ModalBuilder()
    .setCustomId(`acc_edit_modal:${account.id}`)
    .setTitle(`EDIT ${label.toUpperCase()} ACCOUNT`);

  const input = new TextInputBuilder()
    .setCustomId("account_input")
    .setLabel(`USERNAME ATAU URL ${label.toUpperCase()}`)
    .setStyle(TextInputStyle.Short)
    .setValue(account.profile_url || account.username)
    .setRequired(true)
    .setMaxLength(200);

  modal.addComponents(new ActionRowBuilder().addComponents(input));
  await interaction.showModal(modal);
}

export async function handleEditAccountModalSubmit(interaction, accountId) {
  const canUpdateInPlace =
    typeof interaction.isFromMessage === "function" &&
    interaction.isFromMessage();

  if (canUpdateInPlace) {
    await interaction.deferUpdate();
  } else {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await registerActiveEphemeral(interaction.user.id, interaction);
  }

  const { member, account } = await getVerifiedOwnedAccount(
    interaction.user.id,
    accountId
  );

  if (!member || !account) {
    await interaction.editReply({
      content: "Akses ditolak: akun ini bukan milik kamu atau sudah dihapus.",
      embeds: [],
      components: [],
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 5000);
    return;
  }

  const rawInput = interaction.fields.getTextInputValue("account_input");
  const resolved = await resolvePlatformAccount(account.platform, rawInput);

  const duplicate = await findExistingStreamAccount({
    platform: account.platform,
    platformUserId: resolved.platformUserId,
    username: resolved.username,
    excludeAccountId: account.id,
  });

  if (duplicate) {
    if (canUpdateInPlace) {
      const { payload } = await buildMyAccountsPayload(interaction.user, {
        selectedAccountId: account.id,
        notice: `Akun ${formatPlatformName(account.platform)} ${resolved.username} sudah terdaftar.`,
      });
      await interaction.editReply(payload);
    } else {
      await interaction.editReply({
        content: `Akun ${formatPlatformName(account.platform)} \`${resolved.username}\` sudah terdaftar pada akun lain.`,
      });
    }
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 15000);
    return;
  }

  const { data: updated, error } = await supabase
    .from("stream_accounts")
    .update({
      username: resolved.username,
      profile_url: resolved.profileUrl,
      platform_user_id: resolved.platformUserId,
      is_live: false,
      last_checked_at: null,
    })
    .eq("id", account.id)
    .eq("member_id", member.id)
    .select("*")
    .single();

  if (error || !updated) {
    throw new Error(
      `Gagal memperbarui akun: ${error?.message || "Unauthorized"}`
    );
  }

  cacheOwnedAccount(interaction.user.id, updated);
  logger.info(
    "REGISTRATION",
    `Akun diperbarui: ${updated.platform}:${account.username} -> ${updated.username} oleh ${interaction.user.username}`,
    {
      accountId: updated.id,
      platform: updated.platform,
      oldUsername: account.username,
      newUsername: updated.username,
      discordUserId: interaction.user.id,
    },
    { persistDb: true }
  );

  if (interaction.client) {
    ensureRegistrationPanel(interaction.client).catch(() => {});
  }

  const { payload } = await buildMyAccountsPayload(interaction.user, {
    selectedAccountId: updated.id,
    notice: `Akun ${formatPlatformName(updated.platform)} diperbarui menjadi ${updated.username}.`,
  });
  await interaction.editReply(payload);
  scheduleEphemeralAutoDelete(interaction.user.id, interaction, 30000);
}

export async function handleDeleteAccountSelect(
  interaction,
  explicitAccountId = null
) {
  await interaction.deferUpdate();

  const accountId = explicitAccountId || interaction.values?.[0];
  const { account } = await getVerifiedOwnedAccount(
    interaction.user.id,
    accountId
  );

  if (!account) {
    await interaction.editReply({
      content: "Akun tidak ditemukan atau bukan milik kamu.",
      embeds: [],
      components: [],
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 5000);
    return;
  }

  const deleteEmbed = new EmbedBuilder()
    .setColor(DANGER_COLOR)
    .setTitle("REMOVE ACCOUNT")
    .setDescription(
      "Yakin mau hapus akun ini dari daftar notifikasi live?"
    )
    .addFields(
      {
        name: "PLATFORM",
        value: formatPlatformName(account.platform),
        inline: true,
      },
      {
        name: "ACCOUNT",
        value: `[${account.username}](${account.profile_url})`,
        inline: true,
      }
    );

  const confirmRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`acc_delete_confirm:${account.id}`)
      .setLabel("Remove")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId("acc_delete_cancel")
      .setLabel("Back")
      .setStyle(ButtonStyle.Secondary)
  );

  await interaction.editReply({
    content: null,
    embeds: [deleteEmbed],
    components: [confirmRow],
  });
  scheduleEphemeralAutoDelete(interaction.user.id, interaction, 20000);
}

export async function handleDeleteAccountConfirm(interaction, accountId) {
  await interaction.deferUpdate();

  if (!accountId) {
    const { payload } = await buildMyAccountsPayload(interaction.user);
    await interaction.editReply(payload);
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 30000);
    return;
  }

  const { member, account } = await getVerifiedOwnedAccount(
    interaction.user.id,
    accountId
  );

  if (!member || !account) {
    await interaction.editReply({
      content: "Penghapusan ditolak: akun tidak ditemukan atau bukan milik kamu.",
      embeds: [],
      components: [],
    });
    scheduleEphemeralAutoDelete(interaction.user.id, interaction, 5000);
    return;
  }

  await Promise.all([
    supabase.from("notification_logs").delete().eq("account_id", account.id),
    supabase.from("live_sessions").delete().eq("account_id", account.id),
  ]);

  const { data: deleted, error } = await supabase
    .from("stream_accounts")
    .delete()
    .eq("id", accountId)
    .eq("member_id", member.id)
    .select("id, platform, username");

  if (error || !deleted || deleted.length === 0) {
    throw new Error(
      `Gagal menghapus akun: ${error?.message || "Akun tidak ditemukan"}`
    );
  }

  removeCachedOwnedAccount(interaction.user.id, accountId);
  logger.info(
    "REGISTRATION",
    `Akun dihapus: ${account.platform}:${account.username} oleh ${interaction.user.username}`,
    {
      accountId: account.id,
      platform: account.platform,
      username: account.username,
      discordUserId: interaction.user.id,
    },
    { persistDb: true }
  );

  if (interaction.client) {
    ensureRegistrationPanel(interaction.client).catch(() => {});
  }

  const { isEmpty, payload } = await buildMyAccountsPayload(interaction.user, {
    notice: `Akun ${formatPlatformName(account.platform)} ${account.username} telah dihapus.`,
  });

  await interaction.editReply(payload);
  scheduleEphemeralAutoDelete(
    interaction.user.id,
    interaction,
    isEmpty ? 6000 : 25000
  );
}
