import { GeminiDeferred, inputTooLong } from './gemini.ts';
import { askBatch } from './batch.ts';
import { mkdir } from 'node:fs/promises';
import { alerts } from '../obs/alerts.ts';
import { acknowledgePart, completeParts, digestParts, readPart, stageParts, withoutMedia } from './outbox.ts';
import { ownChat } from '../db/repos/chats.ts';
import { digestKeywordRules, digestPosts, digestSourceCount, digestSourceIds, digestTimezone, dropStaleWindow, getDigest, pinDigestWindow } from '../db/repos/digests.ts';
import { recordEvent } from '../db/repos/events.ts';
import { getSource } from '../db/repos/sources.ts';
import { log } from '../obs/log.ts';
import { Coded, E, isCoded } from '../platform/errors.ts';
import { cleanupWorkDir, workDirFor } from '../pipeline/cleanup.ts';
import { effectiveKeywords, passesFilter } from '../pipeline/keyword-filter.ts';
import { mediaSignal } from '../pipeline/prepare-media.ts';
import { runFetchSource, type RunDeps } from '../pipeline/run.ts';
import { payloadOf, type MessagePlan } from '../render/message-plan.ts';
import { targetOf } from '../telegram/target.ts';
import { audioOverview } from './audio.ts';
import { digestGemini, withinDigest, withinGeminiUnit } from './quota.ts';
import { overBudget, partSize, renderDigest } from './render.ts';
import { writeScript } from './script.ts';
import { publishPage, summarisePost, prepareDigestStory, finishDigestStory, cacheDigestStory, type SummariseDeps, clamp, MAX_HEADLINE, MAX_SOURCE_TITLE, type DigestLang } from './summarise.ts';

/**
 * ADR-029: one digest run. The job ends before the queue's stale-lock window, so the same digest can
 * never be handed to a second worker while it is still speaking.
 */
export const DIGEST_BUDGET_MS = 8 * 60_000;
export const DIGEST_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Gemini calls run three at a time: enough pace for a 60-post day, gentle on the quota. */
const SUMMARY_CONCURRENCY = 3;

/**
 * The `digest` job. Order matters: the selected sources are checked once before the window closes,
 * the window is then pinned, and the same pin is reused by every retry, so a retry sees the posts the
 * first attempt saw. The window is committed only after the last part is on Telegram.
 */
