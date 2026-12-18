import { AsyncLocalStorage } from 'node:async_hooks';
import type { DigestConfig } from '../config.ts';
import type { Db } from '../db/index.ts';
import { geminiClient, type Gemini, type Ledger } from './gemini.ts';
import { nextPacificMidnight, pacificDay } from './quota-clock.ts';
import type { QuotaScope } from './routes.ts';

const WINDOW = 60_000;
const context = new AsyncLocalStorage<{ id: number; window: number; deadline: number; limit: number }>();

const unitContext = new AsyncLocalStorage<{ id: string; limit: number }>();

export function withinGeminiUnit<T>(id: string, work: () => T, limit = 3): T {
  return unitContext.run({ id, limit }, work);
}

export function withinDigest<T>(run: NonNullable<ReturnType<typeof context.getStore>>, work: () => T): T {
  return context.run(run, work);
}

function legacyScope(model: string): QuotaScope {
  return model.includes('-tts')
    ? { id: 'legacy-speech', rpm: 2, rpd: 8, tpm: 8000, spacingMs: 30_000 }
    : { id: 'legacy-text', rpm: 4, rpd: 16, tpm: 200_000, spacingMs: 15_000 };
}

export function quotaLedger(db: Db, clock: () => number = Date.now, cfg?: DigestConfig): Ledger {
  const scopesOf = (model: string, keyIndex: number): QuotaScope[] => cfg?.routes === undefined
    ? [legacyScope(model)]
    : cfg.routes.find((route) => route.model === model && route.key === cfg.apiKeys[keyIndex])?.scopes ?? [];
  function headroom(model: string, scope: QuotaScope, reserve: number): number {
    if (model.includes('-tts')) return reserve;
    if (cfg?.audioEnabled === false) return 0;
    if (!cfg?.routes) return reserve;
    const script = cfg.routes.find((route) => route.tasks.includes('script') && !isDisabled(route.model, cfg.apiKeys.indexOf(route.key)));
    return script?.scopes.some((candidate) => candidate.id === scope.id) ? reserve : 0;
  }
  const credential = (index: number): string => cfg?.routes?.find((route) => route.key === cfg.apiKeys[index])?.credentialId ?? 'legacy';
  const healthKey = (model: string, index: number): string => (cfg?.routes?.find((route) => route.key === cfg.apiKeys[index])?.project ?? 'legacy') + '/' + model;
  const disabled = new Set<string>();
  const health = db.prepare('SELECT failures, paused_until, pause_ms, probe_until FROM gemini_health WHERE route = ?');
  const stateOf = (model: string) => health.get(model) as
    { failures: number; paused_until: number; pause_ms: number; probe_until: number } | undefined;
  const isDisabled = (model: string, index: number) => disabled.has('key:' + credential(index)) ||
    disabled.has('model:' + credential(index) + ':' + model);
  const usage = db.prepare(`SELECT COUNT(*) AS rolling, COALESCE(SUM(tokens), 0) AS tokens, MAX(at) AS last
    FROM gemini_requests WHERE scope = ? AND at > ? AND at <= ?`);
  const dailyUsage = db.prepare('SELECT COUNT(*) AS daily FROM gemini_requests WHERE scope = ? AND day = ?');
  const block = db.prepare('SELECT until_at FROM gemini_cooldowns WHERE scope = ?');
  const insert = db.prepare('INSERT INTO gemini_requests(scope, at, day, tokens) VALUES (?, ?, ?, ?)');
  const updateBlock = db.prepare(`INSERT INTO gemini_cooldowns(scope, until_at) VALUES (?, ?)
    ON CONFLICT(scope) DO UPDATE SET until_at = MAX(until_at, excluded.until_at)`);
  const attempts = db.prepare('SELECT attempts FROM digest_run_budget WHERE digest_id = ? AND window_end = ?');
  const unitAttempts = db.prepare('SELECT attempts FROM digest_unit_attempts WHERE digest_id = ? AND window_end = ? AND unit = ?');
  const chargeUnit = db.prepare(`INSERT INTO digest_unit_attempts(digest_id, window_end, unit, attempts) VALUES (?, ?, ?, 1)
    ON CONFLICT(digest_id, window_end, unit) DO UPDATE SET attempts = attempts + 1`);
  const charge = db.prepare(`INSERT INTO digest_run_budget(digest_id, window_end, deadline, attempts) VALUES (?, ?, ?, 1)
    ON CONFLICT(digest_id, window_end) DO UPDATE SET attempts = attempts + 1`);

  function available(scope: QuotaScope, reserve: number, tokens: number, now: number, day: string): boolean {
    const { rolling, tokens: usedTokens, last } = usage.get(scope.id, now - WINDOW, now) as
      { rolling: number; tokens: number; last: number | null };
    const { daily } = dailyUsage.get(scope.id, day) as { daily: number };
    const { until_at = 0 } = (block.get(scope.id) ?? {}) as { until_at?: number };
    return until_at <= now && daily < scope.rpd - reserve && rolling < scope.rpm &&
      usedTokens + tokens <= scope.tpm && (last === null || last + scope.spacingMs <= now);
  }

  function reserveRequest(model: string, reserve: number, tokens: number, keyIndex: number): number[] | false {
    const now = clock();
    const day = pacificDay(now);
    const scopes = scopesOf(model, keyIndex);
    const run = context.getStore();
    const unit = unitContext.getStore();
    db.exec('BEGIN IMMEDIATE');
    try {
      const used = run ? (attempts.get(run.id, run.window) as { attempts: number } | undefined)?.attempts ?? 0 : 0;
      const spent = run && unit ? (unitAttempts.get(run.id, run.window, unit.id) as { attempts: number } | undefined)?.attempts ?? 0 : 0;
      const healthState = stateOf(healthKey(model, keyIndex));
      const allowed = (!unit || spent < unit.limit) && !isDisabled(model, keyIndex) && (!healthState || Math.max(healthState.paused_until, healthState.probe_until) <= now) && (!run || (used < run.limit && now + 5_000 <= run.deadline)) &&
        scopes.length > 0 && scopes.every((scope) => available(scope, headroom(model, scope, reserve), tokens, now, day));
      const reservation: number[] = [];
      if (allowed) {
        if (healthState && healthState.pause_ms > 0) db.prepare('UPDATE gemini_health SET probe_until = ? WHERE route = ?').run(now + 120_000, healthKey(model, keyIndex));
        for (const scope of scopes) reservation.push(Number(insert.run(scope.id, now, day, tokens).lastInsertRowid));
        if (run) charge.run(run.id, run.window, run.deadline);
        if (run && unit) chargeUnit.run(run.id, run.window, unit.id);
      }
      db.exec('COMMIT');
      return allowed ? reservation : false;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function readyAt(model: string, index: number, reserve: number, tokens: number): number {
    const now = clock();
    const scopes = scopesOf(model, index);
    const run = context.getStore();
    const unit = unitContext.getStore();
    if (run && ((attempts.get(run.id, run.window) as { attempts: number } | undefined)?.attempts ?? 0) >= run.limit) return Infinity;
    if (run && unit && ((unitAttempts.get(run.id, run.window, unit.id) as { attempts: number } | undefined)?.attempts ?? 0) >= unit.limit) return Infinity;
    if (scopes.length === 0) return Infinity;
    if (isDisabled(model, index)) return Infinity;
    const healthState = stateOf(healthKey(model, index));
    let ready = Math.max(now, healthState?.paused_until ?? 0, healthState?.probe_until ?? 0);
    for (const scope of scopes) {
      if (tokens > scope.tpm) return Infinity;
      const { daily } = dailyUsage.get(scope.id, pacificDay(now)) as { daily: number };
      const { until_at = 0 } = (block.get(scope.id) ?? {}) as { until_at?: number };
      const entries = db.prepare('SELECT at, tokens FROM gemini_requests WHERE scope = ? AND at > ? AND at <= ? ORDER BY at')
        .all(scope.id, now - WINDOW, now) as Array<{ at: number; tokens: number }>;
      const latest = entries.at(-1);
      ready = Math.max(ready, until_at, latest ? latest.at + scope.spacingMs : now);
      if (daily >= scope.rpd - headroom(model, scope, reserve) || until_at >= nextPacificMidnight(now)) return Infinity;
      let charged = entries.reduce((sum, entry) => sum + entry.tokens, 0);
      for (const [i, entry] of entries.entries()) {
        if (entries.length - i < scope.rpm && charged + tokens <= scope.tpm) break;
        charged -= entry.tokens;
        ready = Math.max(ready, entry.at + WINDOW);
      }
    }
    return run && ready + 5_000 > run.deadline ? Infinity : ready;
  }

  return {
    readyAt,
    report(model, index, outcome, retryAt = 0) {
      const route = healthKey(model, index);
      if (outcome === 'credential') disabled.add('key:' + credential(index));
      if (outcome === 'missing') disabled.add('model:' + credential(index) + ':' + model);
      if (outcome === 'ok') {
        db.prepare('DELETE FROM gemini_health WHERE route = ?').run(route);
      } else if (outcome === 'transient') {
        const old = stateOf(route);
        const failures = (old?.failures ?? 0) + 1;
        const pause = failures < 3 ? 0 : Math.min(1_800_000, Math.max(120_000, (old?.pause_ms ?? 0) * 2));
        db.prepare(`INSERT INTO gemini_health(route, failures, paused_until, pause_ms) VALUES (?, ?, ?, ?)
          ON CONFLICT(route) DO UPDATE SET failures = excluded.failures, paused_until = excluded.paused_until,
          pause_ms = excluded.pause_ms, probe_until = 0`).run(route, failures, Math.max(retryAt, clock() + (pause || (1_000 * 2 ** (failures - 1) + Math.floor(Math.random() * 500)))), pause);
      } else {
        db.prepare('UPDATE gemini_health SET probe_until = 0 WHERE route = ?').run(route);
      }
    },
    spent(model, keyIndex, reserve) {
      const now = clock();
      const scopes = scopesOf(model, keyIndex);
      return scopes.length === 0 || !scopes.every((scope) => available(scope, headroom(model, scope, reserve), 0, now, pacificDay(now)));
    },
    spend: (model, index) => { reserveRequest(model, 0, 0, index); },
    reserve: reserveRequest,
    reconcile(reservation, tokens) {
      const update = db.prepare('UPDATE gemini_requests SET tokens = ? WHERE id = ?');
      for (const id of reservation) update.run(tokens, id);
    },
    block: (model, index, until) => {
      for (const scope of scopesOf(model, index)) updateBlock.run(scope.id, until);
    },
  };
}

export function digestGemini(cfg: DigestConfig, db: Db): Gemini {
  const now = Date.now();
  const legacy = db.prepare('SELECT MAX(day_count) AS count, MAX(blocked_until) AS blocked FROM gemini_quota WHERE day >= ? OR blocked_until > ?')
    .get(pacificDay(now), now) as
    { count: number | null; blocked: number | null };
  if ((legacy.count ?? 0) > 0 || (legacy.blocked ?? 0) > now) {
    const scopes = new Set(['legacy-text', 'legacy-speech', ...(cfg.routes ?? []).flatMap((route) => route.scopes.map((scope) => scope.id))]);
    const seed = db.prepare('INSERT INTO gemini_cooldowns(scope, until_at) VALUES (?, ?) ON CONFLICT(scope) DO NOTHING');
    for (const id of scopes) seed.run(id, Math.max(nextPacificMidnight(now), legacy.blocked ?? 0));
  }
  return geminiClient(cfg, fetch, undefined, quotaLedger(db, Date.now, cfg));
}
