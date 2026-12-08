import { JSDOM } from 'jsdom';
import { Coded, E, isCoded } from '../errors.ts';
import { HTML_LIMIT, type Http } from '../http.ts';
import { decodeEntities, dateOf, discoverAlternates, fetchAndParse, handleFeedStatus, parseFeed, type FeedItem, type ParsedFeed } from './native.ts';
import { isListingUrl, type SourceRef } from '../registry.ts';

/** Feed paths the common CMS families answer on; `/feed/` and `/rss` cover most of them. */
const SUFFIXES = ['/feed/', '/rss', '/rss.xml', '/feed.xml', '/index.xml', '/atom.xml'];

/** One resolve tries this many feeds, and never spends longer than this: a site without a feed for
 *  the section must fail at add time, not hang the flow. A big category feed (275 items, 3 MB) answered
 *  in 28 s in the wild, so the ceiling is the RSSHub one, not the 20 s transport default. */
const MAX_FEEDS = 12;
const MAX_MS = 60_000;

/** A section word shorter than this matches too much in a URL to be evidence; a section id always counts. */
const MIN_KEY = 4;

/** A page-backed JSON-LD listing is bounded like a sitemap, not an unbounded HTML scrape. */
const LISTING_ITEMS = 50;

/**
 * Stage 2 for a section source (ARCHITECTURE §5.3): the feed of one category of a site.
 * A category page rarely names its own feed, so the section proves itself in order through the feed
 * the page scopes to itself, collection or conventional paths, an alias the page links
 * (`/news/technology`), a feed directory, its JSON-LD listing, and only then a filtered site feed.
 */
export async function fetchSectionFeed(http: Http, ref: SourceRef, section: string): Promise<ParsedFeed> {
  // A stored feed already answered for this source; only an unscoped one needs the filter again.
  if (ref.feedUrl !== null) {
    if (samePage(ref.feedUrl, ref.canonicalUrl) && isListingUrl(section)) {
      const page = await http(ref.feedUrl, { maxBytes: HTML_LIMIT, timeoutMs: MAX_MS });
      handleFeedStatus(page.status);
      if (/xml/.test(page.contentType) || page.body.trimStart().startsWith('<?xml')) {
        const kept = usable({ ...parseFeed(page.body, page.url), feedUrl: page.url }, section, ref.canonicalUrl);
        if (kept === null) throw new Coded(E.NO_FEED, `nothing in ${section}`);
        return kept;
      }
      const listing = jsonLdFeed(page.body, page.url);
      const kept = listing === null ? null : usable(listing, section, ref.canonicalUrl);
      if (kept === null) throw new Coded(E.NO_FEED, `nothing in ${section}`);
      return kept;
    }
    const kept = usable(await fetchAndParse(http, ref.feedUrl, MAX_MS), section, ref.canonicalUrl);
    if (kept === null) throw new Coded(E.NO_FEED, `nothing in ${section}`);
    return kept;
  }

  const page = await http(ref.canonicalUrl, { maxBytes: HTML_LIMIT });
  handleFeedStatus(page.status);
  if (/xml/.test(page.contentType) || page.body.trimStart().startsWith('<?xml')) {
    const kept = usable({ ...parseFeed(page.body, page.url), feedUrl: page.url }, section, page.url);
    if (kept === null) throw new Coded(E.NO_FEED, `nothing in ${section}`);
    return kept;
  }

  const alternates = discoverAlternates(page.body, page.url);
  const origin = originOf(page.url);
  const key = sectionKeys(section).at(-1);
  const scoped = [
    ...alternates.filter((url) => isScoped(url, section)),
    ...(key === undefined ? [] : [new URL(`/api/v1/collections/${encodeURIComponent(key)}.rss`, origin).toString()]),
    ...SUFFIXES.map((suffix) => new URL(section + suffix, origin).toString()),
    ...aliasBases(page.body, page.url, section).flatMap((base) => [`${base}/rss.xml`, `${base}/feed/`]),
  ];

  const startedAt = Date.now();
  const remaining = (): number => MAX_MS - (Date.now() - startedAt);
  const tried = new Set<string>();
  /** The first real outage, kept so a timeout is never mistaken for "this page is not a section". */
  let failure: Coded | null = null;
  const attempt = async (url: string): Promise<ParsedFeed | null> => {
    const left = remaining();
    if (tried.has(url) || tried.size >= MAX_FEEDS || left <= 0) return null;
    tried.add(url);
    try {
      return usable(await fetchAndParse(http, url, left), section, ref.canonicalUrl);
    } catch (err) {
      // A guessed URL that 404s or answers a soft-404 page is expected; a timeout is not.
      if (isCoded(err) && err.code !== E.NO_FEED && failure === null) failure = err;
      return null;
    }
  };

  for (const url of scoped) {
    const feed = await attempt(url);
    if (feed !== null) return feed;
  }

  // A page that lists the site's feeds names the section's own feed, usually by its id.
  for (const url of await directoryFeeds(http, page.body, page.url, section, remaining, alternates)) {
    const feed = await attempt(url);
    if (feed !== null) return feed;
  }

  // Some category pages publish their posts only as schema.org JSON-LD. The URL must already call
  // itself a listing, so an article's related-items list can never become its source.
  if (isListingUrl(section)) {
    const listing = jsonLdFeed(page.body, page.url);
    const kept = listing === null ? null : usable(listing, section, ref.canonicalUrl);
    if (kept !== null) return kept;
  }

  // The site-wide feed is the last resort, because it needs the item filter on every later check.
  for (const url of [...alternates, ...['/feed/', '/rss'].map((suffix) => new URL(suffix, origin).toString())]) {
    const feed = await attempt(url);
    if (feed !== null) return feed;
  }

  // An outage seen while guessing is not "not a category": widening to the site would store the wrong source.
  if (failure !== null) throw failure;
  throw new Coded(E.NO_FEED, `no feed for ${section}`);
}

