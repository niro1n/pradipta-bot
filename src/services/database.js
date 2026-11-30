import { createClient } from "@supabase/supabase-js";
import { validateSupabaseConfig } from "../config/config.js";

const { url, secretKey } = validateSupabaseConfig();

const SUPABASE_TIMEOUT_MS = 10000;
const MAX_FETCH_RETRIES = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractNetworkCause(error, requestUrl) {
  const cause = error?.cause || {};
  const parts = [];

  if (cause.code || error?.code) {
    parts.push(`code=${cause.code || error.code}`);
  }
  if (cause.syscall) {
    parts.push(`syscall=${cause.syscall}`);
  }
  if (cause.hostname) {
    parts.push(`host=${cause.hostname}`);
  }
  if (cause.message && cause.message !== error?.message) {
    parts.push(`cause=${cause.message}`);
  }

  try {
    if (requestUrl) {
      const parsed = new URL(String(requestUrl));
      parts.push(`endpoint=${parsed.pathname}`);
    }
  } catch {}

  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

async function supabaseFetchWithRetry(input, init = {}) {
  let attempt = 0;

  while (true) {
    attempt += 1;
    try {
      const signal = init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(SUPABASE_TIMEOUT_MS)])
        : AbortSignal.timeout(SUPABASE_TIMEOUT_MS);

      const response = await fetch(input, {
        ...init,
        signal,
      });

      if (
        [502, 503, 504].includes(response.status) &&
        attempt <= MAX_FETCH_RETRIES
      ) {
        await sleep(attempt * 400);
        continue;
      }

      return response;
    } catch (error) {
      if (attempt <= MAX_FETCH_RETRIES) {
        await sleep(attempt * 400);
        continue;
      }

      const causeSuffix = extractNetworkCause(error, input);
      const baseMsg = error?.message || "fetch failed";
      const enriched = new Error(`${baseMsg}${causeSuffix}`);
      enriched.name = error?.name || "FetchError";
      enriched.cause = error?.cause || error;
      throw enriched;
    }
  }
}

export const supabase = createClient(url, secretKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
  global: {
    fetch: supabaseFetchWithRetry,
  },
});

export default supabase;
