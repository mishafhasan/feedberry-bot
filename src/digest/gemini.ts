import { setTimeout as sleep } from 'node:timers/promises';
import { GeminiFailure, providerFailure, refusedResponse } from './gemini-errors.ts';
import type { DigestConfig } from '../config.ts';
import { log } from '../obs/log.ts';
import { Coded, E, isCoded } from '../platform/errors.ts';
import { mediaSignal } from '../pipeline/prepare-media.ts';

/** ADR-029: the only door to Gemini. Text and speech share one key list; tests inject their own fetch. */
export class GeminiDeferred extends Error {
  readonly at: number;

  constructor(at: number) {
    super('Gemini quota is available later');
    this.at = at;
  }
}

export interface Gemini {
  readonly scheduled?: boolean;
  canSpeak?(inputBytes: number): boolean;
  voiceFor?(chunks: string[]): Gemini | null;
  /** `reserve` is how many of the rung's slots this call must leave free — the summaries keep the script's. */
  json<T>(schema: unknown, prompt: string, signal: AbortSignal, reserve?: number, task?: 'summary' | 'summary_repair'): Promise<T>;
  text(prompt: string, signal: AbortSignal, reserve?: number): Promise<string>;
  /** Raw PCM: s16le, 24 kHz, mono, no container — the chunks concatenate as they are. */
  speak(text: string, signal: AbortSignal): Promise<Buffer>;
}

/**
 * ADR-033: the free tier's per-model caps, remembered across restarts. A spent rung is skipped before
 * any request, and a 429 of the provider's own blocks that rung until the wait it names. Quota is per
 * project, so a rung is a model *and* the key that pays for it (ADR-038).
 */
export interface Ledger {
  report?(model: string, keyIndex: number, outcome: 'ok' | 'transient' | 'credential' | 'missing' | 'other', retryAt?: number): void;
  readyAt?(model: string, keyIndex: number, reserve: number, tokens: number): number;
  reserve?(model: string, reserve: number, tokens: number, keyIndex: number): number[] | false;
  reconcile?(reservation: number[], tokens: number): void;
  spent(model: string, keyIndex: number, reserve: number): boolean;
  spend(model: string, keyIndex: number): void;
  block(model: string, keyIndex: number, until: number): void;
}

/** No ledger (tests, or a caller without a database): every rung is always available. */
export const NO_LEDGER: Ledger = { spent: () => false, spend: () => undefined, block: () => undefined };

const estimate = (input: string): number => Math.ceil(Buffer.byteLength(input) * 1.15);

const API = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const API_REVISION = '2026-05-20';
/** The TTS voice and the style hint the digest always uses (ADR-029); no per-user choice. */
const TTS_VOICE = 'Kore';
const TTS_STYLE = 'warm, clear news presenter, steady pace';
/** One hung call must not eat the job's whole budget. */
const CALL_TIMEOUT_MS = 120_000;

/**
 * The legacy TTS previews predate the interactions audio format: they speak only through
 * `models/{id}:generateContent` with the AUDIO modality and answer raw 16-bit PCM 24 kHz
 * (probed live, 2026-11-17). Every other voice uses the unary interactions call.
 */
const LEGACY_TTS = new Set(['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts']);

type Usage = (tokens: number) => void;
function reconcileReply(body: unknown, usage?: Usage): void {
  const metadata = body as { usage?: { total_input_tokens?: number }; usageMetadata?: { promptTokenCount?: number } } | null;
  const tokens = metadata?.usage?.total_input_tokens ?? metadata?.usageMetadata?.promptTokenCount;
  if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) usage?.(tokens);
}

interface InteractionReply {
  steps?: Array<{ type?: string; content?: Array<{ type?: string; text?: string; data?: string }> }>;
  error?: { message?: string };
}
interface LegacyReply {
  candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> } }>;
  error?: { message?: string };
}

/** One attempt: a model paid for by one project key. */
interface Rung {
  model: string;
  key: string;
  keyIndex: number;
}