export async function runDigest(deps: RunDeps, digestId: number, now = Date.now(), jobId?: number): Promise<void> {
  const cfg = deps.cfg.digest;
  const digest = getDigest(deps.db, digestId);
  if (cfg === undefined || digest === undefined || digest.enabled !== 1) return;
  const chat = ownChat(deps.db, digest.user_id, digest.chat_id);
  if (chat === undefined) return;

  const gemini = deps.gemini ?? digestGemini(cfg, deps.db);
  let lang: DigestLang = digest.lang === 'ta' ? 'ta' : 'en';
  let tz = digestTimezone(deps.db, digestId);
  const startedAt = Date.now();
  const target = targetOf(chat.tg_chat_id, chat.message_thread_id, chat.type);
  if (digest.window_end !== null && digest.window_end >= now - DIGEST_WINDOW_MS && digestParts(deps.db, digestId, digest.window_end).length > 0) {
    await sendParts(deps, digestId, digest.window_end, target, jobId);
    return;
  }
  const dir = workDirFor(`digest-${digestId}-${process.pid}`);

  try {
    // The audio and the pictures land here; a download would create it, a text-only digest would not.
    await mkdir(dir, { recursive: true });
    // A pin left by a run that died is a day old: drop it, so this run checks its sources again.
    dropStaleWindow(deps.db, digestId, now);
    const pinned = getDigest(deps.db, digestId)?.window_end ?? null;
    // A post published minutes before the digest belongs to it: one last check per source.
    if (pinned === null) {
      const refresh = mediaSignal(90_000);
      for (const sourceId of digestSourceIds(deps.db, digestId)) {
        if (refresh.aborted) break;
        try {
          await runFetchSource(deps, sourceId, now, { signal: refresh, fetchOnly: true });
        } catch (err) {
          // A dead feed is a failed check, not a failed digest; the window still closes.
          log('warn', 'digest_fetch_failed', { source: sourceId, cause: message(err) });
        }
      }
    }

    // +1 ms: the pre-check records its new posts with first_seen_at === now, and the window's upper
    // bound is strict, so pinning at `now` would push every one of them into tomorrow's digest.
    const current = getDigest(deps.db, digestId);
    if (current?.enabled !== 1 || current.chat_id !== digest.chat_id || current.window_end !== pinned ||
        current.next_run_at !== digest.next_run_at) return;
    const windowEnd = pinDigestWindow(deps.db, digestId, now + 1);
    deps.db.prepare(`INSERT INTO digest_run_budget(digest_id, window_end, deadline) VALUES (?, ?, ?)
      ON CONFLICT DO NOTHING`).run(digestId, windowEnd, startedAt + DIGEST_BUDGET_MS - 120_000);
    const { deadline, snapshot } = deps.db.prepare('SELECT deadline, snapshot FROM digest_run_budget WHERE digest_id = ? AND window_end = ?')
      .get(digestId, windowEnd) as { deadline: number; snapshot: string | null };
    const run = { id: digestId, window: windowEnd, deadline, limit: cfg.requestLimit ?? 32 };
    const signal = deadline <= Date.now() ? AbortSignal.abort() : mediaSignal(deadline - Date.now());
    const from = Math.max(digest.last_window_end ?? 0, windowEnd - DIGEST_WINDOW_MS);
    // ADR-020: a digest covers the same posts the subscription filter allows, before the cap spends
    // a summary slot. Two subscriptions on one source are an OR: any selected rule that passes wins.
    const rulesBySource = new Map<number, string[][]>();
    for (const rule of digestKeywordRules(deps.db, digestId)) {
      rulesBySource.set(rule.source_id, [...(rulesBySource.get(rule.source_id) ?? []), effectiveKeywords(rule.keywords, rule.default_keywords)]);
    }
    const selectPosts = () => digestPosts(deps.db, digestId, from, windowEnd).filter((post) =>
      (rulesBySource.get(post.source_id) ?? [[]]).some((keywords) => passesFilter(payloadOf(post.payload_json), keywords)),
    );
    const pinnedStories = snapshot === null
      ? { posts: selectPosts(), lang, tz, cap: cfg.maxPosts, sourceCount: digestSourceCount(deps.db, digestId) }
      : JSON.parse(snapshot) as { posts: ReturnType<typeof digestPosts>; lang: DigestLang; tz: string; cap: number; sourceCount: number };
    if (snapshot === null) deps.db.prepare('UPDATE digest_run_budget SET snapshot = ? WHERE digest_id = ? AND window_end = ?')
      .run(JSON.stringify(pinnedStories), digestId, windowEnd);
    const { posts, cap, sourceCount } = pinnedStories;
    lang = pinnedStories.lang;
    tz = pinnedStories.tz;
    const summarised = posts.slice(0, cap);
    const overflow = posts.slice(cap);
    const titles = new Map<number, string | null>();
    const titleOf = (sourceId: number): string | null => {
      if (!titles.has(sourceId)) titles.set(sourceId, getSource(deps.db, sourceId)?.title ?? null);
      // A feed's own name has no clamp of its own, and the header prints it once per story: a paragraph
      // here would spend a whole part's budget before a single summary was rendered.
      const title = titles.get(sourceId) ?? null;
      return title === null ? null : clamp(title, MAX_SOURCE_TITLE);
    };

    const storyDeps = { db: deps.db, http: deps.http, media: deps.media, telegraph: deps.telegraph, gemini, maxMb: deps.cfg.limits.maxDownloadMb };
    const batchSize = cfg.batchSize ?? 1;
    const items = await withinDigest(run, async () => {
      if (batchSize <= 1) {
        return mapLimit(summarised, gemini.scheduled ? 1 : SUMMARY_CONCURRENCY, (post) => summarisePost(storyDeps, post, lang, dir, signal, titleOf(post.source_id)));
      }
      const items: Awaited<ReturnType<typeof summarisePost>>[] = [];
      for (let start = 0; start < summarised.length; start += batchSize) {
        const stories = await mapLimit(summarised.slice(start, start + batchSize), SUMMARY_CONCURRENCY,
          (post) => prepareDigestStory(storyDeps, post, lang, signal, titleOf(post.source_id)));
        items.push(...await summarisePreparedBatch(storyDeps, stories, lang, dir, signal));
      }
      return items;
    });
        const date = dateLabel(windowEnd, tz, 'en');
    const built =
      posts.length === 0
        ? { plans: renderDigest({ lang, date, tz, sourceCount, items: [], extra: [], postCount: 0, audio: null }), audioSec: 0 }
        : await withinDigest(run, () => plansFor(deps, { lang, date, tz, digestId, sourceCount, items, overflow, postCount: posts.length, dir, signal, gemini }));


    // A part Telegram would refuse costs its own stories, and one refusal used to cost every part
    // after it. Send none of them instead: the pin stays, and the retry on the same window delivers
    // the whole digest rather than a copy the reader can never complete (ADR-035).
    const oversized = built.plans.flatMap((plan, index) => (plan.kind === 'rich' && overBudget(plan.html) ? [{ part: index + 1, ...partSize(plan.html) }] : []));
    if (oversized.length > 0) {
      log('error', 'digest_parts_over_budget', { digest: digestId, planned: built.plans.length, oversized });
      // Deterministic and terminal: the same renderer refuses the same part on every attempt, so the
      // retry ladder would only re-plan, re-voice and re-download for the same answer (ADR-035).
      throw new Coded(E.TOO_LARGE, 'digest part over budget');
    }

    const owner = getDigest(deps.db, digestId);
    if (owner?.enabled !== 1 || owner.window_end !== windowEnd) return;
    await stageParts(deps.db, deps.db.location() ?? deps.cfg.dbPath, digestId, windowEnd, built.plans);
    if (!await sendParts(deps, digestId, windowEnd, target, jobId)) return;

    log('info', 'digest_sent', {
      digest: digestId,
      posts: posts.length,
      parts: built.plans.length,
      summaries: items.filter((item) => !item.fellBack).length,
      originals: items.filter((item) => item.fellBack).length,
      overflow: overflow.length,
      images: built.plans.reduce((sum, plan) => sum + (plan.kind === 'rich' ? plan.media.filter((entry) => entry.kind === 'photo').length : 0), 0),
      audioSec: built.audioSec,
    });
    const originals = items.filter((item) => item.fellBack).length;
    if (originals > 0) {
      recordEvent(deps.db, { level: 'warn', code: 'digest_degraded', chatId: chat.id, detail: String(originals), at: now });
      if (deps.notifier && cfg.aiEnabled !== false) await alerts.digestDegraded(deps.db, deps.notifier, chat.id, originals, now).catch(() => false);
    }
    recordEvent(deps.db, { level: 'info', code: 'digest_sent', chatId: chat.id, detail: `${posts.length} posts, ${built.plans.length} parts`, at: now });
  } finally {
    // Stage 9: every path deletes the work files, images and PCM included.
    await cleanupWorkDir(dir).catch(() => log('warn', 'digest_temp_cleanup_failed', { digest: digestId }));
  }
}

