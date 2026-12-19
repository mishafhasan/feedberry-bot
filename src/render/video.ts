import { clampMessage, esc, type MediaFile, type MessagePlan } from './message-plan.ts';

/** Bot API upload ceiling for multipart sends [TG-FILES]. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Bot API photo ceiling for a multipart upload; larger images are documents. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

export interface VideoFacts {
  durationSec: number | null;
  /** Platform poster first, then the ffmpeg frame; a URL means Telegram fetches it. */
  thumbnail: string | null;
  thumbnailRemote?: boolean;
  link: string;
}

/** R15: past the ceiling a file is never uploaded, whatever the post looks like. */
export const overCeiling = (file: MediaFile): boolean => file.size > MAX_UPLOAD_BYTES;

/**
 * R15: a file that never landed, or that Telegram refuses, links from the caption instead of
 * uploading. A failed download is not a lost post.
 */
export const unsendable = (file: MediaFile): boolean => file.path === '' || overCeiling(file);

/** R15: preserve each media type; the sender separates incompatible groups. */
export function albumMedia(files: MediaFile[]): Array<{ file: string; kind: 'photo' | 'video' | 'document' }> {
  const sendable = files.filter((file) => !unsendable(file));
  return sendable.map((file) => ({
    file: file.path,
    kind: file.kind === 'document' ? 'document' : file.kind === 'video' ? 'video' : 'photo',
  }));
}

/** R15: the caption line that links a video the bot cannot upload. */
export const VIDEO_LINK_PREFIX = '🎬 ';

/** R15: the caption ends with one labelled link per video that could not be uploaded. */
export function withVideoLinks(caption: string, files: MediaFile[]): string {
  const lines: string[] = [];
  for (const file of files) {
    // A CDN URL runs to hundreds of characters; the label carries it as a link instead.
    if (file.kind === 'video' && unsendable(file) && file.url) lines.push(`${VIDEO_LINK_PREFIX}<a href="${esc(file.url)}">Video ${lines.length + 1}</a>`);
  }
  return lines.length === 0 ? caption : `${caption}\n\n${lines.join('\n')}`;
}

/**
 * R3/R4/R15: 2–10 items per group. A lone survivor travels as a single media message instead, because
 * `sendMediaGroup` refuses fewer than two, and a post with nothing left keeps its words and links.
 */
export function renderAlbum(files: MediaFile[], caption: string): MessagePlan {
  const items = albumMedia(files);
  const text = withVideoLinks(caption, files);
  const [only] = items;
  if (!only) return { kind: 'text', text: clampMessage(text) };
  if (items.length === 1) return { kind: only.kind, file: only.file, caption: text };
  return { kind: 'album', items, caption: text };
}

/**
 * The actual downloaded size decides whether to upload; an unavailable or oversized clip
 * keeps a preview and a link where possible.
 */
export function renderVideo(file: MediaFile, caption: string, facts: VideoFacts): MessagePlan {
  const tooBig = unsendable(file);
  // Telegram's upload ceiling is a byte limit, not a three-minute duration limit.
  if (!tooBig) return { kind: 'video', file: file.path, caption };

  // R7/R8: the caption names the media file itself (🎬), so the reader can play what we cannot upload;
  // the post link stays the last resort when the engine gave us no media URL.
  const linked = withVideoLinks(caption, [file]);
  const text = linked === caption ? `${caption}\n\n${esc(facts.link)}` : linked;

  if (facts.thumbnail) {
    return { kind: 'thumbnail', file: facts.thumbnail, caption: text, link: facts.link, remote: facts.thumbnailRemote === true };
  }
  return { kind: 'link_only', text: clampMessage(text, 4000) };
}
