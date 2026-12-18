/** The pipeline's rendering contract (§8): a plan is data, sending is stage 7. */
export type MediaKind = 'photo' | 'video' | 'audio' | 'animation' | 'document';

/** One downloaded file, ready to upload. */
export interface MediaFile {
  /** '' when the download failed: there are no bytes, only a link to keep (R15). */
  path: string;
  kind: MediaKind;
  size: number;
  /** Where it came from; a file past the upload ceiling links back to it from the caption (R15). */
  url?: string;
  /** The clip's own poster, so a linked clip still shows its face (ADR-027). */
  poster?: string;
}

export type MessagePlan =
  /** `previewUrl` pins the link preview to one URL (the Instant View page, not the original). */
  | { kind: 'text'; text: string; previewUrl?: string }
  | { kind: 'link_only'; text: string }
  | { kind: 'photo' | 'video' | 'animation' | 'audio' | 'document'; file: string; caption: string }
  /** R7/R8: thumbnail photo, then the source link. `remote` means Telegram fetches it itself. */
  | { kind: 'thumbnail'; file: string; caption: string; link: string; remote?: boolean }
  /** R3/R4: one `sendMediaGroup` per 10 items. Photos and videos may share a group; a document rides as a file. */
  | { kind: 'album'; items: Array<{ file: string; kind: 'photo' | 'video' | 'document' }>; caption: string }
  /** ADR-023/025: one rich message — html with `tg://…?id=` refs into `media`, uploaded by stage 7. */
  | { kind: 'rich'; html: string; preservePlainLinks?: boolean; media: Array<{ id: string; file: string; kind: MediaKind }> }
  /** ADR-024: unused since ADR-025 (the quote expands in the client); kept so the sender stays as it was. */
  | { kind: 'rich_more'; html: string; fullHtml: string; media: Array<{ id: string; file: string; kind: MediaKind }> };

/** What a `posts.payload_json` row carries from stage 2 to the renderer. */
export interface PostPayload {
  title: string;
  summary: string | null;
  media: Array<{ url: string; type: string }>;
  /** ADR-020: the feed's own tags, kept so the keyword filter can match them at delivery. */
  categories: string[];
}

export function payloadOf(payloadJson: string | null): PostPayload {
  try {
    const parsed = JSON.parse(payloadJson ?? '{}') as Partial<PostPayload>;
    return { title: parsed.title ?? '', summary: parsed.summary ?? null, media: parsed.media ?? [], categories: parsed.categories ?? [] };
  } catch {
    return { title: '', summary: null, media: [], categories: [] };
  }
}

/** HTML escape for every value that reaches `parse_mode: HTML` (§12.4). */
export function esc(value: string | number): string {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Telegram messages are 4096 characters [TG-MSG]; caption splitting with `(1/2)` lands in M5. */
export function clampMessage(text: string, limit = 4096): string {
  if (text.length <= limit) return text;
  const cut = text.lastIndexOf(' ', limit - 1);
  return `${text.slice(0, cut > 0 ? cut : limit - 1)}…`;
}

/** Rich message text cap [TG-RICH]; the post body is clamped to fit (ADR-023). */
export const RICH_TEXT_LIMIT = 32768;
