/**
 * Stages 1 and 3–6 for one pasted link: the Download Mode core shared by the DM flow and
 * inline mode. Each caller owns its own quota ledger, delivery and UI.
 */
import type { Config } from '../config.ts';
import type { TelegraphClient } from '../article/telegraph.ts';
import type { MediaEngine, MediaItem } from '../media/media-engine.ts';
import { log } from '../obs/log.ts';
import { Coded, E, isCoded } from '../platform/errors.ts';
import type { FeedItem } from '../platform/feed/native.ts';
import { fetchThreadsThread, threadText } from '../platform/feed/threads.ts';
import { fetchYouTubePost, youtubePostId, youtubePoster } from '../platform/feed/youtube-post.ts';
import type { Http } from '../platform/http.ts';
import { pageMeta } from '../platform/page-text.ts';
import { detectSource, isWebsitePage, profileFromAuthor, profileOfPost, slideIndex, type DetectOptions, type SourceRef } from '../platform/registry.ts';
import { xFullText } from '../platform/x-text.ts';
import { youtubeChannelOf } from '../platform/youtube-channel.ts';
import type { MediaFile, MessagePlan } from '../render/message-plan.ts';
import { plainText } from '../telegram/api.ts';
import { planArticleWithMeta } from './article-plan.ts';
import { MEDIA_FROM_FEED } from './classify-media.ts';
import { fetchSourceFeed } from './fetch-feed.ts';
import { ladderFor, prepareMedia, resolveWithRetry, withPosters } from './prepare-media.ts';
import { renderDownload } from './render-post.ts';
import { feedPhotos } from './run.ts';

export interface DownloadDeps {
  http: Http;
  media: MediaEngine;
  cfg: Config;
  telegraph?: TelegraphClient;
}

export interface DownloadInput {
  link: string;
  ref: SourceRef;
  tz: string;
  dir: string;
  /** Inline mode's query deadline: extraction and media transfers stop when it fires. */
  signal?: AbortSignal;
  /** Called with the post's words before any media bytes are pulled; false cancels the download. */
  accept?: (text: string) => boolean | Promise<boolean>;
}

export interface PreparedArticle {
  kind: 'article';
  plan: MessagePlan;
  /** The Telegraph Instant View page, or null for a thin link-only page. */
  ivUrl: string | null;
  title: string;
  lead: string;
}

export interface PreparedPost {
  kind: 'post';
  plan: MessagePlan;
  platform: string;
  text: string | null;
  source: string | null;
  publishedAt: number | null;
  /** Every file rendered into the plan, including link-only entries. */
  files: MediaFile[];
  engineAuthor: string | null;
  channel: PageChannel | null;
}

export type PreparedDownload = PreparedArticle | PreparedPost;

export interface PageChannel {
  url: string;
  handle: string | null;
}

/** One settings object for every stage-1 classification. */
export const detectOptions = (cfg: Config): DetectOptions => ({ rsshubBase: cfg.rsshubBase, telegramBeta: cfg.telegramBeta, xProfiles: cfg.xProfiles });

/** One pasted link, prepared for display: article page, page-adapter post, or cobalt post. */
export async function prepareDownload(deps: DownloadDeps, input: DownloadInput): Promise<PreparedDownload | null> {
  const { ref, link, tz } = input;

  // A blog or website arrives as an Instant View article, exactly like a scheduled one.
  if (isWebsitePage(ref)) {
    const article = await planArticleWithMeta({ http: deps.http, telegraph: deps.telegraph }, {
      url: ref.canonicalUrl,
      title: null,
      publishedAt: null,
      // The page names itself (`og:site_name`); the host is the fallback inside planArticle.
      sourceTitle: null,
      platform: ref.platform,
      tz,
    });
    if (!article) throw new Coded(E.FEED_DOWN, 'article extraction failed');
    if (input.signal?.aborted) return null;
    if (input.accept && !(await input.accept(articleFilterText(article.plan)))) return null;
    return { kind: 'article', ...article };
  }

  // Threads and YouTube render the post itself into the page; cobalt would only see a video.
  const page = await pageOrNull(ref.platform, deps, ref.canonicalUrl);
  if (page !== null) {
    if (input.signal?.aborted) return null;
    if (input.accept && !(await input.accept(page.text))) return null;
    return pagePost(deps, page, ref.canonicalUrl, input.dir, ref.platform, tz, input.signal);
  }

  return enginePost(deps, input, ref);
}

