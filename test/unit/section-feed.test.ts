/**
 * A category URL is a source of its own: the page's own feed decides which feed that is, and only a
 * site-wide feed is filtered down to the category. The four shapes below are the ones real sites use.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Coded, E, isCoded } from '../../src/platform/errors.ts';
import { parseFeed } from '../../src/platform/feed/native.ts';
import { fetchSectionFeed } from '../../src/platform/feed/section.ts';
import type { Http } from '../../src/platform/http.ts';
import type { SourceRef } from '../../src/platform/registry.ts';
import { fetchPageSource } from '../../src/pipeline/fetch-feed.ts';

const PAGE = 'https://site.test/category/science';
const FEED = 'https://site.test/category/science/feed/';

const section: SourceRef = { platform: 'rss', canonicalUrl: PAGE, externalId: 'site.test', feedUrl: null, strategy: 'native_rss' };

type Route = { status: number; body: string; contentType?: string };

/** Unknown URLs fail like a 404; every request is recorded so "which feed answered" is provable. */
function stubHttp(routes: Record<string, Route>, seen: string[]): Http {
  return async (url) => {
    seen.push(url);
    const hit = routes[url];
    if (hit === undefined) throw new Coded(E.NO_FEED, `nothing at ${url}`);
    return { status: hit.status, url, contentType: hit.contentType ?? (url.endsWith('.xml') || /(^|\/)(feed|rss)\/?$/.test(url) ? 'application/rss+xml' : 'text/html'), body: hit.body };
  };
}

const rss = (items: string, title = 'Science'): string => `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title>${items}</channel></rss>`;
const item = (link: string, categories = ''): string => `<item><title>${link}</title><link>${link}</link><guid>${link}</guid>${categories}</item>`;
const html = (links: string): string => `<html><head>${links}</head><body></body></html>`;
const alternate = (href: string): string => `<link rel="alternate" type="application/rss+xml" href="${href}">`;
const itemList = (urls: string[]): string => `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': [{ '@type': 'ItemList', name: 'Topic', itemListElement: urls.map((url) => ({ '@type': 'ListItem', url })) }] })}</script>`;

test('section feed: the feed the page scopes to itself answers, and nothing else is tried', async () => {
  const seen: string[] = [];
  const feed = await fetchSectionFeed(
    stubHttp({ [PAGE]: { status: 200, body: html(alternate('/category/science/feed/')) }, [FEED]: { status: 200, body: rss(item('https://site.test/story/a')) } }, seen),
    section,
    '/category/science',
  );

  assert.deepEqual(seen, [PAGE, FEED], 'the scoped alternate is the section feed, so no guessing');
  assert.deepEqual(feed.items.map((entry) => entry.guid), ['https://site.test/story/a']);
  assert.equal(feed.feedUrl, FEED, 'the discovered feed is what a later check stores');
});

test('section feed: the conventional path under the section answers before site-wide guesses', async () => {
  const seen: string[] = [];
  const page = 'https://site.test/category/science';
  const sectionFeed = `${page}/feed/`;
  const feed = await fetchSectionFeed(
    stubHttp({ [PAGE]: { status: 200, body: html('') }, [sectionFeed]: { status: 200, body: rss(item('https://site.test/story/b')) } }, seen),
    section,
    '/category/science',
  );

  assert.equal(feed.items.length, 1);
  assert.equal(feed.feedUrl, sectionFeed);
  assert.deepEqual(seen, [PAGE, 'https://site.test/api/v1/collections/science.rss', sectionFeed], 'a scoped feed is proved before the site is considered');
});

