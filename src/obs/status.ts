import { countSince } from '../db/repos/events.ts';
import { pacificDay } from '../digest/quota-clock.ts';
import type { Db } from '../db/index.ts';
import { counters } from './alerts.ts';

/** `/status`, admin only (§13.1): queued jobs, failing sources, last 24 h counters. */
export function statusText(db: Db, now = Date.now()): string {
  const jobs = db.prepare('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state').all() as Array<{ state: string; n: number }>;
  const byState = new Map(jobs.map((row) => [row.state, row.n]));
  const sources = db.prepare('SELECT COUNT(*) AS n FROM sources').get() as { n: number };
  const counts = counters(db, now);

  const quota = db.prepare(`SELECT scope, COUNT(CASE WHEN at > ? THEN 1 END) AS rpm,
    COALESCE(SUM(CASE WHEN at > ? THEN tokens END), 0) AS tpm,
    COUNT(CASE WHEN day = ? THEN 1 END) AS today FROM gemini_requests
    WHERE day = ? OR at > ? GROUP BY scope ORDER BY scope LIMIT 10`)
    .all(now - 60_000, now - 60_000, pacificDay(now), pacificDay(now), now - 60_000) as
      Array<{ scope: string; rpm: number; tpm: number; today: number }>;
  const degraded = countSince(db, 'digest_degraded', now - 86_400_000);
  const pending = db.prepare('SELECT COUNT(*) AS n FROM digest_parts WHERE message_ids IS NULL').get() as { n: number };
  return [
    '📊 FeedBerry status',
    `Jobs: ${byState.get('queued') ?? 0} queued, ${byState.get('running') ?? 0} running, ${byState.get('failed') ?? 0} failed`,
    `Sources: ${sources.n} total, ${counts.failingSources ?? 0} failing`,
    `Last 24 h: ${counts.fetchOk ?? 0} fetches ok, ${counts.fetchFail ?? 0} failed`,
    `Last 24 h: ${counts.sendOk ?? 0} posts sent, ${counts.sendFail ?? 0} failed`,
    ...(degraded ? [degraded + ' degraded digests in the last 24 h'] : []),
    ...(pending.n ? [`${pending.n} pending digest parts`] : []),
    ...quota.map((row) => `Gemini ${row.scope}: ${row.rpm} req / ${row.tpm} tokens in 60s, ${row.today} today (Pacific)`),
  ].join('\n');
}