/** The title and lead the article renderer prints, without its source/header or IV-link chrome. */
export function articleFilterText(plan: MessagePlan): string {
  if (plan.kind !== 'text') return '';
  const blocks = plainText(plan.text).split('\n\n');
  return blocks.slice(1, -1).join('\n\n');
}

async function enginePost(deps: DownloadDeps, input: DownloadInput, ref: SourceRef): Promise<PreparedPost | null> {
  if (input.signal?.aborted) return null;
  const resolved = await resolveWithRetry(deps.media, ref.canonicalUrl, input.signal);
  if (input.signal?.aborted) return null;
  // X/Twitter, TikTok and Facebook extractors return media only; the page still names its words.
  // X's public text surfaces stop at 280, so the full post comes from the mirror when it answers.
  // One page fetch carries what the extractor did not: the account, the date, the words.
  const meta = await pageMeta(deps.http, ref.canonicalUrl);
  if (input.signal?.aborted) return null;
  // A video page is too heavy for the page budget; oEmbed names its channel in a fraction of it.
  const channel = await youtubeChannelOf(deps.http, ref.canonicalUrl);
  if (input.signal?.aborted) return null;
  const engineText = resolved?.title?.trim() || null;
  const engineAuthor = resolved?.artist?.trim() || null;
  // The page names the account as it prints it; then the extractor, then the account the link names.
  const owner = profileOfPost(ref.canonicalUrl) ?? (meta.url === null ? null : profileOfPost(meta.url));
  // The post's own item in the account's feed is read only when it can add something: a date the
  // page and the engine both lack, or the media a walled extractor could not hand over (ADR-030).
  const resolvedAt = resolved?.publishedAt ?? null;
  const resolvedItems = resolved?.items ?? [];
  const missingMedia = resolvedItems.length === 0;
  // A listed platform's extractor answers at most one `og:image` where the feed has the album,
  // so its feed is worth the request whenever it could add a picture (ADR-032).
  const thinMedia = MEDIA_FROM_FEED.has(ref.platform) && resolvedItems.length <= 1;
  const own = resolvedAt !== null && meta.publishedAt !== null && !missingMedia && !thinMedia
    ? null
    : await feedItemOf(deps, ref, engineAuthor ?? (owner === null ? null : nameOf(owner)));
  // RSSHub keeps the caption's paragraphs; the page card also embeds it, with the same breaks.
  const translatedText = ref.platform === 'x' && resolved?.translated === true ? engineText : null;
  const text = translatedText ?? (ref.platform === 'x' ? await xFullText(deps.http, ref.canonicalUrl) : null) ?? engineText ?? own?.item.summary ?? (ref.platform === 'instagram' ? meta.caption : null) ?? meta.text;
  // The feed's own photos are the media when the extractor is walled or thin, exactly as the
  // schedule decides it; a clip the extractor did find is never replaced (R14).
  const fromFeed = MEDIA_FROM_FEED.has(ref.platform) ? feedPhotos(own?.item.media ?? []) : [];
  const engineClip = resolvedItems.some((item) => item.kind === 'video' || item.kind === 'animation');
  const album = !engineClip && fromFeed.length > resolvedItems.length ? fromFeed : resolvedItems;
  // `?img_index=N` names one slide of an album (1-based): ship that picture, not the set.
  const named = slideIndex(input.link);
  const items = named !== null && album[named] !== undefined ? [album[named]] : album;
  // The page states the date first, the extractor second; the account's own feed last, because a
  // datacenter IP can lose the page and not every extractor carries a date (§5.4).
  const publishedAt = meta.publishedAt ?? resolvedAt ?? own?.item.publishedAt ?? null;
  // The account's own title is what the schedule prints above the same post; a bare handle is
  // the last resort, because the paste door never fetched that account. It only replaces the
  // extractor's name when the feed is what supplied the media.
  const account = missingMedia ? own?.account ?? null : null;
  const source = meta.name ?? account ?? engineAuthor ?? (owner !== null ? nameOf(owner) : text === null ? null : hostOf(ref.canonicalUrl));
  if (input.signal?.aborted) return null;
  if (input.accept && !(await input.accept(text ?? ''))) return null;
  const files = await prepareMedia(deps.media, items, input.dir, {
    maxMb: deps.cfg.limits.maxDownloadMb,
    signal: input.signal,
    ladderUrl: ladderFor(ref.platform, ref.canonicalUrl),
    // A post's picture keeps its own pixels; Telegram would shrink it as a photo.
    keepPhotoPixels: true,
    // The page was already read for its name and date: its poster is free (ADR-027).
    poster: async () => meta.image,
    // Instagram's post card is the post's own picture, even when RSSHub times out (ADR-031).
    posterIsPostMedia: ref.platform === 'instagram',
  });
  // ADR-023: one rich message carries the whole post; a video too big to upload keeps its link.
  const plan = renderDownload(files, { title: text, artist: source, publishedAt, platform: ref.platform, tz: input.tz }, ref.canonicalUrl);
  return { kind: 'post', plan, platform: ref.platform, text, source, publishedAt, files, engineAuthor, channel };
}