/**
 * A feed scoped to the section is already the section's own. A site-wide feed keeps only the items
 * that carry the section in their link or their `<category>` tags; none is `null`, never an empty feed.
 * The pasted page never counts, scoped or not: WordPress serves a post's own comment feed at
 * `/<post-slug>/feed/`, whose items point straight back at the post.
 */
function usable(feed: ParsedFeed, section: string, pageUrl: string): ParsedFeed | null {
  const items = feed.items.filter((item) => !samePage(item.link, pageUrl));
  if (items.length === 0) return null;
  if (feed.feedUrl !== null && feed.feedUrl !== undefined && isScoped(feed.feedUrl, section)) return { ...feed, items };
  const matching = items.filter((item) => inSection(item, section));
  return matching.length === 0 ? null : { ...feed, items: matching };
}

/** Two links to the same page, whatever the feed added: `www.`, a tracking query, a trailing slash. */
function samePage(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    return bareHost(a) === bareHost(b) && stripSlash(a.pathname) === stripSlash(b.pathname);
  } catch {
    return left === right;
  }
}

/** Canonical URLs drop `www.`, feed items rarely do. */
const bareHost = (url: URL): string => url.host.replace(/^www\./, '');

/** A feed URL carries the section's own segment: `/category/science/feed/`, `/news/technology/rss.xml`. */
function isScoped(url: string, section: string): boolean {
  const key = sectionKeys(section).at(-1);
  if (key === undefined) return false;
  try {
    return new URL(url).pathname.toLowerCase().split('/').includes(key);
  } catch {
    return false;
  }
}

/**
 * An item belongs to the section when its own URL carries the section's own segment, or when a tag
 * names it. Only the last segment counts: a parent directory (`/posts/`, `/news/`) is on every item.
 */
function inSection(item: FeedItem, section: string): boolean {
  const key = sectionKeys(section).at(-1);
  if (key === undefined) return false;
  let segments: string[] = [];
  try {
    segments = new URL(item.link).pathname.toLowerCase().split('/');
  } catch {
    // An item without a usable link can still name its section in a tag.
  }
  if (segments.includes(key)) return true;
  return (item.categories ?? []).some((tag) => {
    const value = slug(tag);
    if (value === key) return true;
    // A multi-word section (`gear-deals`) is named by a tag of the same words, in any order.
    const words = value.split('-');
    return key.includes('-') && key.split('-').every((word) => words.includes(word));
  });
}

/**
 * A section's feed often lives under a path the page links to itself: `bbc.com/technology` links
 * `bbc.co.uk/news/technology`, whose `rss.xml` is the technology feed. Any host is allowed — the
 * page's own `rel=alternate` is trusted the same way, and the request guard still refuses private
 * addresses.
 */
