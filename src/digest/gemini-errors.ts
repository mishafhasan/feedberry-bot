import { Coded, E } from '../platform/errors.ts';
import { nextPacificMidnight } from './quota-clock.ts';

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function retryAfter(headers: Headers, now: number): number {
  const value = headers.get('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  const until = Number.isFinite(seconds) ? now + Math.max(0, seconds) * 1000 : Date.parse(value);
  return Number.isFinite(until) ? until : 0;
}

export class GeminiFailure extends Coded {
  readonly status: number;
  readonly reason: string;
  readonly retryAt: number;

  constructor(status: number, reason: string, retryAt = 0) {
    super(status === 429 ? E.RATE_LIMIT : E.FEED_DOWN, `gemini ${status}: ${reason}`);
    this.status = status;
    this.reason = reason;
    this.retryAt = retryAt;
  }
}

export function refusedResponse(body: unknown): boolean {
  const reply = object(body);
  const reason = (value: unknown) => typeof value === 'string' && /SAFETY|PROHIBITED_CONTENT|BLOCKLIST|IMAGE_SAFETY/i.test(value);
  if (reason(object(reply.promptFeedback).blockReason) || reason(reply.finish_reason)) return true;
  return Array.isArray(reply.candidates) && reply.candidates.some((entry) => reason(object(entry).finishReason));
}

export function providerFailure(response: Response, body: unknown, now: number): GeminiFailure {
  const status = response.status;
  const error = object(object(body).error);
  const details = Array.isArray(error.details) ? error.details.map(object) : [];
  if (status === 429) {
    const violations = details.flatMap((detail) => Array.isArray(detail.violations) ? detail.violations.map(object) : []);
    const quotaIds = violations.map((entry) => String(entry.quotaId ?? ''));
    const daily = quotaIds.some((id) => /per[_ -]?day|daily/i.test(id));
    const minute = quotaIds.some((id) => /per[_ -]?minute/i.test(id));
    const delays = details.flatMap((detail) => {
      const delay = typeof detail.retryDelay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay) : null;
      return delay && Number.isFinite(Number(delay[1])) ? [now + Number(delay[1]) * 1000] : [];
    });
    return new GeminiFailure(status, daily ? 'daily quota' : minute ? 'minute quota' : 'unclassified quota',
      Math.max(daily ? nextPacificMidnight(now) : now + 60_000, retryAfter(response.headers, now), ...delays));
  }
  const refusal = details.some((detail) => typeof detail.reason === 'string' && /SAFETY|PROHIBITED/.test(detail.reason));
  const oversized = status === 400 && typeof error.message === 'string' && /too long|too large|too many|maximum/i.test(error.message);
  const reason = refusal ? 'safety refusal' : oversized ? 'input too long' : status === 401 || status === 403 || details.some((d) => d.reason === 'API_KEY_INVALID')
    ? 'credential denied' : status === 404 ? 'model unavailable' : status >= 500 ? 'provider unavailable' : 'invalid request';
  return new GeminiFailure(status, reason, retryAfter(response.headers, now));
}