/** One rich message for a post the page itself carried: its words and its media (ADR-023). */
async function pagePost(
  deps: DownloadDeps,
  post: PagePost,
  link: string,
  dir: string,
  platform: string,
  tz: string,
  signal?: AbortSignal,
): Promise<PreparedPost> {
  // The account names the source; an unnamed one falls back to the host, so the text stays the body.
  const source = post.name ?? post.author ?? hostOf(link);
  // ADR-027/028: the poster the schedule reads for an oversized clip, so both doors pick the same one.
  const poster = async (): Promise<string | null> => (await pageMeta(deps.http, link)).image;
  let files: MediaFile[] = [];
  try {
    files = await prepareMedia(deps.media, post.items, dir, { maxMb: deps.cfg.limits.maxDownloadMb, signal, poster, keepPhotoPixels: true });
  } catch (err) {
    // Over the size cap the post still ships its words; the media is the part that is lost.
    log('warn', 'page_media_failed', { code: isCoded(err) ? err.code : 'unknown' });
  }
  // A page post's link-only clip is built outside stage 5, so its poster is added here too (ADR-027).
  const media = [...files, ...(post.links ?? [])];
  const all = [...media, ...(await withPosters(deps.media, media, dir, { signal, poster }))];
  const text = post.text === '' ? null : post.text;
  const plan = renderDownload(all, { title: text, artist: source, publishedAt: post.publishedAt, platform, tz }, link);
  return { kind: 'post', plan, platform, text, source, publishedAt: post.publishedAt, files: all, engineAuthor: post.author, channel: post.channel };
}

/** The item that is the same post, by the id its URL spells rather than the text a feed prints. */
function samePost(link: string, deps: DownloadDeps, externalId: string): boolean {
  try {
    return detectSource(link, detectOptions(deps.cfg)).externalId === externalId;
  } catch {
    return false;
  }
}

/**
 * The post's own item in the account's feed, with the account title the feed carries: RSSHub reads
 * the account a datacenter IP cannot, and the item carries the media, the date and that name. No
 * match means nothing, never a guess.
 */
async function feedItemOf(deps: DownloadDeps, ref: SourceRef, author: string | null): Promise<{ item: FeedItem; account: string | null } | null> {
  const profile = author === null ? null : profileFromAuthor(ref.platform, author);
  if (profile === null) return null;
  try {
    const feed = await fetchSourceFeed(deps.http, detectSource(profile, detectOptions(deps.cfg)), null, deps.cfg.rsshubBase);
    const item = feed.items.find((candidate) => samePost(candidate.link, deps, ref.externalId));
    return item === undefined ? null : { item, account: feed.title };
  } catch {
    return null;
  }
}

