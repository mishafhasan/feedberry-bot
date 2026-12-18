import { geminiRoutes, type GeminiRoute } from './digest/routes.ts';
/**
 * Config from env. Limits are config, never hard-coded (ARCHITECTURE §6).
 * Pure function so tests can pass their own env.
 */
export interface Limits {
  maxSourcesPerUser: number;
  maxChatsPerUser: number;
  maxDownloadMb: number;
  backfillCount: number;
  maxSourceAgeDays: number;
  workerConcurrency: number;
  maxDownloadsPerDay: number;
  /** §12.4 abuse quotas: one callback per 2 s, one source-add per 10 s, 30 checks per hour. */
  callbackIntervalMs: number;
  addIntervalMs: number;
  checksPerHour: number;
}

export interface Config {
  botToken: string;
  adminChatId: number;
  rsshubBase: string;
  dbPath: string;
  /** Point at a self-hosted Bot API server (or a local fake in tests); default api.telegram.org. */
  telegramApiRoot: string | undefined;
  limits: Limits;
  trialEnabled: boolean;
  telegramBeta: boolean;
  /** X profile feeds exist only when the operator gave RSSHub a Twitter token (ADR-017). */
  xProfiles: boolean;
  /** The X `auth_token` itself: RSSHub's feed route and the media extractor both authenticate with it. */
  twitterAuthToken: string | undefined;
  /** The Instagram session itself: RSSHub scrapes with it and the media extractor signs in with it. */
  instagramCookie: string | undefined;
  /** ADR-029: the daily digest exists only when a Gemini key is configured. */
  digest: DigestConfig | undefined;
}

/** A free-tier rung's published ceiling: requests per minute and per day, per model. */
export interface ModelCaps {
  rpm: number;
  rpd: number;
}

/**
 * The free-tier rate table, latest to oldest, as the digest's ladders order it. Quotas are per model,
 * so an exhausted rung is skipped instead of answered 429 (ADR-033).
 */
export const FREE_TIER: Record<string, ModelCaps> = {
  'gemini-4-hydrogen': { rpm: 5, rpd: 20 },
  'gemini-3.8-flash': { rpm: 5, rpd: 20 },
  'gemini-3.6-flash': { rpm: 5, rpd: 20 },
  'gemini-3.5-flash-lite': { rpm: 15, rpd: 500 },
  'gemini-3.1-flash-lite': { rpm: 15, rpd: 500 },
  'gemini-3-flash-preview': { rpm: 5, rpd: 20 },
  'gemini-2.5-flash-lite': { rpm: 10, rpd: 20 },
  'gemini-2.5-flash': { rpm: 5, rpd: 20 },
  'gemini-3.8-flash-tts': { rpm: 3, rpd: 10 },
  'gemini-3.8-flash-lite-tts': { rpm: 3, rpd: 10 },
  'gemini-3.1-flash-tts-preview': { rpm: 3, rpd: 10 },
  'gemini-2.5-flash-preview-tts': { rpm: 3, rpd: 10 },
};

/** Unknown models (an env-supplied id) get the tightest published rung: never uncapped, never blocked. */
const UNKNOWN_CAPS: ModelCaps = { rpm: 5, rpd: 20 };

export function capsFor(model: string): ModelCaps {
  return Object.hasOwn(FREE_TIER, model) ? (FREE_TIER[model] as ModelCaps) : UNKNOWN_CAPS;
}

