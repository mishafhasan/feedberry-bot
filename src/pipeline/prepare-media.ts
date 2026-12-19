import { rm, stat } from 'node:fs/promises';
import type { MediaEngine, MediaItem, ResolvedMedia } from '../media/media-engine.ts';
import { probeDimensions, repairPhoto, telegramPhotoFits } from '../media/video-probe.ts';
import { log } from '../obs/log.ts';
import { Coded, E, isCoded } from '../platform/errors.ts';
import { originalYouTubeImageUrl } from '../platform/feed/youtube-post.ts';
import type { MediaFile } from '../render/message-plan.ts';
import { MAX_PHOTO_BYTES, MAX_UPLOAD_BYTES, overCeiling } from '../render/video.ts';

export interface MediaFailure {
  index: number;
  kind: MediaItem['kind'];
  url: string;
  cause: string;
}

export interface PrepareOptions {
  maxMb: number;
  /** Caller cancellation or whole-job budget; each media operation also gets its own transfer budget. */
  signal?: AbortSignal;
  /** Context for a delivery-level degradation event; stdout alone cannot identify the post. */
  onFailure?: (failure: MediaFailure) => void;
  /** X and YouTube: the post link to resolve again one rung down instead of pulling a clip too big. */
  ladderUrl?: string;
  /** ADR-022: an RSS album keeps the bytes of an oversized clip, because its stand-in frame is cut from them. */
  keepOversizedVideo?: boolean;
  /**
   * ADR-027/031, called when a clip ends up link-only or no photo survived: the page's own
   * `og:image`. One page fetch on either rare path, never on the common inline one.
   */
  poster?: () => Promise<string | null>;
  /** ADR-031: the page image is the post's own picture, so it may stand in even when no item survived. */
  posterIsPostMedia?: boolean;
}

/** The quality ladder of X and YouTube; the caller's item is already the top rung. */
const RUNGS = ['1080', '720', '480', '360', '240'] as const;

/**
 * The post link stage 5 may resolve again at a lower rung. Only these platforms publish several
 * renditions of one clip, so only they can trade resolution for a file that fits.
 */
export const ladderFor = (platform: string, url: string | null): string | undefined =>
  url !== null && (platform === 'x' || platform === 'youtube') ? url : undefined;

/**
 * A media operation must not outlive a job. `AbortSignal.timeout` would hold the process open for
 * its whole duration, so the timer is unref'd here.
 */
export function mediaSignal(ms = 120_000): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  return controller.signal;
}

/**
 * ADR-028: the transfer budget is sized by the ceiling, not by a feeling. A 50 MB clip on a 1.5 Mbps
 * line needs ~4.5 minutes, so the old shared 120 s window turned a fine download into a `🎬` label at
 * random — the same post attached or linked depending on the network of the moment. Extraction and
 * metadata stay short, because those are small requests.
 */
export const EXTRACT_BUDGET_MS = 30_000;
export const DOWNLOAD_BUDGET_MS = 300_000;

/**
 * Extraction is the one stage a transient failure used to hide: a thrown resolve ended media
 * resolution and the post shipped without the clip its feed promised (ADR-030). One retry, fresh
 * budget. Both doors call this, so neither keeps its own loop. Null means the extractor answered
 * nothing twice; the caller degrades exactly as before.
 */
export async function resolveWithRetry(engine: MediaEngine, url: string): Promise<ResolvedMedia | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const signal = mediaSignal(EXTRACT_BUDGET_MS);
    try {
      const resolved = await engine.resolve(url, signal);
      // A budget that expired mid-read answers with what it had; a fresh one may see the rest.
      if (resolved.items.length > 0 || !signal.aborted || attempt === 2) return resolved;
      log('warn', 'media_resolve_retry', { attempt, reason: 'extraction budget expired' });
    } catch (err) {
      log('warn', 'media_resolve_failed', { attempt, code: isCoded(err) ? err.code : 'unknown', cause: err instanceof Error ? err.message : String(err) });
    }
  }
  return null;
}

type OperationOptions = PrepareOptions & { signal: AbortSignal };

/** One slow album item must not spend the transfer budget belonging to the next item. */
function operationSignal(caller?: AbortSignal): AbortSignal {
  const budget = mediaSignal(DOWNLOAD_BUDGET_MS);
  return caller === undefined ? budget : AbortSignal.any([caller, budget]);
}

/**
 * Stage 5: resolve metadata is already done by the caller; this downloads each item into `dir` and
 * enforces MAX_DOWNLOAD_MB.
 * A video is decided by its size, never by a download: past the upload ceiling it keeps a link
 * instead of bytes, and X/YouTube walk the ladder until a rung fits (ADR-026).
 */