test('section feed: a category feed wins over a fast site-wide feed that also matches', async () => {
  const page = 'https://site.test/news';
  const siteFeed = 'https://site.test/feed/';
  const categoryFeed = `${page}/feed/`;
  const seen: string[] = [];
  const http: Http = async (url) => {
    seen.push(url);
    if (url === page) return { status: 200, url, contentType: 'text/html', body: html('') };
    if (url === siteFeed) return { status: 200, url, contentType: 'application/rss+xml', body: rss(item('https://site.test/news/from-site')) };
    if (url === categoryFeed) return { status: 200, url, contentType: 'application/rss+xml', body: rss(item('https://site.test/news/from-category')) };
    throw new Coded(E.NO_FEED, `nothing at ${url}`);
  };

  const feed = await fetchSectionFeed(http, { ...section, canonicalUrl: page, externalId: 'site.test' }, '/news');
  assert.equal(feed.feedUrl, categoryFeed);
  assert.deepEqual(feed.items.map((entry) => entry.guid), ['https://site.test/news/from-category']);
  assert.ok(!seen.includes(siteFeed), 'the site-wide feed is not stored when the category has its own');
});

test('section feed: an alias the page links to itself carries the feed (bbc.com/technology → /news/technology)', async () => {
  const seen: string[] = [];
  const page = 'https://www.bbc.test/technology';
  const alias = 'https://www.bbc.test/news/technology';
  const aliasFeed = `${alias}/rss.xml`;
  const feed = await fetchSectionFeed(
    stubHttp(
      {
        [page]: { status: 200, body: html(`<a href="${alias}">Technology</a>`), contentType: 'text/html' },
        [aliasFeed]: { status: 200, body: rss(item('https://www.bbc.test/news/articles/1')) },
      },
      seen,
    ),
    { ...section, canonicalUrl: page, externalId: 'bbc.test' },
    '/technology',
  );

  assert.ok(seen.includes(aliasFeed), 'the alias feed was tried');
  assert.equal(feed.feedUrl, aliasFeed);
  assert.equal(feed.items.length, 1);
});

test('section feed: a collection RSS is the category feed, never the site-wide fallback', async () => {
  const page = 'https://maalaimalar.com/technology';
  const siteFeed = 'https://maalaimalar.com/feed/';
  const collectionFeed = 'https://maalaimalar.com/api/v1/collections/technology.rss';
  const seen: string[] = [];
  const body = rss(`${item('https://www.maalaimalar.com/technology/from-site', '<category>Technology</category>')}${item('https://www.maalaimalar.com/cinema/other')}`);
  const http: Http = async (url) => {
    seen.push(url);
    if (url === page) return { status: 200, url, contentType: 'text/html', body: html('') };
    if (url === siteFeed) return { status: 200, url, contentType: 'application/rss+xml', body };
    if (url === collectionFeed) return { status: 200, url, contentType: 'application/rss+xml', body: rss(item('https://www.maalaimalar.com/technology/own-post')) };
    throw new Coded(E.NO_FEED, `nothing at ${url}`);
  };

  const feed = await fetchSectionFeed(http, { ...section, canonicalUrl: page, externalId: 'www.maalaimalar.com' }, '/technology');
  assert.equal(feed.feedUrl, collectionFeed);
  assert.deepEqual(feed.items.map((entry) => entry.guid), ['https://www.maalaimalar.com/technology/own-post']);
  assert.ok(!seen.includes(siteFeed), 'the matching site-wide item cannot hide the collection feed');
});

test('section feed: a topic page’s JSON-LD ItemList supplies its posts when no RSS exists', async () => {
  const page = 'https://bbc.com/tamil/topics/c7zp5zgxggdt';
  const article = 'https://www.bbc.com/tamil/articles/c69q80xyyzwzo';
  const body = `<html><head>${itemList([article])}</head><body><a href="${article}">A Tamil technology story</a></body></html>`;
  const feed = await fetchSectionFeed(stubHttp({ [page]: { status: 200, body } }, []), { ...section, canonicalUrl: page, externalId: 'www.bbc.com' }, '/tamil/topics/c7zp5zgxggdt');

  assert.equal(feed.feedUrl, page);
  assert.deepEqual(feed.items.map((entry) => entry.guid), [article]);
  assert.equal(feed.items[0]?.title, 'A Tamil technology story');
});

