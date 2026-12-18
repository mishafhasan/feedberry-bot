/**
 * Telegram Inline Mode: `@FeedBerryBot <post link>` in any chat returns sendable results.
 * Telegram fetches inline media itself, so the pipeline's local files are uploaded once to a
 * scratch chat to obtain a Bot API file_id and returned as cached results; the scratch message
 * is deleted immediately. Inline queries expire after ~10s, so work runs under a deadline and
 * falls back to a link/article result instead of leaving the client hanging.
 */
import type { Context } from 'grammy';
import type { InlineQueryResult, InlineQueryResultArticle } from 'grammy/types';
import { ensurePrivateChat } from '../db/repos/chats.ts';
import { countDownloadsSince } from '../db/repos/deliveries.ts';
import { ensureUser } from '../db/repos/users.ts';
import { log } from '../obs/log.ts';
import { Coded, E, isCoded, type ErrorCode } from '../platform/errors.ts';
import { detectSource, isWebsitePage, linksIn, type SourceRef } from '../platform/registry.ts';
import { cleanupWorkDir, workDirFor } from '../pipeline/cleanup.ts';
import { detectOptions, prepareDownload, type PreparedArticle, type PreparedDownload, type PreparedPost } from '../pipeline/download-post.ts';
import { effectiveKeywords, passesFilter } from '../pipeline/keyword-filter.ts';
import { recordDelivery } from '../pipeline/record-delivery.ts';
import { playerLines } from '../pipeline/render-post.ts';
import { breakNumberedList, cutCaption, platformLabel, postHeader } from '../render/caption.ts';
import { esc, type MediaFile, type MediaKind } from '../render/message-plan.ts';
import { unsendable, withVideoLinks } from '../render/video.ts';
import type { UploadedScratch } from '../telegram/api.ts';
import type { BotDeps } from './callbacks.ts';
import { langFor, t, type Lang, type TextKey } from './i18n/index.ts';
import { allowInline } from './quotas.ts';
import { errorText } from './texts.ts';

/** Telegram rejects answerInlineQuery after ~10s (QUERY_ID_INVALID); answer before that. */
export const INLINE_BUDGET_MS = 8_000;
/** Telegram accepts at most 50 results; an album carries at most 10 items per send. */
export const MAX_INLINE_MEDIA = 10;
const PHOTO_UPLOAD_BYTES = 10 * 1024 * 1024;
const START_PARAM = 'inline';

type InlineOutcome =
  | { status: 'ok'; results: InlineQueryResult[] }
  | { status: 'filtered' }
  | { status: 'timeout' };

/** The local files worth uploading for inline results, capped and with oversized photos as files. */
export function inlineUploads(files: MediaFile[]): Array<{ path: string; kind: MediaKind }> {
  return files
    .filter((file) => file.path !== '' && !unsendable(file))
    // shortcut: carousels past 10 media return the first 10, upgrade if a source needs more.
    .slice(0, MAX_INLINE_MEDIA)
    .map((file) => ({
      path: file.path,
      // Telegram's multipart photo cap is 10 MB; bigger pictures travel as files.
      kind: file.kind === 'photo' && file.size > PHOTO_UPLOAD_BYTES ? 'document' : file.kind,
    }));
}

/** Cuts HTML on a word boundary with open tags closed, so captions/messages stay valid. */
export function cutInlineHtml(html: string, limit: number): string {
  if (html.length <= limit) return html;
  const cut = cutCaption(html, limit - 1);
  return cut.length < limit ? `${cut}…` : cut;
}

