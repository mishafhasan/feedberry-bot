/**
 * ADR-028: the schedule and the paste are two doors into one pipeline. Every case here runs the same
 * post through Download Mode and through a seeded scheduled delivery, then compares what the reader gets.
 */
import assert from 'node:assert/strict';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBot } from '../../src/bot/index.ts';
import { parseConfig } from '../../src/config.ts';
import { openDb } from '../../src/db/index.ts';
import { ensurePrivateChat } from '../../src/db/repos/chats.ts';
import { markPendingDelivery } from '../../src/db/repos/deliveries.ts';
import { insertPosts } from '../../src/db/repos/posts.ts';
import { upsertSource } from '../../src/db/repos/sources.ts';
import { insertSubscription } from '../../src/db/repos/subscriptions.ts';
import { ensureUser, upsertAllowedUser } from '../../src/db/repos/users.ts';
import type { MediaEngine, MediaItem } from '../../src/media/media-engine.ts';
import { Coded, E } from '../../src/platform/errors.ts';
import { parseYouTubePost } from '../../src/platform/feed/youtube-post.ts';
import type { FeedMedia } from '../../src/platform/feed/native.ts';
import type { Http } from '../../src/platform/http.ts';
import { deliverPending } from '../../src/pipeline/run.ts';
import { TelegramSender } from '../../src/telegram/api.ts';
import { commandUpdate, fakeBotApi, startUpdate, textUpdate } from '../fake-api.ts';

const TOKEN = '123456:AAHfakeTokenForTestsOnly_1234567890abc';
const USER_ID = 640;
const MB = 1024 * 1024;

interface Post {
  platform: string;
  /** The canonical link both doors use: a feed stores this, a paste resolves to it. */
  link: string;
  title: string;
  artist: string;
  publishedAt: number;
  /** Feed media, the only source a community post has. */
  media?: FeedMedia[];
  /** The feed's own words, when they carry a player line the paste door never sees. */
  summary?: string;
  /** The words the post page states (`og:description`), which the paste door reads when the engine walls. */
  text?: string;
  /** A raw social-card description, when the caption envelope matters more than the flattened words. */
  pageDescription?: string;
  /** The page's canonical post URL, which can name an account absent from a short link. */
  canonicalUrl?: string;
  /** The account's own feed, as RSSHub answers it: where a walled extract leaves the two doors equal. */
  feed?: { url: string; itemUrl: string; photo: string; photos?: string[]; publishedAt: number; summary?: string };
  /** What the extractor answers for the post link, per quality rung. */
  resolve: (quality?: string) => MediaItem[];
  /** A translated extractor title, when X supplied one. */
  engineTitle?: string;
  translated?: boolean;
  mirrorVideo?: { url: string; thumbnail_url: string };
  /** Poster the extractor states, when it states one. */
  poster?: string;
  /** A page the adapters read instead of a bare card (a YouTube community post). */
  page?: string;
  /** Bytes each URL lands, for the 50 MB gate. */
  sizes?: Record<string, number>;
  /** URLs the CDN refuses, to exercise the page-poster fallback. */
  failDownloads?: string[];
}