test('section feed: a stored page-backed category feed is read again as JSON-LD', async () => {
  const page = 'https://www.bbc.com/tamil/topics/c7zp5zgxggdt';
  const article = 'https://www.bbc.com/tamil/articles/c69q80xyyzwzo';
  const body = `<html><head>${itemList([article])}</head><body><a href="${article}">A Tamil technology story</a></body></html>`;
  const stored = { ...section, canonicalUrl: 'https://bbc.com/tamil/topics/c7zp5zgxggdt', externalId: 'www.bbc.com', feedUrl: page };
  const feed = await fetchSectionFeed(stubHttp({ [page]: { status: 200, body } }, []), stored, '/tamil/topics/c7zp5zgxggdt');

  assert.equal(feed.feedUrl, page);
  assert.deepEqual(feed.items.map((entry) => entry.guid), [article]);
});

test('section feed: a stored category URL that serves XML remains a feed', async () => {
  const page = 'https://site.test/category/science';
  const stored = { ...section, feedUrl: page };
  const feed = await fetchSectionFeed(stubHttp({ [page]: { status: 200, contentType: 'application/rss+xml', body: rss(item('https://site.test/story/xml')) } }, []), stored, '/category/science');

  assert.equal(feed.feedUrl, page);
  assert.deepEqual(feed.items.map((entry) => entry.guid), ['https://site.test/story/xml']);
});

test('section feed: malformed unclosed anchors do not hide a JSON-LD listing', async () => {
  const page = 'https://bbc.com/tamil/topics/c7zp5zgxggdt';
  const article = 'https://www.bbc.com/tamil/articles/c69q80xyyzwzo';
  const body = `<html><head>${itemList([article])}</head><body>${'<a href="/broken">'.repeat(500)}</body></html>`;
  const started = Date.now();
  const feed = await fetchSectionFeed(stubHttp({ [page]: { status: 200, body } }, []), { ...section, canonicalUrl: page, externalId: 'www.bbc.com' }, '/tamil/topics/c7zp5zgxggdt');

  assert.deepEqual(feed.items.map((entry) => entry.guid), [article]);
  assert.ok(Date.now() - started < 1000, 'malformed HTML parsing stays bounded');
});

test('section feed: an article page’s related ItemList never proves it is a category', async () => {
  const article = 'https://site.test/news/a-quiet-return';
  const related = 'https://site.test/news/related-story';
  const body = `<html><head>${itemList([related])}</head><body><a href="${related}">Related</a></body></html>`;
  await assert.rejects(
    () => fetchSectionFeed(stubHttp({ [article]: { status: 200, body } }, []), { ...section, canonicalUrl: article, externalId: 'site.test' }, '/news/a-quiet-return'),
    (err: unknown) => isCoded(err) && err.code === E.NO_FEED,
  );
});

test('section feed: a feed directory the page links names the section feed by its id', async () => {
  const seen: string[] = [];
  const page = 'https://www.mirror.test/top-stories/155';
  const feedUrl = 'https://www.mirror.test/rss/top_story/155';
  const feed = await fetchSectionFeed(
    stubHttp(
      {
        [page]: { status: 200, body: html('<a href="/rss">RSS feeds</a>'), contentType: 'text/html' },
        'https://www.mirror.test/rss': { status: 200, body: html('<a href="/rss/top_story/155">Top Story</a><a href="/rss/sports/419">Sports</a>'), contentType: 'text/html' },
        [feedUrl]: { status: 200, body: rss(item('https://www.mirror.test/breaking-news/a/108-1'), 'Top Story') },
      },
      seen,
    ),
    { ...section, canonicalUrl: page, externalId: 'mirror.test' },
    '/top-stories/155',
  );

  assert.equal(feed.feedUrl, feedUrl);
  assert.equal(feed.items.length, 1);
});

test('section feed: a site-wide feed keeps only the items that carry the category', async () => {
  const seen: string[] = [];
  const siteFeed = 'https://site.test/feed/rss';
  const body = rss(
    `${item('https://site.test/story/from-science', '<category>Science</category>')}${item('https://site.test/story/from-gear', '<category>Gear</category>')}`,
    'Site',
  );
  const feed = await fetchSectionFeed(stubHttp({ [PAGE]: { status: 200, body: html(alternate(siteFeed)) }, [siteFeed]: { status: 200, body } }, seen), section, '/category/science');

  assert.deepEqual(feed.items.map((entry) => entry.guid), ['https://site.test/story/from-science'], 'unrelated content never reaches the subscription');
  assert.equal(feed.feedUrl, siteFeed, 'the feed is stored; the filter runs again on the next check');
});

