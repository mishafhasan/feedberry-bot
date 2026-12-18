import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { Context } from 'grammy';
import { createBot } from '../../src/bot/index.ts';
import { handleInlineQuery } from '../../src/bot/inline.ts';
import { resetQuotas } from '../../src/bot/quotas.ts';
import type { BotDeps } from '../../src/bot/callbacks.ts';
import type { TelegraphPage } from '../../src/article/telegraph.ts';
import { parseConfig } from '../../src/config.ts';
import { openDb } from '../../src/db/index.ts';
import type { MediaEngine, MediaItem } from '../../src/media/media-engine.ts';
import { Coded, E } from '../../src/platform/errors.ts';
import type { Http } from '../../src/platform/http.ts';
import { TelegramSender } from '../../src/telegram/api.ts';
import { fakeBotApi, inlineQueryUpdate, type FakeApi } from '../fake-api.ts';
import { allowUser } from '../seed.ts';

const TOKEN = '123456:AAHfakeTokenForTestsOnly_1234567890abc';
const PHOTO = fileURLToPath(new URL('../fixtures/media/photo.jpg', import.meta.url));
const VIDEO = fileURLToPath(new URL('../fixtures/media/video.mp4', import.meta.url));

const photo = (): MediaItem => ({ kind: 'photo', url: 'https://cdn.test/p.jpg', picker: true });
const video = (): MediaItem => ({ kind: 'video', url: 'https://cdn.test/v.mp4', picker: false });

const cfgFor = (extra: Record<string, string> = {}) =>
  parseConfig({ BOT_TOKEN: TOKEN, ADMIN_CHAT_ID: '1', RSSHUB_BASE: 'http://rsshub.test', CALLBACK_INTERVAL_MS: '0', ADD_INTERVAL_MS: '0', MAX_DOWNLOADS_PER_DAY: '5', ...extra });

interface ResolveFixture {
  items: MediaItem[];
  title: string | null;
  artist: string | null;
  publishedAt?: number | null;
}

