/**
 * S7 destination filtering: the card list, its platform filter and the pager share one page state.
 * A destination is the chat's own type, so Groups includes both `group` and `supergroup`.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBot } from '../../src/bot/index.ts';
import { getSession } from '../../src/bot/session.ts';
import { parseConfig } from '../../src/config.ts';
import { openDb } from '../../src/db/index.ts';
import { ensurePrivateChat, upsertChat } from '../../src/db/repos/chats.ts';
import { upsertSource } from '../../src/db/repos/sources.ts';
import { insertSubscription } from '../../src/db/repos/subscriptions.ts';
import { ensureUser } from '../../src/db/repos/users.ts';
import type { Http } from '../../src/platform/http.ts';
import { callbackUpdate, fakeBotApi, startUpdate } from '../fake-api.ts';
import { allowUser } from '../seed.ts';

const TOKEN = '123456:AAHfakeTokenForTestsOnly_1234567890abc';
const USER_ID = 555;
const http: Http = async (url) => {
  throw new Error(`unexpected fetch ${url}`);
};

test('S7 filters by private, group and channel destinations through the same page state', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-s7-dest-'));
  const cfg = parseConfig({ BOT_TOKEN: TOKEN, ADMIN_CHAT_ID: '1', RSSHUB_BASE: 'http://rsshub.test', CALLBACK_INTERVAL_MS: '0', ADD_INTERVAL_MS: '0' });
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, USER_ID);
  let updateId = 10;

  try {
    const user = ensureUser(db, USER_ID);
    const dm = ensurePrivateChat(db, user.id, USER_ID);
    const group = upsertChat(db, { ownerUserId: user.id, tgChatId: -1001, type: 'group', title: 'Group', messageThreadId: null, canPost: true, verifiedAt: Date.now(), rightsJson: null });
    const channel = upsertChat(db, { ownerUserId: user.id, tgChatId: -1002, type: 'channel', title: 'Channel', messageThreadId: null, canPost: true, verifiedAt: Date.now(), rightsJson: null });

    const add = (title: string, chatId: number, platform = 'rss'): void => {
      const source = upsertSource(db, {
        platform,
        canonicalUrl: `https://${title.replaceAll(' ', '-').toLowerCase()}.test`,
        externalId: title,
        feedUrl: null,
        strategy: 'native_rss',
        title,
        avatarUrl: null,
      });
      insertSubscription(db, { userId: user.id, sourceId: source.id, chatId, deliver: true, nextSlotAt: null });
    };

    add('Private source', dm.id);
    for (let index = 1; index <= 5; index++) add(`Group source ${index}`, group.id);
    add('Group x source', group.id, 'x');
    add('Channel source', channel.id);

    const bot = createBot({ cfg, db, apiRoot: api.apiRoot, http });
    await bot.init();
    await bot.handleUpdate(startUpdate(1, USER_ID));
    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'menu:sources'));

    let html = String(api.last('editMessageText')?.body.rich_message?.html ?? '');
    assert.match(html, /<b>Source list<\/b>/);
    assert.match(html, /src:dest:private/);
    assert.match(html, /src:dest:groups/);
    assert.match(html, /src:dest:channels/);
    assert.match(html, /Channel source/);

    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'src:dest:groups'));
    html = String(api.last('editMessageText')?.body.rich_message?.html ?? '');
    assert.match(html, /<b>Source list · Groups<\/b>/);
    assert.match(html, /Showing 1–5 of 6/);
    assert.match(html, /Group source/);
    assert.doesNotMatch(html, /Private source|Channel source/);
    assert.equal(getSession(USER_ID).s7?.destination, 'groups');

    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'src:page:1'));
    html = String(api.last('editMessageText')?.body.rich_message?.html ?? '');
    assert.match(html, /Showing 6–6 of 6/);
    assert.equal(getSession(USER_ID).s7?.page, 1);
    assert.equal(getSession(USER_ID).s7?.destination, 'groups');

    // A platform chip intersects the destination without clearing it, and resets the page.
    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'src:filter:x'));
    html = String(api.last('editMessageText')?.body.rich_message?.html ?? '');
    assert.match(html, /Group x source/);
    assert.doesNotMatch(html, /Group source [1-5]/);
    assert.equal(getSession(USER_ID).s7?.platform, 'x');
    assert.equal(getSession(USER_ID).s7?.page, 0);
    assert.equal(getSession(USER_ID).s7?.destination, 'groups');

    // Both filters survive until each one is changed.
    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'src:dest:channels'));
    html = String(api.last('editMessageText')?.body.rich_message?.html ?? '');
    assert.doesNotMatch(html, /Channel source/, 'the channel is not on the x platform');
    assert.equal(getSession(USER_ID).s7?.platform, 'x');
    assert.equal(getSession(USER_ID).s7?.destination, 'channels');

    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'src:filter:all'));
    html = String(api.last('editMessageText')?.body.rich_message?.html ?? '');
    assert.match(html, /Channel source/);
    assert.doesNotMatch(html, /Group source|Private source/);

    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'src:dest:private'));
    html = String(api.last('editMessageText')?.body.rich_message?.html ?? '');
    assert.match(html, /Private source/);
    assert.doesNotMatch(html, /Group source|Channel source/);

    // Forged values are ignored rather than widening the list.
    const before = getSession(USER_ID).s7;
    await bot.handleUpdate(callbackUpdate(updateId++, USER_ID, 'src:dest:supergroup'));
    assert.deepEqual(getSession(USER_ID).s7, before);
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