/** The legacy models answer raw L16; a WAV container is stripped to its PCM so chunks concatenate. */
function pcmOf(base64: string, mime: string): Buffer {
  const bytes = Buffer.from(base64, 'base64');
  if (/l16/i.test(mime)) return bytes;
  if (/wav/i.test(mime)) {
    const marker = bytes.indexOf('data');
    return marker >= 0 && bytes.length > marker + 8 ? bytes.subarray(marker + 8) : bytes;
  }
  throw new Coded(E.FEED_DOWN, `unsupported audio type ${mime}`);
}

/**
 * A "too long" answer is about the payload, not the model: re-sending it to the next rung wastes every
 * call, and marking the rung spent would cost the voice its quota for the day (ADR-033).
 */
export function inputTooLong(err: unknown): boolean {
  return isCoded(err) && /^gemini 400\b/.test(err.message) && /too long|too large|too many|maximum/i.test(err.message);
}

/**
 * A rung that hung says nothing about the project's quota, so the ladder skips that model's other keys
 * instead of waiting the same 120 s once per key (ADR-038).
 */
function callTimedOut(err: unknown): boolean {
  return isCoded(err) && /gemini call timed out/.test(err.message);
}


export function geminiClient(cfg: DigestConfig, doFetch: typeof fetch = fetch, timeoutMs = CALL_TIMEOUT_MS, ledger: Ledger = NO_LEDGER, voice?: Rung): Gemini {
  /** Primary first, deduped; an empty id never enters a ladder. */
  const ladder = (primary: string, fallbacks: string[]): string[] => [primary, ...fallbacks].filter((model, index, all) => model !== '' && all.indexOf(model) === index);

  /** Deduped the same way: the same project must never be asked twice for one model. */
  const keys = cfg.apiKeys.filter((key, index, all) => key !== '' && all.indexOf(key) === index);

  /** Model order first, then key: a second project retries the same model before the ladder moves on. */
  const rungs = (models: string[], role: 'summary' | 'summary_repair' | 'script' | 'tts'): Rung[] => {
    if (cfg.aiEnabled === false || (role === 'tts' && cfg.audioEnabled === false)) return [];
    if (role === 'tts' && voice) return [voice];
    if (cfg.routes === undefined) return models.flatMap((model) => keys.map((key, keyIndex) => ({ model, key, keyIndex })));
    const known = [...new Set([...models, ...cfg.routes.map((route) => route.model)])];
    return known.flatMap((model) => keys.flatMap((key, keyIndex) => cfg.routes?.some((route) =>
      route.model === model && route.key === key && (route.tasks.includes(role) ||
        (role === 'summary_repair' && route.tasks.includes('summary')))) ? [{ model, key, keyIndex }] : []));
  };

  /**
   * The caller's abort (the job's budget) stays fatal; the per-call cap is the model hanging, so it is a
   * model failure and the ladder moves on — a silent voice is worse than a slower one.
   */
  const request = async <T>(url: string, init: RequestInit, signal: AbortSignal, usage?: Usage): Promise<T> => {
    const timed = mediaSignal(timeoutMs);
    try {
      const combined = AbortSignal.any([signal, timed]);
      const response = await doFetch(url, { ...init, signal: combined });
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        combined.throwIfAborted();
      }
      if (!response.ok) throw providerFailure(response, body, Date.now());
      reconcileReply(body, usage);
      if (refusedResponse(body)) throw new GeminiFailure(400, 'safety refusal');
      return (body ?? {}) as T;
    } catch (err) {
      if (timed.aborted && !signal.aborted) throw new Coded(E.FEED_DOWN, 'gemini call timed out');
      if (signal.aborted || isCoded(err)) throw err;
      throw new Coded(E.FEED_DOWN, 'gemini network failure');
    }
  };

  const call = async (body: unknown, key: string, signal: AbortSignal, usage?: Usage): Promise<InteractionReply> => {
    return request<InteractionReply>(API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key, 'Api-Revision': API_REVISION },
      body: JSON.stringify(body),
    }, signal, usage);
  };

  const textModels = ladder(cfg.textModel, cfg.textFallbacks);
  const liteModels = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite'];
  const routineModels = ledger.reserve
    ? [...liteModels.filter((model) => textModels.includes(model) || cfg.routes?.some((route) => route.model === model)),
      ...textModels.filter((model) => !liteModels.includes(model))]
    : textModels;
  const ttsModels = ladder(cfg.ttsModel, cfg.ttsFallbacks);

  const textOf = (reply: InteractionReply): string => {
    const parts = (reply.steps ?? []).filter((step) => step.type === 'model_output').flatMap((step) => step.content ?? []);
    const text = parts
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text ?? '')
      .join('')
      .trim();
    if (text === '') throw new Coded(E.FEED_DOWN, 'gemini returned no text');
    return text;
  };

  /**
   * One role's ladder: a spent rung is skipped with no request, a 429/5xx (or a model that answers with
   * nothing usable) moves to the next rung, and a too-long payload ends it at once (ADR-033).
   */
  const attempt = async <R>(role: 'summary' | 'summary_repair' | 'script' | 'tts', models: string[], reserve: number, tokens: number, signal: AbortSignal, send: (rung: Rung, usage?: Usage) => Promise<R>): Promise<R> => {
    const plan = rungs(models, role);
    let physical = 0;
    let nextReady = Infinity;
    for (let index = 0; index < plan.length && (ledger.reserve === undefined || physical < 3); index += 1) {
      signal.throwIfAborted();
      const rung = plan[index] as Rung;
      const reservation = ledger.reserve?.(rung.model, reserve, tokens, rung.keyIndex);
      if (reservation === false || (reservation === undefined && ledger.spent(rung.model, rung.keyIndex, reserve))) {
        nextReady = Math.min(nextReady, ledger.readyAt?.(rung.model, rung.keyIndex, reserve, tokens) ?? Infinity);
        log('info', 'gemini_rung_spent', { role, model: rung.model, key: rung.keyIndex });
        continue;
      }
      // Counted before the call: three summaries run at once, so the last slot must go to exactly one.
      if (!ledger.reserve) ledger.spend(rung.model, rung.keyIndex);
      physical += 1;
      try {
        const value = await send(rung, reservation ? (used) => ledger.reconcile?.(reservation, used) : undefined);
        ledger.report?.(rung.model, rung.keyIndex, 'ok');
        return value;
      } catch (err) {
        ledger.report?.(rung.model, rung.keyIndex, signal.aborted ? 'other'
          : err instanceof GeminiFailure && err.reason === 'credential denied' ? 'credential'
          : err instanceof GeminiFailure && err.reason === 'model unavailable' ? 'missing'
          : (err instanceof GeminiFailure && err.status >= 500) || callTimedOut(err) ||
              (isCoded(err) && err.message === 'gemini network failure') ? 'transient' : 'other', err instanceof GeminiFailure ? err.retryAt : undefined);
        if (signal.aborted || inputTooLong(err)) throw err;
        if (err instanceof GeminiFailure) {
          if (err.status === 429) ledger.block(rung.model, rung.keyIndex, err.retryAt);
          else if (err.reason === 'safety refusal' || err.reason === 'invalid request') throw err;
        }
        const next = callTimedOut(err) ? plan.findIndex((other, at) => at > index && other.model !== rung.model) : index + 1;
        const following = plan[next];
        if (!isCoded(err) || following === undefined) throw err;
        log('warn', 'gemini_model_fallback', { role, from: rung.model, key: rung.keyIndex, to: following.model, toKey: following.keyIndex, cause: err.message });
        // The loop's own step lands on `next`; a timed-out model's other keys are skipped.
        index = next - 1;
      }
    }
    if ((role === 'summary' || (role === 'tts' && voice !== undefined && nextReady <= Date.now() + 30_000)) && physical === 0 && nextReady > Date.now() && Number.isFinite(nextReady)) {
      throw new GeminiDeferred(nextReady);
    }
    // Every rung is spent or blocked: a retry later is cheaper than a request that must fail.
    throw new Coded(E.RATE_LIMIT, 'every gemini model is spent');
  };

  /** A legacy voice's only audio door: generateContent with the AUDIO modality. */
  const speakLegacy = async (text: string, model: string, key: string, signal: AbortSignal, usage?: Usage): Promise<Buffer> => {
    const reply = await request<LegacyReply>(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ text }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } } },
      }),
    }, signal, usage);
    const inline = (reply.candidates ?? []).flatMap((candidate) => candidate.content?.parts ?? []).find((part) => part.inlineData?.data)?.inlineData;
    if (inline?.data === undefined || inline.data === '') throw new Coded(E.FEED_DOWN, 'gemini returned no audio');
    return pcmOf(inline.data, inline.mimeType ?? '');
  };

  return {
    scheduled: ledger.reserve !== undefined,
    canSpeak(inputBytes) {
      if (!ledger.readyAt) return true;
      const now = Date.now();
      return rungs(ttsModels, 'tts').some(({ model, keyIndex }) =>
        ledger.readyAt!(model, keyIndex, 0, Math.ceil(inputBytes * 1.15)) <= now);
    },
    voiceFor(chunks) {
      if (!ledger.readyAt) return geminiClient(cfg, doFetch, timeoutMs, ledger);
      const largest = Math.max(0, ...chunks.map((chunk) => estimate(chunk + TTS_STYLE)));
      const next = rungs(ttsModels, 'tts').find(({ model, keyIndex }) =>
        ledger.readyAt!(model, keyIndex, Math.max(0, chunks.length - 1), largest) <= Date.now());
      return next ? geminiClient(cfg, doFetch, timeoutMs, ledger, next) : null;
    },
    async json<T>(schema: unknown, prompt: string, signal: AbortSignal, reserve = 0, task: 'summary' | 'summary_repair' = 'summary'): Promise<T> {
      const models = task === 'summary_repair' ? textModels : routineModels;
      return attempt(task, models, reserve, estimate(prompt + JSON.stringify(schema)), signal, async ({ model, key }, usage) => {
        const body = textOf(await call({ model, input: prompt, response_format: { type: 'text', mime_type: 'application/json', schema } }, key, signal, usage));
        try {
          return JSON.parse(body) as T;
        } catch {
          throw new Coded(E.FEED_DOWN, 'gemini returned invalid json');
        }
      });
    },

    async text(prompt, signal, reserve = 0) {
      return attempt('script', textModels, reserve, estimate(prompt), signal, async ({ model, key }, usage) => textOf(await call({ model, input: prompt }, key, signal, usage)));
    },

    async speak(text, signal) {
      const speak = () => attempt('tts', ttsModels, 0, estimate(text + TTS_STYLE), signal, async ({ model, key }, usage) => {
        if (LEGACY_TTS.has(model)) return speakLegacy(text, model, key, signal, usage);
        const reply = await call(
          {
            model,
            input: [{ type: 'user_input', content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style: TTS_STYLE }] }] }],
            response_format: { type: 'audio', mime_type: 'audio/l16' },
            generation_config: { speech_config: [{ voice: TTS_VOICE }] },
          },
          key,
          signal,
          usage,
        );
        const audio = (reply.steps ?? [])
          .filter((step) => step.type === 'model_output')
          .flatMap((step) => step.content ?? [])
          .filter((part) => part.type === 'audio' && typeof part.data === 'string')
          .at(-1);
        if (audio?.data === undefined || audio.data === '') {
          log('warn', 'gemini_audio_empty', {});
          throw new Coded(E.FEED_DOWN, 'gemini returned no audio');
        }
        return Buffer.from(audio.data, 'base64');
      });
      try {
        return await speak();
      } catch (error) {
        if (!(error instanceof GeminiDeferred)) throw error;
        await sleep(Math.max(1, error.at - Date.now()), undefined, { signal });
        return speak();
      }
          },
  };
}