/** One key list for both halves of the digest: the text models and the speech model (ADR-029). */
export interface DigestConfig {
  /**
   * Tried in order at every rung: quota is per project on the free tier, so a second key is a second
   * daily budget for the same model (ADR-038).
   */
  apiKeys: string[];
  routes?: GeminiRoute[];
  aiEnabled?: boolean;
  audioEnabled?: boolean;
  requestLimit?: number;
  batchSize?: number;
  textModel: string;
  ttsModel: string;
  /** Tried after the primary when a model answers 429/5xx; the primary always goes first. */
  textFallbacks: string[];
  ttsFallbacks: string[];
  /** Cost guard: posts beyond it are listed as headline links instead of being summarised. */
  maxPosts: number;
}

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const botToken = (env.BOT_TOKEN ?? '').trim();
  if (!botToken) {
    throw new Error('BOT_TOKEN is missing. Copy .env.example to .env and paste the token from @BotFather.');
  }

  const adminChatId = int(env.ADMIN_CHAT_ID, undefined, 'ADMIN_CHAT_ID');

  const twitterAuthToken = (env.TWITTER_AUTH_TOKEN ?? '').trim() || undefined;
  const instagramCookie = (env.INSTAGRAM_COOKIE ?? '').trim() || undefined;
  const geminiApiKey = (env.GEMINI_API_KEY ?? '').trim();
  const routes = geminiRoutes(env);
  const geminiApiKeys = routes === undefined ? keyList(geminiApiKey, env.GEMINI_API_KEYS) : [...new Set(routes.map((route) => route.key))];

  const rsshubBase = (env.RSSHUB_BASE ?? '').trim().replace(/\/+$/, '');
  if (!rsshubBase) throw new Error('RSSHUB_BASE is missing. Set it to your self-hosted RSSHub, e.g. http://rsshub:1200.');
  if (!/^https?:\/\//.test(rsshubBase)) throw new Error(`RSSHUB_BASE must start with http:// or https://, got "${rsshubBase}".`);

  return {
    botToken,
    adminChatId,
    rsshubBase,
    dbPath: (env.DB_PATH ?? '').trim() || 'data/bot.db',
    telegramApiRoot: (env.TELEGRAM_API_ROOT ?? '').trim() || undefined,
    limits: {
      maxSourcesPerUser: int(env.MAX_SOURCES_PER_USER, 250, 'MAX_SOURCES_PER_USER'),
      maxChatsPerUser: int(env.MAX_CHATS_PER_USER, 20, 'MAX_CHATS_PER_USER'),
      maxDownloadMb: int(env.MAX_DOWNLOAD_MB, 100, 'MAX_DOWNLOAD_MB'),
      backfillCount: int(env.BACKFILL_COUNT, 5, 'BACKFILL_COUNT'),
      maxSourceAgeDays: int(env.MAX_SOURCE_AGE_DAYS, 30, 'MAX_SOURCE_AGE_DAYS'),
      workerConcurrency: int(env.WORKER_CONCURRENCY, 2, 'WORKER_CONCURRENCY'),
      maxDownloadsPerDay: int(env.MAX_DOWNLOADS_PER_DAY, 300, 'MAX_DOWNLOADS_PER_DAY'),
      callbackIntervalMs: atLeastZero(env.CALLBACK_INTERVAL_MS, 2000, 'CALLBACK_INTERVAL_MS'),
      addIntervalMs: atLeastZero(env.ADD_INTERVAL_MS, 10_000, 'ADD_INTERVAL_MS'),
      checksPerHour: atLeastZero(env.CHECKS_PER_HOUR, 30, 'CHECKS_PER_HOUR'),
    },
    trialEnabled: flag(env.TRIAL_ENABLED),
    telegramBeta: flag(env.TELEGRAM_BETA),
    // The same token the RSSHub sidecar needs; its presence is what makes an X profile addable.
    xProfiles: twitterAuthToken !== undefined,
    twitterAuthToken,
    instagramCookie,
    // Model ids rotate, so both are config; the key's presence is the feature switch (ADR-029).
    // Quotas are per model on the free tier, so each role carries a ladder of fallbacks; the order is
    // the free-tier table's, latest to oldest (ADR-033).
    digest: geminiApiKeys.length === 0 && routes === undefined
      ? undefined
      : {
          apiKeys: geminiApiKeys,
          ...(routes === undefined ? {} : { routes }),
          aiEnabled: env.DIGEST_AI_ENABLED === undefined || flag(env.DIGEST_AI_ENABLED),
          audioEnabled: env.DIGEST_AUDIO_ENABLED === undefined || flag(env.DIGEST_AUDIO_ENABLED),
          batchSize: Math.min(5, int(env.DIGEST_BATCH_SIZE, 1, 'DIGEST_BATCH_SIZE')),
          requestLimit: int(env.DIGEST_REQUEST_LIMIT, 32, 'DIGEST_REQUEST_LIMIT'),
          textModel: (env.GEMINI_TEXT_MODEL ?? '').trim() || 'gemini-4-hydrogen',
          ttsModel: (env.GEMINI_TTS_MODEL ?? '').trim() || 'gemini-3.8-flash-tts',
          textFallbacks: modelList(env.GEMINI_TEXT_FALLBACKS, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-2.5-flash-lite', 'gemini-2.5-flash']),
          ttsFallbacks: modelList(env.GEMINI_TTS_FALLBACKS, ['gemini-3.8-flash-lite-tts', 'gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts']),
          maxPosts: int(env.DIGEST_MAX_POSTS, 20, 'DIGEST_MAX_POSTS'),
        },
  };
}

/** A comma-separated model ladder; unset or blank keeps the built-in tail. */
function modelList(raw: string | undefined, fallback: string[]): string[] {
  const models = (raw ?? '').split(',').map((model) => model.trim()).filter((model) => model !== '');
  return models.length > 0 ? models : fallback;
}

/**
 * The digest's keys: `GEMINI_API_KEY` first, then `GEMINI_API_KEYS`, deduped. The singular one stays
 * primary so an install that only ever set it keeps the exact rung order it had.
 */
function keyList(primary: string, raw: string | undefined): string[] {
  const keys = [primary, ...(raw ?? '').split(',').map((key) => key.trim())].filter((key) => key !== '');
  return [...new Set(keys)];
}

/** Positive integer from env, or `fallback` when unset; throws on garbage rather than guessing. */
function int(raw: string | undefined, fallback: number | undefined, name: string): number {
  const value = (raw ?? '').trim();
  if (!value) {
    if (fallback === undefined) throw new Error(`${name} is missing. See .env.example.`);
    return fallback;
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${value}".`);
  return n;
}

function atLeastZero(raw: string | undefined, fallback: number, name: string): number {
  const value = (raw ?? '').trim();
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${value}".`);
  return n;
}

function flag(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}
