import { capsFor, type DigestConfig } from '../config.ts';
import type { Db } from '../db/index.ts';
import { blockQuota, quotaRow, spendQuota } from '../db/repos/digests.ts';
import { geminiClient, type Gemini, type Ledger } from './gemini.ts';

const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);
const minuteOf = (now: number): number => Math.floor(now / 60_000);
/**
 * One row per rung. The first key keeps the plain model id, so the counters a one-key install already
 * has stay valid when a second key is added; later keys add their index (ADR-038).
 */
const rowId = (model: string, keyIndex: number): string => (keyIndex === 0 ? model : `${model}#${keyIndex}`);

/**
 * ADR-033: the free tier's caps as a ledger the client consults before every request. The day bucket
 * answers RPD (the binding limit), the minute bucket answers RPM (three summaries run at once), and a
 * 429 the provider still sends adds its own deadline on top. Quota is per project, so every key is a
 * row of its own on the same model (ADR-038).
 */
export function quotaLedger(db: Db, clock: () => number = Date.now): Ledger {
  return {
    spent(model, keyIndex, reserve) {
      const now = clock();
      const caps = capsFor(model);
      const row = quotaRow(db, rowId(model, keyIndex));
      if (row === undefined) return false;
      if (row.blocked_until > now) return true;
      if (row.day === utcDay(now) && row.day_count >= caps.rpd - reserve) return true;
      return row.minute === minuteOf(now) && row.minute_count >= caps.rpm;
    },
    spend(model, keyIndex) {
      spendQuota(db, rowId(model, keyIndex), clock());
    },
    block(model, keyIndex, until) {
      blockQuota(db, rowId(model, keyIndex), until);
    },
  };
}

/** The production client: the two ladders plus the ledger that remembers each rung's free-tier caps. */
export const digestGemini = (cfg: DigestConfig, db: Db): Gemini => geminiClient(cfg, fetch, undefined, quotaLedger(db));