export async function prepareMedia(engine: MediaEngine, items: MediaItem[], dir: string, options: PrepareOptions): Promise<MediaFile[]> {
  const files: MediaFile[] = [];
  for (const [index, item] of items.entries()) {
    if (options.signal?.aborted) break;
    const itemOptions: OperationOptions = { ...options, signal: operationSignal(options.signal) };
    try {
      files.push(item.kind === 'video' ? await videoFile(engine, item, index, dir, options) : await saved(engine, item, dir, itemOptions));
    } catch (err) {
      // A big file is the one most likely to time out mid-transfer, and cobalt reports that as
      // "no media". Keep the post: the video links from the caption, the rest of it still ships.
      const cause = err instanceof Error ? err.message : String(err);
      log('warn', 'media_item_failed', { index, kind: item.kind, code: isCoded(err) ? err.code : 'unknown', cause });
      options.onFailure?.({ index, kind: item.kind, url: item.url, cause });
      if (options.signal?.aborted) break;
      if (item.kind === 'video') files.push({ path: '', kind: 'video', size: 0, url: item.url, ...(item.poster !== undefined && { poster: item.poster }) });
    }
  }

  if (!options.signal?.aborted && files.length === 0 && (options.posterIsPostMedia === true || items.some((item) => item.kind === 'photo'))) {
    const poster = await options.poster?.() ?? null;
    if (poster !== null) {
      const photo = await posterFile(engine, poster, dir, operationSignal(options.signal));
      if (photo !== null) files.push(photo);
    }
  }

  // R15: only a video is withheld from every send; every other file is still uploaded, so it still
  // spends the budget that guards the upload.
  const withheld = (file: MediaFile): boolean => file.kind === 'video' && overCeiling(file);
  const max = options.maxMb * 1024 * 1024;
  let total = files.filter((file) => !withheld(file)).reduce((sum, file) => sum + file.size, 0);
  // A post whose files together exceed the cap keeps its pictures and links its biggest clips, one at
  // a time, instead of losing everything; only a post whose photos alone are too big is refused.
  for (const file of files.filter((candidate) => !withheld(candidate) && candidate.kind === 'video').sort((a, b) => b.size - a.size)) {
    if (total <= max) break;
    total -= file.size;
    file.path = '';
    file.size = 0;
  }
  if (total > max) throw new Coded(E.TOO_LARGE, `${total} bytes over ${options.maxMb} MB`);
  return [...files, ...(await withPosters(engine, files, dir, options))];
}

/**
 * ADR-027: a clip too big to send still shows its face. The extractor's own poster is free; otherwise
 * the page's `og:image` is asked for once, and the picture rides in the slideshow beside the label.
 * Exported because a page adapter (a YouTube community post) also hands over link-only clips.
 */
export async function withPosters(
  engine: MediaEngine,
  files: MediaFile[],
  dir: string,
  options: Pick<PrepareOptions, 'signal' | 'poster' | 'keepOversizedVideo'>,
): Promise<MediaFile[]> {
  const linked = files.filter((file) => file.kind === 'video' && file.path === '');
  if (linked.length === 0 || options.keepOversizedVideo === true || options.signal?.aborted) return [];
  const candidates = new Set(linked.flatMap((file) => file.poster ? [file.poster] : []));
  for (const poster of candidates) {
    if (files.some((file) => file.url === poster && file.path !== '')) return [];
    const photo = await posterFile(engine, poster, dir, operationSignal(options.signal));
    if (photo !== null && !overCeiling(photo)) return [photo];
    if (options.signal?.aborted) return [];
  }
  const fallback = await options.poster?.() ?? null;
  if (fallback === null || candidates.has(fallback) || files.some((file) => file.url === fallback && file.path !== '')) return [];
  const photo = await posterFile(engine, fallback, dir, operationSignal(options.signal));
  return photo === null || overCeiling(photo) ? [] : [photo];
}

