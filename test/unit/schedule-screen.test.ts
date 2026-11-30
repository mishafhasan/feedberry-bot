/**
 * S16 is a rich message, like My Sources: a heading with the page label, a rule, then one card per
 * source whose only action is its cadence pill. These cases pin the body and the one keyboard.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SourceCard } from '../../src/db/repos/subscriptions.ts';
import { scheduleListView, schedulePickerView } from '../../src/bot/screens/schedule.ts';

const card = (overrides: Partial<SourceCard> = {}): SourceCard => ({
  subscription_id: 1,
  source_id: 538644,
  platform: 'instagram',
  canonical_url: 'https://instagram.com/cristiano',
  title: 'Cristiano Ronaldo',
  avatar_url: null,
  enabled: 1,
  last_check_at: null,
  last_ok_at: null,
  last_error_code: null,
  consecutive_failures: 0,
  interval_minutes: null,
  content_types: null,
  keywords: null,
  ...overrides,
});

const blog = card({ subscription_id: 2, source_id: 7, platform: 'rss', canonical_url: 'https://blog.test', title: 'Blog', interval_minutes: 60 });

test('S16 rich list: a heading, a rule, then each source with its cadence pill', () => {
  const view = scheduleListView({ cards: [card(), blog], offset: 0, total: 2, page: 0, platforms: ['instagram', 'rss'], active: null });

  assert.match(view.html, /<p><b>⏰ Check schedule<\/b><br\/>Showing 1–2 of 2<br\/><i>Choose a source/);
  assert.match(view.html, /<a href="https:\/\/instagram.com\/cristiano">Cristiano Ronaldo<\/a><\/b> \| IG<br\/>Current: 08:00 &amp; 20:00/);
  assert.match(view.html, /data="src:sched:538644">🕒 08:00 &amp; 20:00<\/tg-button>/);
  assert.match(view.html, /data="src:sched:7">🕒 every 1 h<\/tg-button>/);
  assert.match(view.html, /data="sched:all">🌐 All sources<\/tg-button>/);
  assert.match(view.html, /data="sched:filter:all"/);
  assert.match(view.html, /data="sched:filter:instagram"/);
  assert.equal(view.html.match(/<hr\/>/g)?.length, 4, 'a rule above each card, one above the filters, and one before the bulk row');
});

test('S16 platform chips use the schedule callback and never show destination chips', () => {
  const view = scheduleListView({ cards: [card()], offset: 0, total: 1, page: 0, platforms: ['instagram', 'rss'], active: 'instagram' });

  assert.match(view.html, /style="primary" data="sched:filter:instagram"/);
  assert.doesNotMatch(view.html, /style="primary" data="sched:filter:all"/);
  assert.doesNotMatch(view.html, /src:dest:/, 'destination filtering belongs to My Sources only');
});

test('S16 keeps Back — and nothing else — in the keyboard', () => {
  const view = scheduleListView({ cards: [card()], offset: 0, total: 1, page: 0 });

  assert.deepEqual(view.keyboard.inline_keyboard, [[{ text: '← Back', callback_data: 'nav:back' }]]);
  assert.doesNotMatch(view.html, /nav:back/, 'Back is not repeated inside the message');
});

test('S16 with no sources prints the empty hint and offers no bulk row', () => {
  const view = scheduleListView({ cards: [], offset: 0, total: 0, page: 0 });

  assert.match(view.html, /No sources yet/);
  assert.doesNotMatch(view.html, /sched:all/);
  assert.doesNotMatch(view.html, /src:sched:/);
});

test('S16 pager only appears when there is another page', () => {
  const pages = scheduleListView({ cards: [card()], offset: 5, total: 12, page: 1 });

  assert.match(pages.html, /<tg-button-row align="center"><tg-button type="callback_data" data="sched:page:0">‹<\/tg-button><tg-button type="callback_data" data="sched:page:2">›<\/tg-button><\/tg-button-row>/);
  assert.doesNotMatch(scheduleListView({ cards: [card()], offset: 0, total: 1, page: 0 }).html, /sched:page:/);
});

test('S16 picker: the active cadence is marked and Back returns to the list', () => {
  const view = schedulePickerView(blog);

  assert.match(view.html, /Current: every 1 h/);
  assert.match(view.html, /data="sched:set:7:60">✅ Every 1 h<\/tg-button>/);
  assert.match(view.html, /data="sched:set:7:0">Default · 08:00 &amp; 20:00<\/tg-button>/, 'only the active choice is marked');
  assert.match(view.html, /sched:set:7:1440/);
  assert.deepEqual(view.keyboard.inline_keyboard, [[{ text: '← Back', callback_data: 'menu:schedule' }]]);
});

test('S16 bulk picker names the whole list and writes every source', () => {
  const view = schedulePickerView(null);

  assert.match(view.html, /🌐 All sources/);
  assert.match(view.html, /data="sched:setall:0">/);
  assert.match(view.html, /data="sched:setall:360">/);
  assert.deepEqual(view.keyboard.inline_keyboard, [[{ text: '← Back', callback_data: 'menu:schedule' }]]);
});