function engineOf(map: Record<string, ResolveFixture>): MediaEngine {
  return {
    async resolve(url) {
      return map[url] ?? { items: [], title: null, artist: null };
    },
    async download(item, dir) {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${Date.now()}-${Math.random()}.${item.kind === 'photo' ? 'jpg' : 'mp4'}`);
      copyFileSync(item.kind === 'photo' ? PHOTO : VIDEO, path);
      return path;
    },
  };
}

const noFetch: Http = async (url) => {
  throw new Error(`unexpected fetch ${url}`);
};

const answerOf = (call: { body: Record<string, any> } | undefined): { results: Array<Record<string, any>>; button: { text: string; start_parameter: string }; cache_time?: number; is_personal?: boolean; inline_query_id?: string } => ({
  results: (call?.body.results ?? []) as Array<Record<string, any>>,
  button: call?.body.button as { text: string; start_parameter: string },
  cache_time: call?.body.cache_time,
  is_personal: call?.body.is_personal,
  inline_query_id: call?.body.inline_query_id,
});

/** The handler runs detached from the update loop, so tests wait for its answer by query id. */
async function inlineAnswer(api: FakeApi, queryId: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const call = api.calls.find((candidate) => candidate.method === 'answerInlineQuery' && candidate.body.inline_query_id === queryId);
    if (call) return answerOf(call);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no inline answer for ${queryId}`);
}

test('inline: a photo post uploads a scratch copy and answers with a cached photo result', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-photo-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 701);
  const engine = engineOf({ 'https://instagram.com/p/C1': { items: [photo()], title: 'Sunset over the bay', artist: 'cristiano' } });

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http: noFetch, media: engine });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 701, 'https://www.instagram.com/p/C1/'));

    const answer = await inlineAnswer(api, 'iq1');
    assert.equal(answer.inline_query_id, 'iq1');
    assert.equal(answer.is_personal, true);
    assert.equal(answer.results.length, 1);
    const result = answer.results[0];
    assert.equal(result?.type, 'photo');
    assert.match(String(result?.photo_file_id), /^fid-photo-\d+$/);
    assert.equal(result?.parse_mode, 'HTML');
    assert.match(String(result?.caption), /Sunset over the bay/);
    assert.match(String(result?.caption), /Instagram/);
    assert.match(String(result?.caption), /https:\/\/instagram\.com\/p\/C1/);

    const upload = api.calls.find((call) => call.method === 'sendPhoto');
    assert.equal(Number(upload?.body.chat_id), 701, 'the scratch upload goes to the requester DM');
    assert.equal(String(upload?.body.disable_notification), 'true', 'the scratch upload is silent');
    assert.ok(api.calls.some((call) => call.method === 'deleteMessage'), 'the scratch message is deleted');

    const row = db.prepare('SELECT post_id, status FROM deliveries ORDER BY id DESC LIMIT 1').get() as { post_id: number | null; status: string };
    assert.equal(row.post_id, null);
    assert.equal(row.status, 'sent');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a photo carousel uploads as one media group and returns one cached photo per slide', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-album-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 702);
  const engine = engineOf({ 'https://instagram.com/p/CAR': { items: [photo(), photo()], title: 'Two views', artist: 'cristiano' } });

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http: noFetch, media: engine });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 702, 'https://www.instagram.com/p/CAR/'));

    const answer = await inlineAnswer(api, 'iq1');
    assert.deepEqual(answer.results.map((result) => result.type), ['photo', 'photo']);
    assert.deepEqual(answer.results.map((result) => result.id), ['m0', 'm1']);
    assert.equal(new Set(answer.results.map((result) => result.photo_file_id)).size, 2, 'each slide keeps its own file_id');
    assert.equal(api.calls.filter((call) => call.method === 'sendMediaGroup').length, 1, 'the album is one upload');
    assert.equal(api.calls.filter((call) => call.method === 'deleteMessage').length, 2, 'both scratch messages are deleted');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a website page returns an article result previewing its Telegraph Instant View page', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-article-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 703);
  const html = `<html><head><title>Offline story</title></head><body><article><h1>Offline story</h1><p>${'word '.repeat(120)}</p></article></body></html>`;
  const http: Http = async (url) => ({ status: 200, url, contentType: 'text/html', body: html });
  const pages: TelegraphPage[] = [];
  const telegraph = {
    async createPage(page: TelegraphPage): Promise<string> {
      pages.push(page);
      return 'https://telegra.ph/Inline-story';
    },
  };

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http, media: engineOf({}), telegraph });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 703, 'https://blog.example.test/story'));

    const answer = await inlineAnswer(api, 'iq1');
    assert.equal(answer.results.length, 1);
    const result = answer.results[0];
    assert.equal(result?.type, 'article');
    assert.match(String(result?.title), /Offline story/);
    assert.equal(result?.url, 'https://telegra.ph/Inline-story');
    const content = result?.input_message_content as { message_text: string; parse_mode: string; link_preview_options: { url: string } };
    assert.equal(content.parse_mode, 'HTML');
    assert.equal(content.link_preview_options.url, 'https://telegra.ph/Inline-story');
    assert.match(content.message_text, /telegra\.ph\/Inline-story/);
    assert.equal(pages.length, 1, 'the Telegraph page is published once');
    assert.ok(!api.calls.some((call) => call.method === 'sendPhoto' || call.method === 'sendMediaGroup'), 'no media upload for an article');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a words-only post returns a text article result with its link preview', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-text-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 704);
  const canonical = 'https://jacobwren.tumblr.com/post/802858401532116992';
  const words = 'But AI can’t do your job. It can help you do your job.';
  const engine = engineOf({ [canonical]: { items: [], title: words, artist: 'jacobwren', publishedAt: Date.UTC(2025, 11, 13, 22, 37) } });

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http: noFetch, media: engine });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 704, 'https://www.tumblr.com/jacobwren/802858401532116992?source=share'));

    const answer = await inlineAnswer(api, 'iq1');
    assert.equal(answer.results.length, 1);
    const result = answer.results[0];
    assert.equal(result?.type, 'article');
    assert.match(String(result?.title), /But AI can’t do your job/);
    const content = result?.input_message_content as { message_text: string; parse_mode: string; link_preview_options: { url: string } };
    assert.equal(content.parse_mode, 'HTML');
    assert.equal(content.link_preview_options.url, canonical);
    assert.match(content.message_text, /But AI can’t do your job/);
    assert.match(content.message_text, /https:\/\/jacobwren\.tumblr\.com\/post\/802858401532116992/);
    assert.ok(!api.calls.some((call) => call.method === 'sendPhoto' || call.method === 'sendMediaGroup'), 'no upload for text-only');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: empty, profile and login-gated links answer with empty results and a switch-PM button', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-notices-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 705);

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http: noFetch, media: engineOf({}) });
    await bot.init();

    await bot.handleUpdate(inlineQueryUpdate(1, 705, ''));
    let answer = await inlineAnswer(api, 'iq1');
    assert.equal(answer.results.length, 0);
    assert.equal(answer.button.text, 'Paste a post link after @FeedBerryBot');
    assert.equal(answer.button.start_parameter, 'inline');

    await bot.handleUpdate(inlineQueryUpdate(2, 705, 'https://www.instagram.com/cristiano/'));
    answer = await inlineAnswer(api, 'iq2');
    assert.equal(answer.results.length, 0);
    assert.equal(answer.button.text, 'Send a post link, not a profile');

    await bot.handleUpdate(inlineQueryUpdate(3, 705, 'https://www.instagram.com/stories/cristiano/123/'));
    answer = await inlineAnswer(api, 'iq3');
    assert.equal(answer.results.length, 0);
    assert.equal(answer.button.text, 'Login required — open FeedBerry');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a denied user gets a button to the bot and one access request is recorded', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-denied-'));
  const db = openDb(join(dir, 'bot.db'));

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http: noFetch, media: engineOf({}) });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 706, 'https://www.instagram.com/p/C1/'));
    await bot.handleUpdate(inlineQueryUpdate(2, 706, 'https://www.instagram.com/p/C2/'));

    const answer = await inlineAnswer(api, 'iq2');
    assert.equal(answer.results.length, 0);
    assert.equal(answer.button.text, 'Open FeedBerry');
    assert.equal(answer.button.start_parameter, 'inline');
    const event = db.prepare("SELECT COUNT(*) AS n FROM events WHERE code = 'access_requested' AND chat_id = 706").get() as { n: number };
    assert.equal(event.n, 1, 'the request is recorded once, not per inline keystroke');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: downloads share MAX_DOWNLOADS_PER_DAY and have their own per-user throttle', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-quota-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 707);
  allowUser(db, 708);
  const engine = engineOf({
    'https://instagram.com/p/C1': { items: [photo()], title: 'One', artist: 'cristiano' },
    'https://instagram.com/p/C2': { items: [photo()], title: 'Two', artist: 'cristiano' },
  });

  try {
    const bot = createBot({ cfg: cfgFor({ MAX_DOWNLOADS_PER_DAY: '1' }), db, apiRoot: api.apiRoot, http: noFetch, media: engine });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 707, 'https://www.instagram.com/p/C1/'));
    assert.equal((await inlineAnswer(api, 'iq1')).results.length, 1);
    await bot.handleUpdate(inlineQueryUpdate(2, 707, 'https://www.instagram.com/p/C2/'));
    const capped = await inlineAnswer(api, 'iq2');
    assert.equal(capped.results.length, 0);
    assert.equal(capped.button.text, 'Daily download limit reached');
    assert.equal(api.calls.filter((call) => call.method === 'sendPhoto').length, 1, 'the second query never uploads');

    resetQuotas();
    const throttledBot = createBot({ cfg: cfgFor({ CALLBACK_INTERVAL_MS: '10000' }), db, apiRoot: api.apiRoot, http: noFetch, media: engine });
    await throttledBot.init();
    await throttledBot.handleUpdate(inlineQueryUpdate(3, 708, 'https://www.instagram.com/p/C1/'));
    assert.equal((await inlineAnswer(api, 'iq3')).results.length, 1);
    await throttledBot.handleUpdate(inlineQueryUpdate(4, 708, 'https://www.instagram.com/p/C2/'));
    const throttled = await inlineAnswer(api, 'iq4');
    assert.equal(throttled.results.length, 0);
    assert.equal(throttled.button.text, 'Slow down a moment — try again');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a failed upload falls back to the post text and link', async () => {
  const api = await fakeBotApi({}, { failMediaOnce: true });
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-upload-fail-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 710);
  const engine = engineOf({ 'https://instagram.com/p/C1': { items: [photo()], title: 'The post words', artist: 'cristiano' } });

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http: noFetch, media: engine });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 710, 'https://www.instagram.com/p/C1/'));

    const answer = await inlineAnswer(api, 'iq1');
    assert.equal(answer.results.length, 1);
    const result = answer.results[0];
    assert.equal(result?.type, 'article');
    const content = result?.input_message_content as { message_text: string; link_preview_options: { url: string } };
    assert.match(content.message_text, /The post words/);
    assert.equal(content.link_preview_options.url, 'https://instagram.com/p/C1');
    assert.equal(api.calls.filter((call) => call.method === 'sendPhoto').length, 1, 'one refused upload attempt');
    assert.equal(api.calls.filter((call) => call.method === 'deleteMessage').length, 0, 'nothing was stored to delete');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a slow download answers with a link fallback before the query expires', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-slow-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 709);
  const slow: MediaEngine = {
    resolve(_url, signal) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Coded(E.NO_MEDIA, 'aborted')), { once: true });
      });
    },
    async download() {
      throw new Error('never downloaded');
    },
  };

  try {
    const cfg = cfgFor();
    const bot = createBot({ cfg, db, apiRoot: api.apiRoot, http: noFetch, media: slow });
    await bot.init();
    const answers: Array<{ results: Array<Record<string, any>>; other: Record<string, any> }> = [];
    const ctx = {
      inlineQuery: {
        id: 'iq-slow',
        from: { id: 709, is_bot: false, first_name: 'Tester' },
        query: 'https://www.instagram.com/p/C1/',
        offset: '',
        chat_type: 'sender',
      },
      answerInlineQuery: async (results: Array<Record<string, any>>, other: Record<string, any>) => {
        answers.push({ results, other });
        return true;
      },
    } as unknown as Context;
    const deps: BotDeps = { cfg, db, http: noFetch, media: slow, thumbnail: async () => null, sender: new TelegramSender(bot.api) };

    const started = Date.now();
    await handleInlineQuery(ctx, deps, 40);
    assert.ok(Date.now() - started < 1000, 'the deadline wins instead of waiting for the slow engine');
    assert.equal(answers.length, 1);
    const result = answers[0]?.results[0];
    assert.equal(result?.type, 'article');
    const content = result?.input_message_content as { message_text: string; link_preview_options: { url: string } };
    assert.equal(content.message_text, 'https://instagram.com/p/C1');
    assert.equal(content.link_preview_options.url, 'https://instagram.com/p/C1');
    assert.equal(result?.description, 'Open FeedBerry to finish this download.');
    assert.equal((answers[0]?.other.button as { start_parameter: string }).start_parameter, 'inline');
    const row = db.prepare('SELECT post_id, status, error_code FROM deliveries ORDER BY id DESC LIMIT 1').get() as { post_id: number | null; status: string; error_code: string | null };
    assert.equal(row.post_id, null);
    assert.equal(row.status, 'failed', 'a timed-out attempt still counts against the daily quota');
    assert.equal(row.error_code, 'timeout');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: after timeout, partial downloaded files are never uploaded', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-partial-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 711);
  let downloads = 0;
  const partial: MediaEngine = {
    async resolve() {
      return { items: [photo(), photo()], title: 'Two slow views', artist: 'cristiano' };
    },
    download(_item, workDir, signal) {
      downloads++;
      mkdirSync(workDir, { recursive: true });
      const path = join(workDir, `p${downloads}.jpg`);
      copyFileSync(PHOTO, path);
      if (downloads === 1) return Promise.resolve(path);
      // The second transfer settles only after the deadline aborts it, leaving partial files behind.
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve(path), { once: true }));
    },
  };

  try {
    const cfg = cfgFor();
    const bot = createBot({ cfg, db, apiRoot: api.apiRoot, http: noFetch, media: partial });
    await bot.init();
    const answers: unknown[] = [];
    const ctx = {
      inlineQuery: {
        id: 'iq-partial',
        from: { id: 711, is_bot: false, first_name: 'Tester' },
        query: 'https://www.instagram.com/p/PARTIAL/',
        offset: '',
        chat_type: 'sender',
      },
      answerInlineQuery: async (results: unknown, other: unknown) => {
        answers.push({ results, other });
        return true;
      },
    } as unknown as Context;
    const deps: BotDeps = { cfg, db, http: noFetch, media: partial, thumbnail: async () => null, sender: new TelegramSender(bot.api) };

    await handleInlineQuery(ctx, deps, 30);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(answers.length, 1, 'the deadline still answers once');
    assert.equal(api.calls.filter((call) => call.method === 'sendPhoto' || call.method === 'sendMediaGroup').length, 0, 'partial files are never uploaded');
    assert.equal(api.calls.filter((call) => call.method === 'deleteMessage').length, 0);
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a media post too large to upload falls back to an article with the labelled clip link', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-oversize-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 712);
  const huge: MediaEngine = {
    async resolve() {
      return { items: [{ kind: 'video', url: 'https://cdn.test/big.mp4', picker: false }], title: 'A huge clip', artist: 'cristiano' };
    },
    async size() {
      return 51 * 1024 * 1024;
    },
    async download() {
      throw new Error('an oversized clip must not be downloaded');
    },
  };

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http: noFetch, media: huge });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 712, 'https://www.instagram.com/p/BIG/'));

    const answer = await inlineAnswer(api, 'iq1');
    assert.equal(answer.results.length, 1);
    const result = answer.results[0];
    assert.equal(result?.type, 'article');
    const content = result?.input_message_content as { message_text: string; link_preview_options: { url: string } };
    assert.match(content.message_text, /A huge clip/);
    assert.match(content.message_text, /🎬 <a href="https:\/\/cdn\.test\/big\.mp4">Video 1<\/a>/);
    assert.equal(content.link_preview_options.url, 'https://instagram.com/p/BIG');
    assert.equal(api.calls.filter((call) => call.method === 'sendVideo' || call.method === 'sendPhoto' || call.method === 'sendMediaGroup').length, 0, 'nothing is uploaded for an oversized clip');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('inline: a YouTube community post uses the page adapter and returns its photo', async () => {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'feedberry-inline-youtube-post-'));
  const db = openDb(join(dir, 'bot.db'));
  allowUser(db, 713);
  const fixture = readFileSync(fileURLToPath(new URL('../fixtures/youtube/post-image.html', import.meta.url)), 'utf8');
  const seen: string[] = [];
  const http: Http = async (url) => {
    seen.push(url);
    if (new URL(url).hostname.endsWith('youtube.com')) return { status: 200, url, contentType: 'text/html; charset=utf-8', body: fixture };
    throw new Error(`unexpected fetch ${url}`);
  };
  let resolves = 0;
  const engine: MediaEngine = {
    async resolve() {
      resolves++;
      return { items: [], title: 'cobalt fallback', artist: null };
    },
    async download(_item, workDir) {
      mkdirSync(workDir, { recursive: true });
      const path = join(workDir, 'photo.jpg');
      copyFileSync(PHOTO, path);
      return path;
    },
  };

  try {
    const bot = createBot({ cfg: cfgFor(), db, apiRoot: api.apiRoot, http, media: engine });
    await bot.init();
    await bot.handleUpdate(inlineQueryUpdate(1, 713, 'https://www.youtube.com/post/UgkxGuBM_v4CJugE7V-Dns33VhSMVB0_UL_F'));

    const answer = await inlineAnswer(api, 'iq1');
    assert.equal(answer.results.length, 1);
    const result = answer.results[0];
    assert.equal(result?.type, 'photo');
    assert.match(String(result?.photo_file_id), /^fid-photo-\d+$/);
    assert.match(String(result?.caption), /Ceylon Focus News/);
    assert.match(String(result?.caption), /உலகெங்கிலும்/);
    assert.equal(resolves, 0, 'cobalt is never asked for a community post');
    assert.ok(seen.length >= 1, 'the community post page is fetched');
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