/** The poster as an uploadable photo; a dead image URL never costs the post. */
async function posterFile(engine: MediaEngine, url: string, dir: string, signal: AbortSignal): Promise<MediaFile | null> {
  try {
    const path = await engine.download({ kind: 'photo', url, picker: false }, dir, signal);
    const size = (await stat(path)).size;
    return await preparePhoto(path, size, url, signal);
  } catch (err) {
    log('warn', 'poster_failed', { code: isCoded(err) ? err.code : 'unknown', cause: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Every other kind: pull it and report what landed. */
async function saved(engine: MediaEngine, item: MediaItem, dir: string, options: OperationOptions): Promise<MediaFile> {
  if (item.kind === 'photo') item = { ...item, url: originalYouTubeImageUrl(item.url) };
  const path = await engine.download(item, dir, options.signal);
  const size = (await stat(path)).size;
  if (item.kind !== 'photo') return { path, kind: item.kind, size, url: item.url };
  return preparePhoto(path, size, item.url, options.signal);
}

/** Byte size alone selects documents; repair geometry only when Telegram cannot accept it. */
async function preparePhoto(path: string, size: number, url: string, signal: AbortSignal): Promise<MediaFile> {
  if (size > MAX_PHOTO_BYTES) return { path, kind: 'document', size, url };
  const dimensions = await probeDimensions(path);
  if (dimensions !== null && !telegramPhotoFits(dimensions)) {
    const output = `${path}.telegram.jpg`;
    try {
      await repairPhoto(path, output, dimensions, signal);
      const repaired = await probeDimensions(output);
      const bytes = (await stat(output)).size;
      if (repaired !== null && telegramPhotoFits(repaired) && bytes > 0 && bytes <= MAX_PHOTO_BYTES) {
        return { path: output, kind: 'photo', size: bytes, url };
      }
    } catch (err) {
      log('warn', 'photo_repair_failed', { cause: err instanceof Error ? err.message : String(err) });
    }
    await rm(output, { force: true });
    await rm(path, { force: true });
    throw new Coded(E.NO_MEDIA, `photo dimensions ${dimensions.width}x${dimensions.height} could not be repaired`);
  }
  return { path, kind: 'photo', size, url };
}

/**
 * The first rung whose file fits the Bot API ceiling, or no bytes at all. The link keeps the best
 * quality the post offers: rung one's URL, or the post itself when the file is two tracks and so no
 * single URL plays.
 */
async function videoFile(engine: MediaEngine, first: MediaItem, index: number, dir: string, options: PrepareOptions): Promise<MediaFile> {
  const url = options.ladderUrl;
  // Rung one is the resolve the caller already paid for; only the rungs below it cost another.
  const rungs: Array<string | null> = url === undefined ? [null] : [null, ...RUNGS.slice(1)];
  const rejected = new Set<string>();
  let lastError: unknown;
  let poster = first.poster;
  for (const quality of rungs) {
    if (options.signal?.aborted) break;
    const extraction = mediaSignal(EXTRACT_BUDGET_MS);
    const item = quality === null || url === undefined ? first : await lowerRung(engine, url, quality, index, options.signal === undefined ? extraction : AbortSignal.any([options.signal, extraction]));
    if (item === null) continue;
    poster ??= item.poster;
    const key = JSON.stringify([item.url, item.audio]);
    if (rejected.has(key)) continue;
    // A failing CDN request must not discard the remaining renditions. A single-variant clip gets
    // one extra transfer attempt; a multi-rendition clip can refresh its URL on the next resolve.
    for (let attempt = 0; attempt < (url === undefined ? 2 : 1); attempt++) {
      if (options.signal?.aborted) break;
      try {
        const file = await fitting(engine, item, dir, { ...options, signal: operationSignal(options.signal) });
        if (file !== null) return { ...file, ...(poster === undefined ? {} : { poster }) };
        rejected.add(key);
        break;
      } catch (err) {
        lastError = err;
        log('warn', 'video_rendition_failed', { index, quality: quality ?? 'initial', attempt: attempt + 1, cause: err instanceof Error ? err.message : String(err) });
        if (isCoded(err) && (err.code === E.COOKIE_REQUIRED || err.code === E.RATE_LIMIT || err.code === E.MEDIA_GONE)) break;
      }
    }
  }
  if (lastError !== undefined && !options.signal?.aborted) {
    options.onFailure?.({ index, kind: 'video', url: first.url, cause: lastError instanceof Error ? lastError.message : String(lastError) });
  }
  return { path: '', kind: 'video', size: 0, url: first.url, ...(poster !== undefined && { poster }) };
}

/** The clip on disk when it fits, null when it does not — the next rung may still. */
async function fitting(engine: MediaEngine, item: MediaItem, dir: string, options: OperationOptions): Promise<MediaFile | null> {
  const keep = options.keepOversizedVideo === true;
  const known = keep ? null : await engine.size?.(item, options.signal) ?? null;
  if (known !== null && known > MAX_UPLOAD_BYTES) return null;
  let path: string;
  try {
    // The downloader stops the stream at the ceiling, so a host that never names a size cannot slip one past.
    path = await engine.download(item, dir, options.signal, keep ? undefined : MAX_UPLOAD_BYTES);
  } catch (err) {
    if (isCoded(err) && err.code === E.TOO_LARGE) return null;
    throw err;
  }
  const size = (await stat(path)).size;
  // A host that would not name the size can still hand back more than Telegram takes.
  if (!keep && size > MAX_UPLOAD_BYTES) {
    await rm(path, { force: true });
    return null;
  }
  return { path, kind: 'video', size, url: item.url };
}

/** One rung down, matched by position: a carousel keeps its items in order across qualities. */
async function lowerRung(engine: MediaEngine, url: string, quality: string, index: number, signal: AbortSignal): Promise<MediaItem | null> {
  try {
    const resolved = await engine.resolve(url, signal, quality);
    const same = resolved.items[index];
    return same?.kind === 'video' ? same : null;
  } catch (err) {
    log('warn', 'media_quality_failed', { quality, code: isCoded(err) ? err.code : 'unknown' });
    return null;
  }
}