async function summarisePreparedBatch(
  deps: SummariseDeps,
  stories: Awaited<ReturnType<typeof prepareDigestStory>>[],
  lang: DigestLang,
  dir: string,
  signal: AbortSignal,
  unit = 'batch:' + stories.map((story) => story.post.id).join(','),
): Promise<Awaited<ReturnType<typeof summarisePost>>[]> {
  const byId = new Map(stories.map((story) => [String(story.post.id), story]));
  for (const repair of [false, true]) {
    const entries = [...byId].flatMap(([id, story]) => story.cached ? [] : [{ id, title: story.title, text: story.text }]);
    if (entries.length === 0 || signal.aborted) break;
    try {
      const summaries = await withinGeminiUnit(repair ? unit + ':repair' : unit,
        () => askBatch(deps.gemini, entries, lang, signal, repair), repair ? 1 : 3);
      for (const [id, summary] of summaries) {
        const story = byId.get(id);
        if (!story) continue;
        cacheDigestStory(deps, story, lang, summary);
        story.cached = summary;
      }
    } catch (error) {
      if (error instanceof GeminiDeferred) throw error;
      if (inputTooLong(error) && !repair && stories.length > 1) {
        const mid = Math.ceil(stories.length / 2);
        const first = await summarisePreparedBatch(deps, stories.slice(0, mid), lang, dir, signal, unit);
        const rest = await summarisePreparedBatch(deps, stories.slice(mid), lang, dir, signal, unit);
        return [...first, ...rest];
      }
      log('warn', 'digest_batch_failed', { count: entries.length, repair });
      break;
    }
  }
  return mapLimit(stories, SUMMARY_CONCURRENCY, (story) => finishDigestStory(deps, story, lang, dir, signal, story.cached));
}

