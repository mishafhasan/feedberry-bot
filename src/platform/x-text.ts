import { HTML_LIMIT, type Http } from './http.ts';
import type { MediaItem } from '../media/media-engine.ts';

/**
 * X cuts every public text surface at ~280 characters (page meta, syndication, oEmbed); the full
 * note tweet lives behind X's GraphQL, whose query id rotates and currently answers 404. FxTwitter
 * is a free, key-less mirror of that same GraphQL data.
 */
const X_URL = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([^/]+)\/status\/(\d+)/;

export async function xFullText(http: Http, url: string): Promise<string | null> {
  return (await xMirrorPost(http, url))?.text ?? null;
}

/** Keep the mirror on X's own CDN; arbitrary URLs in its response are not download targets. */
function cdnUrl(value: unknown, host: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.host === host && !parsed.username && !parsed.password ? value : undefined;
  } catch {
    return undefined;
  }
}

type MirrorMedia = { type?: string; url?: unknown; thumbnail_url?: unknown };

export async function xMirrorPost(http: Http, url: string): Promise<{ text: string | null; items: MediaItem[] } | null> {
  const match = X_URL.exec(url);
  if (!match) return null;
  try {
    const res = await http(`https://api.fxtwitter.com/${match[1]}/status/${match[2]}`, { maxBytes: HTML_LIMIT, timeoutMs: 10_000 });
    if (res.status !== 200) return null;
    const data = JSON.parse(res.body) as { tweet?: { text?: string; media?: { all?: MirrorMedia[]; videos?: MirrorMedia[] } } };
    const tweet = data.tweet;
    if (!tweet) return null;
    const text = typeof tweet.text === 'string' ? tweet.text.trim() || null : null;
    const media = tweet.media;
    const candidates = Array.isArray(media?.all) ? media.all : Array.isArray(media?.videos) ? media.videos : [];
    const items: MediaItem[] = [];
    for (const candidate of candidates) {
      if (!candidate || (candidate.type !== 'video' && candidate.type !== 'gif' && candidate.type !== 'photo')) continue;
      const photo = candidate.type === 'photo';
      const source = cdnUrl(candidate.url, photo ? 'pbs.twimg.com' : 'video.twimg.com');
      if (!source || (!photo && !new URL(source).pathname.endsWith('.mp4'))) continue;
      const poster = cdnUrl(candidate.thumbnail_url, 'pbs.twimg.com');
      items.push({ kind: photo ? 'photo' : candidate.type === 'gif' ? 'animation' : 'video', url: source, picker: false, ...(poster && { poster }) });
    }
    return { text, items };
  } catch {
    return null;
  }
}