test('section feed: an article in its own site feed never proves itself a category', async () => {
  // The pasted page is an item of the site feed; counting it would freeze a one-item subscription.
  const article = 'https://blog.test/posts/a-quiet-return';
  const siteFeed = 'https://blog.test/rss';
  const http = stubHttp(
    {
      [article]: { status: 200, body: html(alternate(siteFeed)) },
      [siteFeed]: { status: 200, body: rss(item('https://blog.test/posts/a-quiet-return?utm_source=rss')) },
    },
    [],
  );

  await assert.rejects(
    () => fetchSectionFeed(http, { ...section, canonicalUrl: article, externalId: 'blog.test' }, '/posts/a-quiet-return'),
    (err: unknown) => isCoded(err) && err.code === E.NO_FEED,
    'the page cannot be its own category',
  );
});

test('section feed: a multi-word section is named by a tag of the same words', async () => {
  const page = 'https://site.test/category/gear-deals';
  const siteFeed = 'https://site.test/feed/rss';
  const body = rss(
    `${item('https://site.test/story/1', '<category>Gear Deals</category>')}${item('https://site.test/story/2', '<category>Gear</category>')}`,
  );
  const feed = await fetchSectionFeed(
    stubHttp({ [page]: { status: 200, body: html(alternate(siteFeed)) }, [siteFeed]: { status: 200, body } }, []),
    { ...section, canonicalUrl: page, externalId: 'site.test' },
    '/category/gear-deals',
  );

  assert.deepEqual(feed.items.map((entry) => entry.guid), ['https://site.test/story/1'], 'the tag names the section; a shorter tag does not');
});

test('section feed: a scoped feed is never emptied by the tag filter', async () => {
  const stored = { ...section, feedUrl: FEED };
  const body = rss(item('https://site.test/story/untagged'));
  const feed = await fetchSectionFeed(stubHttp({ [FEED]: { status: 200, body } }, []), stored, '/category/science');

  assert.equal(feed.items.length, 1, 'the section feed is the section, whatever its items are tagged');
});

test('section feed: a post’s own comment feed is not a category', async () => {
  // WordPress answers `/<post-slug>/feed/` with the comments feed; its items point at the post itself.
  const page = 'https://blog.test/news/how-to-do-a-thing';
  const comments = `${page}/feed/`;
  const body = rss(
    '<item><title>By: someone</title><link>https://www.blog.test/news/how-to-do-a-thing/#comment-1</link><guid>x</guid></item>',
    'Comments on: How to do a thing',
  );

  await assert.rejects(
    () => fetchSectionFeed(stubHttp({ [page]: { status: 200, body: html('') }, [comments]: { status: 200, body } }, []), { ...section, canonicalUrl: page, externalId: 'blog.test' }, '/news/how-to-do-a-thing'),
    (err: unknown) => isCoded(err) && err.code === E.NO_FEED,
    'items that point back at the page are not a section',
  );
});

test('section feed: a timeout while guessing is an outage, not "no feed here"', async () => {
  // A category feed that exists but times out must not widen the source to the whole site.
  const http: Http = async (url) => {
    if (url === PAGE) return { status: 200, url, contentType: 'text/html', body: html('') };
    throw new Coded(E.FEED_DOWN, `timeout ${url}`);
  };

  await assert.rejects(
    () => fetchSectionFeed(http, section, '/category/science'),
    (err: unknown) => isCoded(err) && err.code === E.FEED_DOWN,
    'the outage reaches the caller instead of NO_FEED',
  );
});

test('section feed: a page with no feed for the section is an honest E_NO_FEED', async () => {
  await assert.rejects(
    () => fetchSectionFeed(stubHttp({ [PAGE]: { status: 200, body: html('') } }, []), section, '/category/science'),
    (err: unknown) => isCoded(err) && err.code === E.NO_FEED,
  );
});