/** The post's HTML: source/time header, its escaped words (player lines stripped), labelled video links. */
export function postMessageHtml(input: {
  link: string;
  platform: string;
  tz: string;
  text: string | null;
  source: string | null;
  publishedAt: number | null;
  files: MediaFile[];
}): string {
  const header = postHeader({ sourceTitle: input.source ?? input.text, url: input.link, publishedAt: input.publishedAt, platform: input.platform, tz: input.tz });
  const { parts } = playerLines(input.source !== null && input.text !== null ? [breakNumberedList(input.text)] : []);
  const body = parts.map((part) => esc(part)).join('\n\n');
  return withVideoLinks([header, body].filter((part) => part !== '').join('\n\n'), input.files);
}

/** One InlineQueryResultArticle with an HTML message and a pinned link preview. */
export function articleResult(input: { id: string; title: string; description: string; messageText: string; url: string; previewUrl: string }): InlineQueryResultArticle {
  return {
    type: 'article',
    id: input.id,
    title: input.title,
    description: input.description,
    url: input.url,
    input_message_content: {
      message_text: input.messageText,
      parse_mode: 'HTML',
      link_preview_options: { url: input.previewUrl },
    },
  };
}

/** A web page as an article result; its Telegraph Instant View page is the preview. */
export function preparedArticleResult(article: PreparedArticle, link: string, lang: Lang): InlineQueryResultArticle {
  const preview = article.ivUrl ?? link;
  const text = article.plan.kind === 'text' || article.plan.kind === 'link_only' ? article.plan.text : '';
  return articleResult({
    id: 'article',
    title: clipped(article.title || t(lang, 'inline.result.article'), 80),
    description: clipped(article.lead || t(lang, 'inline.result.article'), 120),
    messageText: cutInlineHtml(text, 4096),
    url: preview,
    previewUrl: preview,
  });
}

/** A post with no uploaded media (or a failed upload): text plus the original link preview. */
export function preparedPostFallback(post: PreparedPost, link: string, tz: string, lang: Lang): InlineQueryResultArticle {
  return articleResult({
    id: 'post',
    title: resultTitle(post.text, t(lang, mediaKindKey(post))),
    description: resultDescription(post.text, post.source === null ? link : `${post.source} · ${platformLabel(post.platform)}`),
    messageText: cutInlineHtml(postMessageHtml({ link, platform: post.platform, tz, text: post.text, source: post.source, publishedAt: post.publishedAt, files: post.files }), 4096),
    url: link,
    previewUrl: link,
  });
}

/** The bare link when extraction failed or timed out: still shareable with a link preview. */
export function linkFallbackResult(link: string, lang: Lang, description = t(lang, 'inline.fallbackNote')): InlineQueryResultArticle {
  return articleResult({
    id: 'link',
    title: t(lang, 'inline.result.post'),
    description,
    messageText: esc(link),
    url: link,
    previewUrl: link,
  });
}

/** Cached media results: one per uploaded file, all carrying the same caption. */
export function cachedMediaResults(input: { uploaded: UploadedScratch[]; caption: string; title: string; description: string }): InlineQueryResult[] {
  const caption = cutInlineHtml(input.caption, 1024);
  return input.uploaded.map((item, index): InlineQueryResult => {
    const id = `m${index}`;
    if (item.kind === 'photo') return { type: 'photo', id, photo_file_id: item.fileId, title: input.title, description: input.description, caption, parse_mode: 'HTML' };
    if (item.kind === 'video') return { type: 'video', id, video_file_id: item.fileId, title: input.title, description: input.description, caption, parse_mode: 'HTML' };
    if (item.kind === 'document') return { type: 'document', id, document_file_id: item.fileId, title: input.title, description: input.description, caption, parse_mode: 'HTML' };
    if (item.kind === 'animation') return { type: 'mpeg4_gif', id, mpeg4_file_id: item.fileId, title: input.title, caption, parse_mode: 'HTML' };
    return { type: 'audio', id, audio_file_id: item.fileId, caption, parse_mode: 'HTML' };
  });
}