function aliasBases(html: string, pageUrl: string, section: string): string[] {
  const key = sectionKeys(section).at(-1);
  if (key === undefined) return [];
  const page = stripSlash(pageUrl);
  const bases: string[] = [];
  for (const match of html.matchAll(/href\s*=\s*["']([^"']{2,300})["']/gi)) {
    let url: URL;
    try {
      url = new URL(decodeEntities(match[1] ?? ''), pageUrl);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    const path = stripSlash(url.pathname);
    if (!path.toLowerCase().endsWith(`/${key}`)) continue;
    const base = `${url.origin}${path}`;
    if (base === page || bases.includes(base)) continue;
    bases.push(base);
    // One alias is enough evidence; more would only cost requests on a page full of section links.
    if (bases.length === 1) break;
  }
  return bases;
}

/** A page that lists the site's feeds (Daily Mirror's `/rss`) points at every section feed by id. */
async function directoryFeeds(http: Http, html: string, pageUrl: string, section: string, remaining: () => number, alternates: string[]): Promise<string[]> {
  const keys = sectionKeys(section).filter((key) => /^\d+$/.test(key) || key.length >= MIN_KEY);
  if (keys.length === 0) return [];

  const found: string[] = [];
  for (const directory of links(html, /rss|feeds?|syndicat/i, pageUrl, 2)) {
    // The page's own `rel=alternate` is a feed, not a directory; `attempt()` fetches it once.
    if (alternates.includes(directory)) continue;
    const left = remaining();
    if (left <= 0) break;
    let index;
    try {
      index = await http(directory, { maxBytes: HTML_LIMIT, timeoutMs: left });
    } catch {
      continue;
    }
    if (index.status !== 200 || /xml/.test(index.contentType)) continue;
    for (const href of links(index.body, /\.(xml|rss|atom)(\?|$)|\/(rss|feed|feeds)\//i, index.url, 8)) {
      const lower = href.toLowerCase();
      if (!keys.some((key) => lower.includes(key)) || found.includes(href)) continue;
      found.push(href);
      if (found.length === 3) return found;
    }
  }
  return found;
}

/** Absolute links on a page that match a feed-ish shape, de-duplicated and capped. */
function links(html: string, shape: RegExp, baseUrl: string, limit: number): string[] {
  const found: string[] = [];
  for (const match of html.matchAll(/href\s*=\s*["']([^"'#]{2,300})["']/gi)) {
    const href = decodeEntities(match[1] ?? '');
    if (!shape.test(href) || /feedback|editorialguideline/i.test(href)) continue;
    try {
      const url = new URL(href, baseUrl).toString();
      if (!found.includes(url)) found.push(url);
    } catch {
      // A broken href is not a candidate.
    }
    if (found.length === limit) break;
  }
  return found;
}

type JsonObject = Record<string, unknown>;

/** A category page's machine-readable post list, used only when no scoped RSS feed answered. */
function jsonLdFeed(html: string, pageUrl: string): ParsedFeed | null {
  const dom = new JSDOM(html, { url: pageUrl });
  try {
    const titles = anchorTitles(dom.window.document, pageUrl);
    for (const script of dom.window.document.querySelectorAll('script[type="application/ld+json"]')) {
      let data: unknown;
      try {
        data = JSON.parse(script.textContent ?? '');
      } catch {
        continue;
      }
      const list = findItemList(data);
      if (list === null) continue;
      const elements = Array.isArray(list.itemListElement) ? list.itemListElement : [];
      const items: FeedItem[] = [];
      const seen = new Set<string>();
      for (const element of elements) {
        if (items.length >= LISTING_ITEMS) break;
        if (!isObject(element)) continue;
        const item = isObject(element.item) ? element.item : element;
        const rawLink = item.url ?? element.url;
        if (typeof rawLink !== 'string') continue;
        let link: string;
        try {
          const url = new URL(decodeEntities(rawLink), pageUrl);
          if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
          link = url.toString();
        } catch {
          continue;
        }
        if (seen.has(link)) continue;
        seen.add(link);
        const publishedAt = dateOf(stringValue(item.datePublished ?? item.dateModified));
        items.push({
          guid: link,
          link,
          title: stringValue(item.name ?? item.headline ?? element.name) || titles.get(link) || '',
          publishedAt: Number.isNaN(publishedAt) ? null : publishedAt,
          summary: null,
          media: [],
        });
      }
      if (items.length > 0) return { title: stringValue(list.name) || null, avatarUrl: null, items, feedUrl: pageUrl };
    }
    return null;
  } finally {
    dom.window.close();
  }
}

function findItemList(value: unknown): JsonObject | null {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (const entry of current) pending.push(entry);
      continue;
    }
    if (!isObject(current)) continue;
    const types = Array.isArray(current['@type']) ? current['@type'] : [current['@type']];
    if (types.some((type) => typeof type === 'string' && /(^|\W)ItemList($|\W)/i.test(type))) return current;
    pending.push(current['@graph'], current.mainEntity);
  }
  return null;
}

/** JSON-LD often lists only URLs; the category page's link text supplies their titles. */
function anchorTitles(document: Document, pageUrl: string): Map<string, string> {
  const titles = new Map<string, string>();
  for (const anchor of document.querySelectorAll('a[href]')) {
    try {
      const url = new URL(anchor.getAttribute('href') ?? '', pageUrl).toString();
      const title = (anchor.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (title !== '' && !titles.has(url)) titles.set(url, title);
    } catch {
      // A broken anchor cannot title a JSON-LD item.
    }
  }
  return titles;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const stringValue = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

function sectionKeys(section: string): string[] {
  return section
    .split('/')
    .filter((part) => part !== '')
    .map((part) => part.toLowerCase());
}

/** `Gear / Deals` → `gear-deals`, so a tag and a URL segment compare on the same words. */
function slug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const stripSlash = (value: string): string => value.replace(/\/+$/, '');

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}
