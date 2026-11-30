import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SourceCard } from '../../src/db/repos/subscriptions.ts';
import { PAGE_SIZE, mySourcesView } from '../../src/bot/screens/my-sources.ts';

const NOW = Date.UTC(2026, 0, 1, 12);

/** The reference card: icon + linked name and its platform, then `id: #<id>, source checked: <age>`.
 * The titles are the ones RSSHub actually ships: the card must print each platform once. */
const card = (overrides: Partial<SourceCard>): SourceCard => ({
  subscription_id: 1,
  source_id: 538644,
  platform: 'instagram',
  canonical_url: 'https://instagram.com/cristiano',
  title: 'Cristiano Ronaldo - Instagram',
  avatar_url: null,
  enabled: 1,
  last_check_at: NOW - 41_000,
  last_ok_at: null,
  last_error_code: null,
  consecutive_failures: 0,
  interval_minutes: null,
  content_types: null,
  ...overrides,
  keywords: overrides.keywords ?? null,
});

const cristiano = card({});
const godly = card({
  subscription_id: 2,
  source_id: 637556,
  platform: 'x',
  canonical_url: 'https://x.com/godly',
  title: 'Twitter @godly',
  enabled: 0,
  last_check_at: NOW - 600_000,
});

test('S7 rich message: a rule, then each card with its pills directly under it', () => {
  const view = mySourcesView({ cards: [cristiano, godly], offset: 0, total: 2, platforms: ['instagram', 'x'], active: null, page: 0, now: NOW });

  assert.equal(
    view.html,
    [
      '<p><b>Source list</b><br/>Showing 1–2 of 2</p>',
      '<hr/>',
      '<p><tg-emoji emoji-id="6282526363559666134">📸</tg-emoji> <b><a href="https://instagram.com/cristiano">Cristiano Ronaldo</a></b> | Instagram<br/>id: #538644, source checked: 41s</p>',
      '<tg-button-row align="left"><tg-button type="callback_data" style="danger" data="src:off:538644">Off</tg-button><tg-button type="callback_data" data="src:check:538644">⟳</tg-button><tg-button type="callback_data" style="danger" data="src:del:538644">🗑</tg-button></tg-button-row>',
      '<hr/>',
      '<p><tg-emoji emoji-id="6282804857829074968">✖️</tg-emoji> <b><a href="https://x.com/godly">@godly</a></b> | X<br/>id: #637556, source checked: 10m</p>',
      '<tg-button-row align="left"><tg-button type="callback_data" style="success" data="src:on:637556">On</tg-button><tg-button type="callback_data" data="src:check:637556">⟳</tg-button><tg-button type="callback_data" style="danger" data="src:del:637556">🗑</tg-button></tg-button-row>',
      '<hr/>',
      '<tg-button-row align="left"><tg-button type="callback_data" style="primary" data="src:filter:all">All</tg-button><tg-button type="callback_data" data="src:filter:instagram"><tg-emoji emoji-id="6282526363559666134">📸</tg-emoji> IG</tg-button><tg-button type="callback_data" data="src:filter:x"><tg-emoji emoji-id="6282804857829074968">✖️</tg-emoji> X</tg-button></tg-button-row>',
      '<tg-button-row align="left"><tg-button type="callback_data" style="primary" data="src:dest:all">All</tg-button><tg-button type="callback_data" data="src:dest:private">Private messages</tg-button><tg-button type="callback_data" data="src:dest:groups">Groups</tg-button><tg-button type="callback_data" data="src:dest:channels">Channels</tg-button></tg-button-row>',
    ].join(''),
  );
});

test('S7 keeps Back — and nothing else — in the keyboard', () => {
  const view = mySourcesView({ cards: [cristiano], offset: 0, total: 1, platforms: ['instagram'], active: null, page: 0, now: NOW });

  assert.deepEqual(view.keyboard.inline_keyboard, [[{ text: '← Back', callback_data: 'nav:back' }]]);
  assert.doesNotMatch(view.html, /nav:back/, 'Back is not repeated inside the message');
});

test('S7 filters wrap four per row and drop no platform', () => {
  const platforms = ['bluesky', 'facebook', 'instagram', 'pinterest', 'rss', 'threads', 'x'];
  const view = mySourcesView({ cards: [cristiano], offset: 0, total: 1, platforms, active: null, page: 0, now: NOW });
  const chipRows = view.html.split('<hr/>').at(-1) ?? '';

  assert.equal(chipRows.match(/<tg-button-row align="left">/g)?.length, 3, 'two platform rows plus one destination row');
  assert.match(chipRows.split('<tg-button-row align="left">').at(-2) ?? '', /src:filter:x/, 'the eighth platform chip stays reachable');
  assert.match(chipRows.split('<tg-button-row align="left">').at(-1) ?? '', /src:dest:channels/, 'the destination row closes the filters');
});

test('S7 marks platform and destination independently', () => {
  const view = mySourcesView({
    cards: [cristiano],
    offset: 0,
    total: 1,
    platforms: ['instagram', 'x'],
    active: 'instagram',
    destination: 'groups',
    page: 0,
    now: NOW,
  });

  assert.match(view.html, /<b>Source list · Groups<\/b>/);
  assert.match(view.html, /style="primary" data="src:filter:instagram"/);
  assert.match(view.html, /style="primary" data="src:dest:groups"/);
  assert.doesNotMatch(view.html, /style="primary" data="src:dest:all"/);
  assert.doesNotMatch(view.html, /style="primary" data="src:filter:all"/);
});

test('S7 marks the active filter and puts the pager after the chips', () => {
  const view = mySourcesView({
    cards: [cristiano],
    offset: PAGE_SIZE,
    total: PAGE_SIZE * 3,
    platforms: ['instagram', 'x'],
    active: 'instagram',
    page: 1,
    now: NOW,
  });
  const tail = view.html.split('<hr/>').at(-1) ?? '';

  assert.match(tail, /style="primary" data="src:filter:instagram"/);
  assert.doesNotMatch(tail, /style="primary" data="src:filter:all"/);
  assert.match(
    tail,
    /<tg-button-row align="center"><tg-button type="callback_data" data="src:page:0">‹<\/tg-button><tg-button type="callback_data" data="src:page:2">›<\/tg-button><\/tg-button-row>$/,
    'the pager closes the body',
  );
});