/** The inline-query handler: one answer, before Telegram's ~10s expiry, or a safe fallback. */
export async function handleInlineQuery(ctx: Context, deps: BotDeps, budgetMs = INLINE_BUDGET_MS): Promise<void> {
  const query = ctx.inlineQuery;
  const userId = query?.from.id;
  if (!query || userId === undefined) return;
  const user = ensureUser(deps.db, userId);
  const lang = langFor(user.locale);

  const links = linksIn(query.query);
  if (links.length !== 1) return notice(ctx, lang, links.length > 1 ? 'inline.oneLink' : 'inline.hint');
  const link = links[0] as string;

  let ref: SourceRef;
  try {
    ref = detectSource(link, detectOptions(deps.cfg));
    // A profile is not a post: explain it without spending the download quota or a network call.
    if (ref.strategy !== 'single_post' && !isWebsitePage(ref)) throw new Coded(E.POST_REQUIRED, 'profile link in inline mode');
  } catch (err) {
    const key: TextKey = isCoded(err) && err.code === E.POST_REQUIRED ? 'inline.profile' : isCoded(err) && err.code === E.COOKIE_REQUIRED ? 'inline.loginRequired' : 'inline.unsupported';
    return notice(ctx, lang, key);
  }
  const canonical = ref.canonicalUrl;

  // §12.4: one preparation per window; repeated inline queries are answered by caching.
  if (!allowInline(userId, deps.cfg.limits.callbackIntervalMs)) return notice(ctx, lang, 'inline.slowDown');
  if (countDownloadsSince(deps.db, user.id, Date.now() - 24 * 60 * 60 * 1000) >= deps.cfg.limits.maxDownloadsPerDay) {
    return notice(ctx, lang, 'inline.limit');
  }

  const chat = ensurePrivateChat(deps.db, user.id, userId);
  const dir = workDirFor(`inline-${userId}-${Date.now()}`);
  const controller = new AbortController();
  const state: { prepared: PreparedDownload | null } = { prepared: null };
  const startedAt = Date.now();

  const work = (async (): Promise<InlineOutcome> => {
    const result = await prepareDownload(
      { http: deps.http, media: deps.media, cfg: deps.cfg, telegraph: deps.telegraph },
      {
        link,
        ref,
        tz: user.tz,
        dir,
        signal: controller.signal,
        accept: (text) => passesFilter({ title: text, summary: null }, effectiveKeywords(null, user.default_keywords)),
      },
    );
    // A timeout can abort media mid-download; prepareMedia then answers its partial files, so stop before uploading them.
    if (controller.signal.aborted) return { status: 'timeout' };
    state.prepared = result;
    if (result === null) return { status: 'filtered' };
    if (result.kind === 'article') return { status: 'ok', results: [preparedArticleResult(result, canonical, lang)] };

    const uploads = inlineUploads(result.files);
    if (uploads.length === 0) return { status: 'ok', results: [preparedPostFallback(result, canonical, user.tz, lang)] };
    try {
      const uploaded = await deps.sender.uploadScratch(chat.tg_chat_id, uploads);
      if (controller.signal.aborted) return { status: 'timeout' };
      return {
        status: 'ok',
        results: cachedMediaResults({
          uploaded,
          caption: postMessageHtml({ link: canonical, platform: result.platform, tz: user.tz, text: result.text, source: result.source, publishedAt: result.publishedAt, files: result.files }),
          title: resultTitle(result.text, t(lang, mediaKindKey(result))),
          description: resultDescription(result.text, result.source === null ? canonical : `${result.source} · ${platformLabel(result.platform)}`),
        }),
      };
    } catch (err) {
      log('warn', 'inline_upload_failed', { user: userId, cause: err instanceof Error ? err.message : String(err) });
      return { status: 'ok', results: [preparedPostFallback(result, canonical, user.tz, lang)] };
    }
  })().finally(() => cleanupWorkDir(dir).catch(() => {}));

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<InlineOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'timeout' }), Math.max(0, budgetMs));
      timer.unref?.();
    });
    const outcome = await Promise.race([work, deadline]);
    if (timer !== undefined) clearTimeout(timer);

    if (outcome.status === 'timeout') {
      controller.abort();
      void work.catch((err: unknown) => log('warn', 'inline_work_failed', { user: userId, cause: err instanceof Error ? err.message : String(err) }));
      recordDelivery(deps.db, { postId: null, chatId: chat.id, status: 'failed', parts: 0, messageIds: null, errorCode: 'timeout' });
      const ready = state.prepared;
      const fallback = ready === null
        ? linkFallbackResult(canonical, lang, t(lang, 'inline.timeoutNote'))
        : ready.kind === 'article'
          ? preparedArticleResult(ready, canonical, lang)
          : preparedPostFallback(ready, canonical, user.tz, lang);
      return answer(ctx, [fallback], { cacheTime: 0, button: { text: t(lang, 'inline.open'), startParameter: START_PARAM } });
    }

    if (outcome.status === 'filtered') {
      recordDelivery(deps.db, { postId: null, chatId: chat.id, status: 'skipped', parts: 0, messageIds: null, errorCode: null });
      log('info', 'inline_filtered', { user: userId });
      return notice(ctx, lang, 'inline.filtered');
    }

    recordDelivery(deps.db, { postId: null, chatId: chat.id, status: 'sent', parts: outcome.results.length, messageIds: null, errorCode: null });
    log('info', 'inline_done', { user: userId, results: outcome.results.length, ms: Date.now() - startedAt });
    return answer(ctx, outcome.results, { cacheTime: 300 });
  } catch (err) {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
    const code: ErrorCode = isCoded(err) ? err.code : E.TG_UNKNOWN;
    log('warn', 'inline_failed', { user: userId, code, cause: err instanceof Error ? err.message : String(err) });
    recordDelivery(deps.db, { postId: null, chatId: chat.id, status: 'failed', parts: 0, messageIds: null, errorCode: code });
    const description = errorText(code, code === E.DOWNLOAD_LIMIT ? deps.cfg.limits.maxDownloadsPerDay : undefined, lang);
    return answer(ctx, [linkFallbackResult(canonical, lang, description)], { cacheTime: 0, button: { text: t(lang, 'inline.open'), startParameter: START_PARAM } });
  }
}