async function sendParts(deps: RunDeps, id: number, window: number, target: ReturnType<typeof targetOf>, jobId?: number): Promise<boolean> {
  let failure: unknown;
  let failed = false;
  const parts = digestParts(deps.db, id, window);
  for (const part of parts) {
    if (part.message_ids !== null) continue;
    const owner = getDigest(deps.db, id);
    if (owner?.enabled !== 1 || owner.window_end !== window) return false;
    if (part.sending_at !== null) log('warn', 'digest_part_ack_uncertain', { digest: id, part: part.part });
    const plan = await readPart(part);
    const fresh = getDigest(deps.db, id);
    if (fresh?.enabled !== 1 || fresh.window_end !== window) return false;
    deps.db.prepare('UPDATE digest_parts SET plan = ?, sending_at = ? WHERE digest_id = ? AND window_end = ? AND part = ?')
      .run(JSON.stringify(plan), Date.now(), id, window, part.part);
    try {
      let ids: number[];
      try {
        ids = await deps.sender.send(plan, target);
      } catch (error) {
        if (plan.kind !== 'rich' || !plan.media.length || !isCoded(error) || error.code !== E.TOO_LARGE ||
            !/PHOTO_INVALID_DIMENSIONS|MEDIA_INVALID|ATTACHMENT/i.test(error.message)) throw error;
        const fallback = withoutMedia(plan);
        deps.db.prepare('UPDATE digest_parts SET plan = ? WHERE digest_id = ? AND window_end = ? AND part = ?')
          .run(JSON.stringify(fallback), id, window, part.part);
        ids = await deps.sender.send(fallback, target);
      }
      acknowledgePart(deps.db, id, window, part.part, ids);
    } catch (error) {
      failed = true;
      failure ??= error;
      log('error', 'digest_part_failed', {
        digest: id, part: part.part, parts: parts.length,
        ...partSize(plan.kind === 'rich' ? plan.html : ''), cause: message(error),
      });
    }
  }
  const pending = digestParts(deps.db, id, window).filter((part) => part.message_ids === null);
  log('info', 'digest_parts_sent', { digest: id, planned: parts.length, sent: parts.length - pending.length, failed: pending.map((part) => part.part) });
  if (failed) throw failure;
  return completeParts(deps.db, deps.db.location() ?? deps.cfg.dbPath, id, window, jobId);
}

/** Script → audio → render. A failed script or voice costs the player, never the digest. */
async function plansFor(
  deps: RunDeps,
  input: {
    lang: DigestLang;
    date: string;
    tz: string;
    digestId: number;
    sourceCount: number;
    items: Awaited<ReturnType<typeof summarisePost>>[];
    overflow: ReturnType<typeof digestPosts>;
    postCount: number;
    dir: string;
    signal: AbortSignal;
    gemini: NonNullable<RunDeps['gemini']>;
  },
): Promise<{ plans: MessagePlan[]; audioSec: number }> {
  let audio: { file: string; seconds: number } | null = null;
  try {
    if (deps.cfg.digest?.audioEnabled === false || input.signal.aborted || !input.items.some((item) => !item.fellBack)) throw new Error('audio unavailable');
    if (input.gemini.canSpeak?.(Math.min(5_000, input.items.length * (input.lang === 'ta' ? 600 : 260))) === false) throw new Error('no TTS capacity');
    const script = await writeScript(input.gemini, { lang: input.lang, date: input.date, items: input.items }, input.signal);
    audio = await audioOverview(input.gemini, script, input.dir, `FeedBerry Daily Digest · ${input.date}`, input.signal, deps.encodeAudio);
  } catch (err) {
    // The stories are already summarised; the message is worth more than the voice.
    log('warn', 'digest_audio_failed', { digest: input.digestId, cause: message(err) });
  }

  // Overflow stories get a Telegraph page too, so every "Also today" link matches the items' links.
  const pages = await mapLimit(input.overflow, SUMMARY_CONCURRENCY, (post) => publishPage({ db: deps.db, http: deps.http, telegraph: deps.telegraph }, post, input.signal));
  const extra = input.overflow.map((post, index) => ({
    // A feed can hand over a whole paragraph as a title; one unbounded label would blow a whole part.
    headline: clamp(payloadOf(post.payload_json).title || post.url || 'Post', MAX_HEADLINE),
    url: pages[index] ?? post.url,
  }));

  const plans = renderDigest({
    lang: input.lang,
    date: input.date,
    tz: input.tz,
    sourceCount: input.sourceCount,
    items: input.items,
    extra,
    postCount: input.postCount,
    audio,
  });
  return { plans, audioSec: Math.round(audio?.seconds ?? 0) };
}

/** `Mon, 16 Nov 2026` in the owner's zone, in the digest's own language. */
export function dateLabel(ms: number, tz: string, lang: DigestLang): string {
  return new Intl.DateTimeFormat(lang === 'ta' ? 'ta-IN' : 'en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(ms);
}

/** Three at a time, results in input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
