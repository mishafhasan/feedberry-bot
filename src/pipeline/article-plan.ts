import { extractArticle, leadOf, type Article } from '../article/readability.ts';
import { publishArticle, telegraphClient, type TelegraphClient } from '../article/telegraph.ts';
import type { Http } from '../platform/http.ts';
import { isCoded } from '../platform/errors.ts';
import { log } from '../obs/log.ts';
import { postHeader } from '../render/caption.ts';
import { esc, type MessagePlan } from '../render/message-plan.ts';
import { renderArticle } from './render-post.ts';

/** R13 fires below this many readable characters (§8.1). */
export const ARTICLE_MIN_CHARS = 400;

export interface ArticleInput {
  url: string;
  /** The feed item's title, used when extraction returns none. */
  title: string | null;
  publishedAt: number | null;
  /** The source name for the header link; the post title in Download mode. */
  sourceTitle: string | null;
  /** The source's platform, printed as the header's label. */
  platform: string;
  tz?: string;
  /** The Instant View page delivery already published; it is read instead of the site, never republished. */
  telegraphUrl?: string | null;
}

export interface ArticleDeps {
  http: Http;
  telegraph?: TelegraphClient;
  /** The page just published, so the caller can cache it for the digest (ADR-029). */
  onPage?: (url: string) => void;
}

/** The plan plus the article facts an inline result or a caller needs. */
export interface PlannedArticle {
  plan: MessagePlan;
  /** The Telegra.ph Instant View page, or null for a thin link-only page. */
  ivUrl: string | null;
  title: string;
  lead: string;
}

/** Stages 1b → 6 for a single web page: extract, publish to Telegra.ph, format.
 * Returns null only when extraction itself failed, so the caller can fall back to media.
 * The Instant View copy is read first when one exists — static, and it saves the site a fetch
 * (ADR-029); a dead or thin page falls through to the post itself. A thin page still produces a
 * plan — a link card — because a blog post is never dropped.
 */
export async function planArticle(deps: ArticleDeps, input: ArticleInput): Promise<MessagePlan | null> {
  return (await planArticleWithMeta(deps, input))?.plan ?? null;
}

/** The same extraction with the title/lead/Telegraph URL kept for the inline result mapping. */
export async function planArticleWithMeta(deps: ArticleDeps, input: ArticleInput): Promise<PlannedArticle | null> {
  try {
    const article = (input.telegraphUrl ? await tryArticle(deps.http, input.telegraphUrl) : null) ?? (await tryArticle(deps.http, input.url));
    if (article === null) return null;
    // A downloaded page names itself; the host is the last resort only when it declares no site name.
    const sourceTitle = input.sourceTitle ?? article.siteName ?? new URL(input.url).hostname.replace(/^www\./, '');
    // The feed's date wins; a downloaded page only has its own.
    const header = postHeader({
      sourceTitle,
      url: input.url,
      publishedAt: input.publishedAt ?? article.publishedAt,
      platform: input.platform,
      tz: input.tz,
    });
    const title = article.title || input.title || new URL(input.url).hostname.replace(/^www\./, '');
    const lead = leadOf(article.html);
    if (article.textLength < ARTICLE_MIN_CHARS) {
      return { plan: { kind: 'link_only', text: `${header}\n\n${esc(article.title || input.title || '')}\n\n${esc(input.url)}` }, ivUrl: null, title, lead };
    }
    const ivUrl = input.telegraphUrl ?? (await publishArticle(deps.telegraph ?? telegraphClient, article));
    if (input.telegraphUrl === undefined || input.telegraphUrl === null) deps.onPage?.(ivUrl);
    return { plan: renderArticle(article, ivUrl, header), ivUrl, title, lead };
  } catch (err) {
    log('warn', 'article_failed', { url: input.url, code: isCoded(err) ? err.code : 'unknown' });
    return null;
  }
}

/** One source's extraction; null sends the caller to the other source, never to a lost post. */
async function tryArticle(http: Http, url: string): Promise<Article | null> {
  try {
    return await extractArticle(http, url);
  } catch (err) {
    log('warn', 'article_failed', { url, code: isCoded(err) ? err.code : 'unknown' });
    return null;
  }
}
