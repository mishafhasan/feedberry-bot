import { nextPacificMidnight } from '../../src/digest/quota-clock.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../../src/db/index.ts';
import { quotaLedger, withinDigest, withinGeminiUnit } from '../../src/digest/quota.ts';

test('quota is paced across clock-minute boundaries and shared by legacy keys', () => {
  const db = openDb(':memory:');
  let now = 59_000;
  const ledger = quotaLedger(db, () => now);
  assert.equal(ledger.spent('gemini-4-hydrogen', 0, 0), false);
  ledger.spend('gemini-4-hydrogen', 0);
  now = 61_000;
  assert.equal(ledger.spent('gemini-4-hydrogen', 1, 0), true);
  now = 74_000;
  assert.equal(ledger.spent('gemini-4-hydrogen', 1, 0), false);
  db.close();
});

test('Pacific reset survives both daylight-saving changes', () => {
  assert.equal(nextPacificMidnight(Date.UTC(2026, 2, 8, 8)), Date.UTC(2026, 2, 9, 7));
  assert.equal(nextPacificMidnight(Date.UTC(2026, 10, 1, 7)), Date.UTC(2026, 10, 2, 8));
});

test('verified credentials on the same project share their model quota', () => {
  const db = openDb(':memory:');
  const now = Date.UTC(2026, 10, 1, 20);
  const scope = { id: 'project/model', rpm: 1, tpm: 100, rpd: 100, spacingMs: 60_000 };
  const routes = ['key-a', 'key-b', 'key-c'].map((key, index) => ({
    key, credentialId: key, project: index === 2 ? 'other' : 'project', model: 'flash',
    tasks: ['summary' as const], scopes: index === 2 ? [{ ...scope, id: 'other/model' }] : [scope],
  }));
  const ledger = quotaLedger(db, () => now, {
    routes, apiKeys: routes.map((route) => route.key), textModel: 'flash', ttsModel: '',
    textFallbacks: [], ttsFallbacks: [], maxPosts: 20,
  });
  assert.ok(ledger.reserve?.('flash', 0, 80, 0));
  assert.equal(ledger.reserve?.('flash', 0, 1, 1), false);
  assert.ok(ledger.reserve?.('flash', 0, 80, 2));
  db.close();
});


test('a digest has a persistent shared budget and a smaller budget per logical unit', () => {
  const db = openDb(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');
  const initial = Date.UTC(2026, 11, 1, 20);
  let now = initial;
  db.prepare('INSERT INTO digest_run_budget(digest_id, window_end, deadline) VALUES (?, ?, ?)').run(1, 1, now + 600_000);
  const budget = { id: 1, window: 1, limit: 2, deadline: now + 600_000 };
  const reserve = (unit: string) => withinDigest(budget, () => withinGeminiUnit(unit, () =>
    quotaLedger(db, () => now).reserve?.('flash', 0, 50, 0), 1));
  assert.ok(reserve('story-1'));
  now += 60_000;
  assert.equal(reserve('story-1'), false);
  assert.ok(reserve('story-2'));
  now += 60_000;
  assert.equal(reserve('story-3'), false);
  db.close();
});

test('open circuit allows one recovery probe and never waits for a daily reset', () => {
  const db = openDb(':memory:');
  let now = Date.UTC(2026, 11, 1, 20);
  const ledger = quotaLedger(db, () => now);
  for (let i = 0; i < 3; i++) ledger.report?.('flash', 0, 'transient');
  assert.equal(ledger.reserve?.('flash', 0, 50, 0), false);
  now += 120_000;
  assert.ok(ledger.reserve?.('flash', 0, 50, 0));
  now += 60_000;
  assert.equal(ledger.reserve?.('flash', 0, 50, 0), false);
  ledger.report?.('flash', 0, 'ok');
  assert.ok(ledger.reserve?.('flash', 0, 50, 0));
  ledger.block('flash', 0, nextPacificMidnight(now));
  assert.equal(ledger.readyAt?.('flash', 0, 0, 50), Infinity);
  db.close();
});