async function answer(
  ctx: Context,
  results: readonly InlineQueryResult[],
  options: { cacheTime?: number; button?: { text: string; startParameter: string } } = {},
): Promise<void> {
  if (!ctx.inlineQuery) return;
  try {
    await ctx.answerInlineQuery(results, {
      cache_time: options.cacheTime ?? 0,
      is_personal: true,
      ...(options.button ? { button: { text: options.button.text, start_parameter: options.button.startParameter } } : {}),
    });
  } catch (err) {
    log('warn', 'inline_answer_failed', { cause: err instanceof Error ? err.message : String(err) });
  }
}

async function notice(ctx: Context, lang: Lang, key: TextKey): Promise<void> {
  await answer(ctx, [], { cacheTime: 0, button: { text: t(lang, key), startParameter: START_PARAM } });
}

function mediaKindKey(post: PreparedPost): TextKey {
  if (post.files.some((file) => file.kind === 'video' || file.kind === 'animation')) return 'inline.result.video';
  if (post.files.some((file) => file.kind === 'photo' || file.kind === 'document')) return 'inline.result.photo';
  return 'inline.result.post';
}

function resultTitle(text: string | null, fallback: string): string {
  const line = text === null ? '' : flat(text);
  return line === '' ? fallback : clipped(line, 80);
}

function resultDescription(text: string | null, fallback: string): string {
  const line = text === null ? '' : flat(text);
  return line === '' ? fallback : clipped(line, 120);
}

const flat = (value: string): string => value.replace(/\s+/g, ' ').trim();

function clipped(text: string, max: number): string {
  const line = flat(text);
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}