/** What a page-rendered post hands the renderer: who wrote it, its words, and what to download. */
interface PagePost {
  author: string | null;
  /** The name the account prints; a handle alone is not what a header shows. */
  name: string | null;
  publishedAt: number | null;
  /** The account to offer as a source; only a page that names its channel can. */
  channel: PageChannel | null;
  text: string;
  items: MediaItem[];
  /** Media the page only links (a community post's attached video): no bytes, just its direct URL. */
  links?: MediaFile[];
}

/**
 * Threads and YouTube render the post itself into the page. Threads keeps cobalt behind it; a
 * community post has no cobalt extractor, so a YouTube failure is surfaced instead of retried.
 */
async function pageOrNull(platform: string, deps: DownloadDeps, url: string): Promise<PagePost | null> {
  if (platform === 'threads') return threadsPage(deps, url);
  if (platform === 'youtube') return youtubePage(deps, url);
  // cobalt has no Snapchat extractor, so the page itself is the only door.
  if (platform === 'snapchat') return snapchatPage(deps, url);
  return null;
}

async function threadsPage(deps: DownloadDeps, url: string): Promise<PagePost | null> {
  try {
    const thread = await fetchThreadsThread(deps.http, url);
    return {
      author: thread.author,
      name: thread.name,
      publishedAt: thread.posts[0]?.publishedAt ?? null,
      channel: null,
      text: threadText(thread),
      items: thread.posts.flatMap((post) => post.media.map((media) => ({ kind: media.type, url: media.url, picker: false }))),
    };
  } catch (err) {
    return pageFallback(err, 'threads', url);
  }
}

async function youtubePage(deps: DownloadDeps, url: string): Promise<PagePost | null> {
  // Only a community post lives in its own page. A video, a Short or a live stream is cobalt's job,
  // and sending it here made every YouTube download fail as "not a supported source".
  if (youtubePostId(url) === null) return null;
  // cobalt has no extractor for a community post, so a failure here is the honest answer: a
  // fallback would only turn "this post is gone" into "couldn't extract media".
  const post = await fetchYouTubePost(deps.http, url);
  return {
    author: post.author,
    name: null,
    publishedAt: post.publishedAt,
    channel: post.channel,
    text: post.text,
    items: post.media.map((photo) => ({ kind: 'photo' as const, url: photo, picker: false })),
    // The clip is a YouTube page, not a file cobalt can fetch: it ships as its labelled link,
    // with the poster YouTube states for that id (ADR-027).
    links: post.videos.map((video) => {
      const poster = youtubePoster(video);
      return { path: '', kind: 'video' as const, size: 0, url: video, ...(poster === null ? {} : { poster }) };
    }),
  };
}

/** Snapchat's spotlight page carries the clip, the words and the date in its head. */
async function snapchatPage(deps: DownloadDeps, url: string): Promise<PagePost> {
  const meta = await pageMeta(deps.http, url);
  // A page that names neither words nor a clip is the same dead end cobalt reports.
  if (meta.text === null && meta.video === null) throw new Coded(E.NO_MEDIA, 'snapchat page carried no post');
  return {
    author: null,
    name: meta.name,
    publishedAt: meta.publishedAt,
    channel: null,
    text: meta.text ?? '',
    items: meta.video === null ? [] : [{ kind: 'video' as const, url: meta.video, picker: false }],
  };
}

/** Any page-side refusal or outage still has cobalt behind it, exactly as before the adapter. */
function pageFallback(err: unknown, adapter: string, url: string): null {
  if (isCoded(err) && err.code !== E.LINK_INVALID) {
    log('warn', `${adapter}_fallback`, { url, error: err.code });
    return null;
  }
  throw err;
}

/** A header label for a post nobody signed: the site itself is the least invented name. */
const hostOf = (url: string): string => new URL(url).hostname.replace(/^www\./, '');

/** `@account` for a profile URL, the site itself for an origin: what a caption can promise. */
function nameOf(profileUrl: string): string {
  const segment = new URL(profileUrl).pathname.split('/').filter(Boolean).pop();
  // A numeric Facebook page id reads better as its host than as a fake handle.
  return segment === undefined || /^\d+$/.test(segment) ? hostOf(profileUrl) : `@${decodeURIComponent(segment).replace(/^@/, '')}`;
}