test('section feed: a site-wide feed is not proved by the directory every post shares', async () => {
  // Every post lives under /posts/, so a parent segment must never count as the section itself.
  const article = 'https://blog.test/posts/a-quiet-return';
  const siteFeed = 'https://blog.test/rss';
  const body = rss(`${item('https://blog.test/posts/other-1')}${item('https://blog.test/posts/other-2')}`);
  const http = stubHttp(
    { [article]: { status: 200, body: html(alternate(siteFeed)) }, 'https://blog.test': { status: 200, body: html(alternate(siteFeed)) }, [siteFeed]: { status: 200, body } },
    [],
  );

  const resolved = await fetchPageSource(http, { ...section, canonicalUrl: article, externalId: 'blog.test' });
  assert.equal(resolved.ref.canonicalUrl, 'https://blog.test', 'the article is not a category, so the site is the source');
});

test('section feed: a category URL with no feed is refused, never widened to the whole site', async () => {
  await assert.rejects(
    () => fetchPageSource(stubHttp({ [PAGE]: { status: 200, body: html('') } }, []), section),
    (err: unknown) => isCoded(err) && err.code === E.NO_FEED,
  );
});

test('section feed: a pasted article is answered without fetching the site behind it', async () => {
  // The chooser discards the site feed, so a 12 s site page must not be fetched to say "not a category".
  const seen: string[] = [];
  const article = 'https://blog.test/posts/a-quiet-return';
  const http = stubHttp(
    { [article]: { status: 200, body: html(alternate('https://blog.test/rss')) }, 'https://blog.test/rss': { status: 200, body: rss(item('https://blog.test/posts/other')) } },
    seen,
  );

  await assert.rejects(
    () => fetchPageSource(http, { ...section, canonicalUrl: article, externalId: 'blog.test' }, false),
    (err: unknown) => isCoded(err) && err.code === E.NO_FEED,
  );
  assert.ok(!seen.includes('https://blog.test'), 'the site page is not fetched for a chooser');
});

test('section feed: a pasted article falls back to the site it belongs to', async () => {
  const article = 'https://blog.test/a-quiet-return';
  const page = stubHttp(
    { [article]: { status: 200, body: html(alternate('https://blog.test/rss')) }, 'https://blog.test': { status: 200, body: html(alternate('https://blog.test/rss')) }, 'https://blog.test/rss': { status: 200, body: rss(item('https://blog.test/x')) } },
    [],
  );
  const resolved = await fetchPageSource(page, { ...section, canonicalUrl: article, externalId: 'blog.test' });

  assert.equal(resolved.ref.canonicalUrl, 'https://blog.test', 'the article is not a category, so the site is the source');
  assert.equal(resolved.feed.items.length, 1);
});

test('section feed: a category page stays the source, with the feed that proved it', async () => {
  const http = stubHttp({ [PAGE]: { status: 200, body: html(alternate('/category/science/feed/')) }, [FEED]: { status: 200, body: rss(item('https://site.test/story/a')) } }, []);
  const resolved = await fetchPageSource(http, section);

  assert.equal(resolved.ref.canonicalUrl, PAGE);
  assert.equal(resolved.feed.feedUrl, FEED);
});

test('section feed: RSS <category> and Atom term both reach the item', () => {
  const feed = parseFeed(
    `<?xml version="1.0"?><rss version="2.0"><channel><title>Site</title>
      <item><title>One</title><link>https://site.test/a</link><guid>a</guid><category>Science</category><category><![CDATA[Space]]></category></item>
      <item><title>Two</title><link>https://site.test/b</link><guid>b</guid></item>
    </channel></rss>`,
    'https://site.test',
  );
  assert.deepEqual(feed.items[0]?.categories, ['Science', 'Space']);
  assert.equal(feed.items[1]?.categories, undefined, 'an untagged item carries no empty array');

  const atom = parseFeed(
    `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Site</title>
      <entry><id>a</id><title>One</title><link href="https://site.test/a"/><category term="Science"/></entry>
    </feed>`,
    'https://site.test',
  );
  assert.deepEqual(atom.items[0]?.categories, ['Science']);
});