/** A deterministic engine: sparse files, a size the CDN would report, per-rung results. */
function engineOf(post: Post, calls: { downloads: string[]; sizes: number[] }): MediaEngine {
  return {
    async resolve(_url, _signal, quality) {
      return { items: post.resolve(quality), title: post.engineTitle ?? post.title, artist: post.artist, publishedAt: post.publishedAt, ...(post.translated ? { translated: true } : {}) };
    },
    async size(item) {
      return post.sizes?.[item.url] ?? null;
    },
    async download(item, dir) {
      calls.downloads.push(item.url);
      if (post.failDownloads?.includes(item.url)) throw new Coded(E.NO_MEDIA, 'HTTP 403 for media URL');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${item.kind}-${calls.downloads.length}.bin`);
      const bytes = post.sizes?.[item.url] ?? 2048;
      if (bytes < MB) {
        writeFileSync(path, Buffer.alloc(bytes, 1));
      } else {
        const fd = openSync(path, 'w');
        ftruncateSync(fd, bytes);
        closeSync(fd);
      }
      calls.sizes.push(bytes);
      return path;
    },
  };
}

/** The post page as the app reads it: no name, no description, no date — the engine carries those. */
const pageHttp = (post: Post): Http => async (url) => {
  if (url.includes('api.fxtwitter.com')) return { status: 200, url, contentType: 'application/json', body: JSON.stringify({ tweet: { text: post.title, ...(post.mirrorVideo && { media: { all: [{ type: 'video', ...post.mirrorVideo }] } }) } }) };
  if (post.feed !== undefined && url === post.feed.url) {
    const { itemUrl, photo, photos, publishedAt, summary } = post.feed;
    const enclosures = (photos ?? [photo]).map((each) => `<enclosure url="${each}" type="image/jpeg"/>`).join('');
    const description = summary === undefined ? '' : `<description>${summary.replace(/\n/g, '&lt;br&gt;')}</description>`;
    return {
      status: 200,
      url,
      contentType: 'application/rss+xml',
      body: `<?xml version="1.0"?><rss version="2.0"><channel><title>creator</title><item><title>${post.title}</title><link>${itemUrl}</link><guid>${itemUrl}</guid><pubDate>${new Date(publishedAt).toUTCString()}</pubDate>${description}${enclosures}</item></channel></rss>`,
    };
  }
  if (post.page !== undefined) return { status: 200, url, contentType: 'text/html', body: post.page };
  const image = post.poster === undefined ? '' : `<meta property="og:image" content="${post.poster}"/>`;
  const description = post.pageDescription ?? post.text;
  const descriptionTag = description === undefined ? '' : `<meta property="og:description" content="${description}"/>`;
  const canonical = post.canonicalUrl === undefined ? '' : `<meta property="og:url" content="${post.canonicalUrl}"/>`;
  return { status: 200, url, contentType: 'text/html', body: `<html><head>${image}${descriptionTag}${canonical}</head><body></body></html>` };
};

/** A YouTube community post, read from the captured page the parser tests already rely on. */
function communityPost(): Post {
  const html = readFileSync(fileURLToPath(new URL('../fixtures/youtube/post-video.html', import.meta.url)), 'utf8');
  const id = 'UgkxvMrKTpUbvqLPjv-lVi7N0wn68DV_NCBQ';
  const doc = parseYouTubePost(html, id);
  assert.ok(doc, 'the fixture is a real community post');
  return {
    platform: 'youtube',
    link: `https://youtube.com/post/${id}`,
    title: doc.text,
    artist: doc.author ?? 'MrBeast',
    publishedAt: doc.publishedAt ?? 0,
    media: doc.videos.map((url) => ({ url, type: 'video' })),
    // Cobalt answers the post page with the page's own images: they are not the post's media, and
    // resolving the page at all is what put two pictures on the schedule and none on the paste (ADR-028).
    resolve: () => [
      { kind: 'photo', url: 'https://yt3.ggpht.com/page-a.jpg', picker: true },
      { kind: 'photo', url: 'https://yt3.ggpht.com/page-b.jpg', picker: true },
    ],
    sizes: { 'https://i.ytimg.com/vi/tycyv2eoOaU/hqdefault.jpg': 8192 },
    page: html,
  };
}

const config = (): ReturnType<typeof parseConfig> =>
  parseConfig({ BOT_TOKEN: TOKEN, ADMIN_CHAT_ID: '1', RSSHUB_BASE: 'http://rsshub.test', CALLBACK_INTERVAL_MS: '0', ADD_INTERVAL_MS: '0' });

interface Result {
  html: string;
  media: number;
  labels: number;
}

const resultOf = (rich: { html?: string; media?: unknown[] } | undefined): Result => {
  const html = String(rich?.html ?? '');
  return { html, media: (rich?.media ?? []).length, labels: (html.match(/🎬 <a href="[^"]+">Video \d<\/a>/g) ?? []).length };
};

/** Stage 3 → 7 through `deliverPending`, the schedule's own door. */
async function scheduled(post: Post): Promise<Result> {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'parity-sched-'));
  const db = openDb(join(dir, 'bot.db'));
  const calls = { downloads: [] as string[], sizes: [] as number[] };
  try {
    const user = ensureUser(db, USER_ID);
    const chat = ensurePrivateChat(db, user.id, USER_ID);
    const source = upsertSource(db, { platform: post.platform, canonicalUrl: post.link, externalId: post.artist, feedUrl: null, strategy: 'native_rss', title: post.artist, avatarUrl: null });
    insertSubscription(db, { userId: user.id, sourceId: source.id, chatId: chat.id, deliver: true, nextSlotAt: null });
    const rows = insertPosts(db, source.id, [{ guid: 'parity', link: post.link, title: post.title, summary: post.summary ?? null, publishedAt: post.publishedAt, media: post.media ?? [] }]);
    for (const row of rows) markPendingDelivery(db, row.id, chat.id);

    const cfg = config();
    const engine = engineOf(post, calls);
    const http = pageHttp(post);
    const bot = createBot({ cfg, db, apiRoot: api.apiRoot, http, media: engine });
    await bot.init();
    const delivered = await deliverPending({ db, cfg, http, media: engine, thumbnail: async () => null, sender: new TelegramSender(bot.api) }, source.id);
    assert.equal(delivered.delivered, 1, 'the scheduled post is delivered');
    return resultOf(api.last('sendRichMessage')?.body.rich_message);
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/** Stage 1 → 7 through the bot's Download Mode handler, the paste's door. */
async function download(post: Post): Promise<Result> {
  const api = await fakeBotApi();
  const dir = mkdtempSync(join(tmpdir(), 'parity-dl-'));
  const db = openDb(join(dir, 'bot.db'));
  const calls = { downloads: [] as string[], sizes: [] as number[] };
  try {
    upsertAllowedUser(db, USER_ID);
    const cfg = config();
    const engine = engineOf(post, calls);
    const http = pageHttp(post);
    const bot = createBot({ cfg, db, apiRoot: api.apiRoot, http, media: engine });
    await bot.init();
    await bot.handleUpdate(startUpdate(1, USER_ID));
    await bot.handleUpdate(commandUpdate(2, USER_ID, 'download'));
    await bot.handleUpdate(textUpdate(3, USER_ID, post.link));
    const rich = api.last('sendRichMessage')?.body.rich_message;
    assert.ok(rich !== undefined, `Download Mode answered with a rich message (saw ${api.calls.map((call) => call.method).join(',')})`);
    return resultOf(rich);
  } finally {
    db.close();
    await api.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const small = (url: string, extra: Partial<MediaItem> = {}): MediaItem => ({ kind: 'video', url, picker: false, ...extra });

const cases: Array<{ name: string; post: Post; expect: (result: Result) => void }> = [
  {
    name: '(a) a small Instagram clip attaches inline',
    post: {
      platform: 'instagram',
      link: 'https://instagram.com/p/SmallClip',
      title: 'A short clip',
      artist: 'cristiano',
      publishedAt: Date.UTC(2026, 10, 13, 9, 30),
      resolve: () => [small('https://cdn.test/small.mp4')],
      poster: 'https://cdn.test/small.jpg',
      sizes: { 'https://cdn.test/small.mp4': 2 * MB, 'https://cdn.test/small.jpg': 2048 },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the clip itself is uploaded');
      assert.match(result.html, /<tg-slideshow><video src="tg:\/\/video\?id=m0"><\/video><\/tg-slideshow>/);
      assert.equal(result.labels, 0, 'nothing to link');
    },
  },
  {
    name: '(b) a large X clip shows its label and poster',
    post: {
      platform: 'x',
      link: 'https://x.com/who/status/123',
      title: 'A two-hour course',
      artist: '@who',
      publishedAt: Date.UTC(2026, 10, 13, 10, 0),
      resolve: (quality) => [small(quality === '720' ? 'https://cdn.test/x-720.mp4' : 'https://cdn.test/x-1080.mp4')],
      poster: 'https://cdn.test/x.jpg',
      sizes: { 'https://cdn.test/x-1080.mp4': 490 * MB, 'https://cdn.test/x-720.mp4': 190 * MB, 'https://cdn.test/x.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.labels, 1, 'one labelled link');
      assert.equal(result.media, 1, 'the poster rides as the only upload');
      assert.match(result.html, /<tg-slideshow><img src="tg:\/\/photo\?id=m0"\/><\/tg-slideshow>/, 'the poster is above the label');
      assert.match(result.html, /🎬 <a href="https:\/\/cdn\.test\/x-1080\.mp4">Video 1<\/a>/, 'the label points at the 1080 URL');
    },
  },
  {
    name: '(c) a YouTube community clip keeps its poster and label',
    post: communityPost(),
    expect: (result) => {
      assert.equal(result.labels, 1);
      assert.equal(result.media, 1, 'only the derived poster, never the page images cobalt would answer');
      assert.match(result.html, /🎬 <a href="https:\/\/youtu\.be\/tycyv2eoOaU">Video 1<\/a>/);
      assert.doesNotMatch(result.html, /<p>[^<]*https?:\/\//, 'no raw URL on its own line');
    },
  },
  {
    name: '(d) a two-clip Instagram carousel stays inline',
    post: {
      platform: 'instagram',
      link: 'https://instagram.com/p/Carousel',
      title: 'Two clips',
      artist: 'nasa',
      publishedAt: Date.UTC(2026, 10, 13, 12, 0),
      resolve: () => [
        { kind: 'photo', url: 'https://cdn.test/i.jpg', picker: true },
        { kind: 'video', url: 'https://cdn.test/v1.mp4', picker: true },
        { kind: 'video', url: 'https://cdn.test/v2.mp4', picker: true },
      ],
      sizes: { 'https://cdn.test/i.jpg': 3000, 'https://cdn.test/v1.mp4': 4 * MB, 'https://cdn.test/v2.mp4': 3 * MB },
    },
    expect: (result) => {
      assert.equal(result.media, 3, 'both clips and the photo are uploaded');
      assert.equal(result.labels, 0, 'no link is needed');
    },
  },
  {
    name: '(e) a feed player line never prints beside the clip it linked',
    post: {
      platform: 'x',
      link: 'https://x.com/who/status/456',
      title: 'Made with Seedance',
      // ADR-021 stores the embedded player as its own line; the paste door reads the tweet instead.
      summary: 'Made with Seedance\n\n🎬 https://video.twimg.com/amplify/456/clip.mp4?tag=29',
      artist: '@who',
      publishedAt: Date.UTC(2026, 10, 13, 13, 0),
      resolve: () => [small('https://video.twimg.com/amplify/456/clip.mp4?tag=29')],
      sizes: { 'https://video.twimg.com/amplify/456/clip.mp4?tag=29': 2 * MB },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the clip rides inline');
      assert.equal(result.labels, 0, 'a clip that fits is never linked');
      assert.doesNotMatch(result.html, /video\.twimg\.com/, 'and its direct URL never prints');
    },
  },
  {
    name: '(f) an oversized X clip shows the extractor\'s own poster, never the page card',
    post: {
      platform: 'x',
      link: 'https://x.com/who/status/789',
      title: 'A long clip',
      artist: '@who',
      publishedAt: Date.UTC(2026, 10, 13, 14, 0),
      // X states the clip's own frame here; the page's og:image is the link card's picture, so it is absent.
      resolve: () => [small('https://cdn.test/x-1080.mp4', { poster: 'https://pbs.twimg.com/amplify_video_thumb/789/img/a.jpg' })],
      sizes: { 'https://cdn.test/x-1080.mp4': 60 * MB, 'https://pbs.twimg.com/amplify_video_thumb/789/img/a.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.labels, 1, 'one labelled link');
      assert.equal(result.media, 1, 'the extractor poster is the only upload');
      assert.match(result.html, /<tg-slideshow><img src="tg:\/\/photo\?id=m0"\/><\/tg-slideshow>/, 'the clip\'s own picture sits above its label');
    },
  },
  {
    name: '(g) a walled Instagram extract ships the account feed\'s own photo',
    post: {
      platform: 'instagram',
      link: 'https://instagram.com/creator/p/Post1',
      canonicalUrl: 'https://instagram.com/p/Post1',
      title: 'A post the extractor cannot read',
      artist: 'creator',
      publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      // The feed the schedule reads carries the same post, with the picture the session could not fetch.
      media: [{ url: 'https://cdn.test/from-feed.jpg', type: 'photo' }],
      text: 'A post the extractor cannot read',
      feed: {
        url: 'http://rsshub.test/instagram/user/creator',
        itemUrl: 'https://instagram.com/creator/p/Post1',
        photo: 'https://cdn.test/from-feed.jpg',
        publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      },
      resolve: () => {
        throw new Coded(E.COOKIE_REQUIRED, 'error.fetch.empty');
      },
      sizes: { 'https://cdn.test/from-feed.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the feed photo is uploaded, not an error message');
      assert.equal(result.labels, 0, 'nothing to link');
      assert.match(result.html, /<blockquote expandable>A post the extractor cannot read<\/blockquote>/);
    },
  },
  {
    name: '(j) a short walled Instagram link uses the page canonical URL to find the feed photo',
    post: {
      platform: 'instagram',
      link: 'https://instagram.com/p/Post1',
      canonicalUrl: 'https://instagram.com/creator/p/Post1',
      title: 'A post the extractor cannot read',
      artist: 'creator',
      publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      media: [{ url: 'https://cdn.test/from-feed.jpg', type: 'photo' }],
      text: 'A post the extractor cannot read',
      feed: {
        url: 'http://rsshub.test/instagram/user/creator',
        itemUrl: 'https://instagram.com/creator/p/Post1',
        photo: 'https://cdn.test/from-feed.jpg',
        publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      },
      resolve: () => {
        throw new Coded(E.COOKIE_REQUIRED, 'error.fetch.empty');
      },
      sizes: { 'https://cdn.test/from-feed.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the short link still reaches the account feed photo');
      assert.equal(result.labels, 0, 'nothing to link');
      assert.match(result.html, /<blockquote expandable>A post the extractor cannot read<\/blockquote>/);
    },
  },
  {
    name: '(k) a blocked Instagram feed photo falls back to the accessible page image',
    post: {
      platform: 'instagram',
      link: 'https://instagram.com/p/Post1',
      canonicalUrl: 'https://instagram.com/creator/p/Post1',
      title: 'A post the extractor cannot read',
      artist: 'creator',
      publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      media: [{ url: 'https://cdn.test/from-feed.jpg', type: 'photo' }],
      text: 'A post the extractor cannot read',
      poster: 'https://cdn.test/page-cover.jpg',
      feed: {
        url: 'http://rsshub.test/instagram/user/creator',
        itemUrl: 'https://instagram.com/creator/p/Post1',
        photo: 'https://cdn.test/from-feed.jpg',
        publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      },
      resolve: () => {
        throw new Coded(E.COOKIE_REQUIRED, 'error.fetch.empty');
      },
      failDownloads: ['https://cdn.test/from-feed.jpg'],
      sizes: { 'https://cdn.test/page-cover.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the page image ships when the feed CDN refuses the photo');
      assert.equal(result.labels, 0, 'nothing to link');
    },
  },
  {
    name: '(l) a walled Instagram download keeps the feed caption paragraphs, not the page card',
    post: {
      platform: 'instagram',
      link: 'https://instagram.com/p/Post1',
      canonicalUrl: 'https://instagram.com/creator/p/Post1',
      title: 'First paragraph.',
      artist: 'creator',
      publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      summary: 'First paragraph.\n\nSecond paragraph.',
      text: '8,019 likes, 113 comments - evolving.ai on November 27, 2026: First paragraph. Second paragraph.',
      media: [{ url: 'https://cdn.test/from-feed.jpg', type: 'photo' }],
      feed: {
        url: 'http://rsshub.test/instagram/user/creator',
        itemUrl: 'https://instagram.com/creator/p/Post1',
        photo: 'https://cdn.test/from-feed.jpg',
        publishedAt: Date.UTC(2026, 10, 13, 15, 0),
        summary: 'First paragraph.\n\nSecond paragraph.',
      },
      resolve: () => {
        throw new Coded(E.COOKIE_REQUIRED, 'error.fetch.empty');
      },
      sizes: { 'https://cdn.test/from-feed.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the feed photo still ships');
      assert.match(result.html, /First paragraph\.<br\/><br\/>Second paragraph\./, 'the caption keeps its paragraph break');
      assert.doesNotMatch(result.html, /likes, 113 comments/, 'the social card prefix is not post content');
    },
  },
  {
    name: '(m) a walled Instagram download uses the page photo when the account feed is unavailable',
    post: {
      platform: 'instagram',
      link: 'https://instagram.com/p/Post1',
      canonicalUrl: 'https://instagram.com/creator/p/Post1',
      title: 'A post the extractor cannot read',
      artist: 'creator',
      publishedAt: Date.UTC(2026, 10, 13, 15, 0),
      summary: 'First paragraph.\n\nSecond paragraph.',
      pageDescription: '8,019 likes, 113 comments - creator on November 27, 2026: &quot;First paragraph.&#10;&#10;Second paragraph.&quot;.',
      poster: 'https://cdn.test/page-cover.jpg',
      resolve: () => {
        throw new Coded(E.COOKIE_REQUIRED, 'error.fetch.empty');
      },
      sizes: { 'https://cdn.test/page-cover.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the page photo ships when RSSHub cannot answer');
      assert.equal(result.labels, 0, 'nothing to link');
      assert.match(result.html, /First paragraph\.<br\/><br\/>Second paragraph\./, 'the page caption keeps its paragraph break');
      assert.doesNotMatch(result.html, /likes, 113 comments/, 'the social card prefix is not post content');
    },
  },
  {
    name: '(h) a Facebook post no extractor reads ships as its link, on both doors',
    post: {
      platform: 'facebook',
      link: 'https://facebook.com/TrollMafia/posts/pfbid02aYgKUGgf31rSVh7rAEb6gq9xopg3SUo6w2FTJVPowk',
      title: 'A post only the page states',
      artist: 'TrollMafia',
      publishedAt: Date.UTC(2026, 10, 13, 16, 0),
      text: 'A post only the page states',
      resolve: () => {
        throw new Coded(E.NO_MEDIA, 'error.link.unsupported');
      },
    },
    expect: (result) => {
      assert.equal(result.media, 0, 'no media is invented');
      assert.match(result.html, /<blockquote expandable>A post only the page states<\/blockquote>/, 'the words still arrive');
      assert.match(result.html, /<a href="https:\/\/facebook\.com\/TrollMafia\/posts\/pfbid[^"]+">(?:@)?TrollMafia<\/a>/, 'the header links the post');
    },
  },
  {
    name: '(i) a Facebook post the page states with one picture ships the feed\'s album',
    post: {
      platform: 'facebook',
      link: 'https://facebook.com/TrollMafia/posts/pfbid02aYgKUGgf31rSVh7rAEb6gq9xopg3SUo6w2FTJVPowk',
      title: 'Four pictures of the parade',
      artist: 'TrollMafia',
      publishedAt: Date.UTC(2026, 10, 13, 17, 0),
      // The generic extractor reads the page's single og:image; the feed carries the whole album.
      media: [
        { url: 'https://cdn.test/album-1.jpg', type: 'photo' },
        { url: 'https://cdn.test/album-2.jpg', type: 'photo' },
      ],
      feed: {
        url: 'http://rsshub.test/facebook/page/TrollMafia',
        itemUrl: 'https://facebook.com/TrollMafia/posts/pfbid02aYgKUGgf31rSVh7rAEb6gq9xopg3SUo6w2FTJVPowk',
        photo: 'https://cdn.test/album-1.jpg',
        photos: ['https://cdn.test/album-1.jpg', 'https://cdn.test/album-2.jpg'],
        publishedAt: Date.UTC(2026, 10, 13, 17, 0),
      },
      resolve: () => [{ kind: 'photo', url: 'https://cdn.test/page-cover.jpg', picker: false }],
      sizes: { 'https://cdn.test/page-cover.jpg': 2048, 'https://cdn.test/album-1.jpg': 4096, 'https://cdn.test/album-2.jpg': 4096 },
    },
    expect: (result) => {
      assert.equal(result.media, 2, 'the album, never the page\'s single picture');
      assert.equal(result.labels, 0, 'nothing to link');
    },
  },
  {
    name: '(n) a translated X caption replaces the Arabic feed text in both doors',
    post: {
      platform: 'x',
      link: 'https://x.com/llvx0i1/status/2126373166536900984',
      title: 'وش سالفة هالسنة مع افلام الرعب؟',
      summary: 'وش سالفة هالسنة مع افلام الرعب؟',
      text: 'وش سالفة هالسنة مع افلام الرعب؟',
      engineTitle: 'What’s with horror movies this year?',
      translated: true,
      artist: '@llvx0i1',
      publishedAt: Date.UTC(2026, 10, 13, 18, 0),
      resolve: () => [{ kind: 'photo', url: 'https://cdn.test/x-translated.jpg', picker: false }],
      sizes: { 'https://cdn.test/x-translated.jpg': 2048 },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the post media still ships');
      assert.match(result.html, /<blockquote expandable>What’s with horror movies this year\?<\/blockquote>/);
      assert.doesNotMatch(result.html, /وش سالفة هالسنة/, 'the source-language caption is not printed beside the translation');
    },
  },
  {
    name: '(p) an X video missing from the primary extractor is recovered from the mirror',
    post: {
      platform: 'x',
      link: 'https://x.com/0xCodila/status/2132553573217001862',
      title: 'Synthetic regression clip',
      artist: '@0xCodila',
      publishedAt: Date.UTC(2026, 11, 18, 19, 0),
      resolve: () => [],
      mirrorVideo: { url: 'https://video.twimg.com/ext_tw_video/42/pu/vid/640x360/test.mp4', thumbnail_url: 'https://pbs.twimg.com/ext_tw_video_thumb/42/test.jpg' },
    },
    expect: (result) => {
      assert.equal(result.media, 1, 'the mirror video is uploaded');
      assert.equal(result.labels, 0, 'no video link is needed');
      assert.match(result.html, /<video src="tg:\/\/video/);
    },
  },
  {
    name: '(o) a translated words-only X post is delivered in both doors',
    post: {
      platform: 'x',
      link: 'https://x.com/llvx0i1/status/2126373166536900985',
      title: 'وش سالفة هالسنة مع افلام الرعب؟',
      summary: 'وش سالفة هالسنة مع افلام الرعب؟',
      text: 'وش سالفة هالسنة مع افلام الرعب؟',
      engineTitle: 'What’s with horror movies this year?',
      translated: true,
      artist: '@llvx0i1',
      publishedAt: Date.UTC(2026, 10, 13, 19, 0),
      resolve: () => [],
    },
    expect: (result) => {
      assert.equal(result.media, 0, 'no media is invented for a words-only post');
      assert.match(result.html, /<blockquote expandable>What’s with horror movies this year\?<\/blockquote>/);
      assert.doesNotMatch(result.html, /وش سالفة هالسنة/, 'only the translation reaches the reader');
    },
  },
];

for (const entry of cases) {
  // The paste door never fetched a Facebook page, so it prints the handle where the schedule prints
  // the page's title; case (m) has no feed item to supply the schedule's date. Those cases pin their
  // own rendering instead of a byte comparison.
  const sameHeader = !/^\((h|i|m)\)/.test(entry.name);
  test(`parity ${entry.name}`, async () => {
    const fromSchedule = await scheduled(entry.post);
    const fromPaste = await download(entry.post);

    entry.expect(fromSchedule);
    entry.expect(fromPaste);
    if (sameHeader) assert.equal(fromPaste.html, fromSchedule.html, 'the two doors render the same message');
  });
}
