/**
 * ADR-030: extraction is the stage a transient failure used to hide. A thrown resolve ended media
 * resolution, the post shipped without the clip its feed promised, and only a budget expiry retried.
 * These cases pin the one retry both doors now share.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaEngine, ResolvedMedia } from '../../src/media/media-engine.ts';
import { resolveWithRetry } from '../../src/pipeline/prepare-media.ts';
import { Coded, E } from '../../src/platform/errors.ts';

const clip: ResolvedMedia = {
  items: [{ kind: 'video', url: 'https://cdn.test/clip.mp4', picker: false }],
  title: 'caption',
  artist: 'evolving.ai',
};

/** Answers each attempt from `answers`; a thrown value is a failed attempt. */
function engineOf(answers: Array<ResolvedMedia | Error>): MediaEngine {
  let calls = 0;
  return {
    async resolve() {
      const answer = answers[calls++] ?? new Coded(E.NO_MEDIA, 'no more answers');
      if (answer instanceof Error) throw answer;
      return answer;
    },
    async download() {
      throw new Error('this test never downloads');
    },
  };
}

test('extraction retry: a transient failure is asked again with the same answer', async () => {
  const engine = engineOf([new Coded(E.NO_MEDIA, 'fetch.empty'), clip]);
  assert.equal(await resolveWithRetry(engine, 'https://instagram.com/p/x'), clip);
});

test('extraction retry: two failures answer null, never a throw', async () => {
  const engine = engineOf([new Coded(E.NO_MEDIA, 'one'), new Coded(E.COOKIE_REQUIRED, 'two')]);
  assert.equal(await resolveWithRetry(engine, 'https://instagram.com/p/x'), null);
});

test('extraction retry: a text post costs one resolve, not two', async () => {
  const empty: ResolvedMedia = { items: [], title: 'just words', artist: null };
  let calls = 0;
  const engine: MediaEngine = {
    async resolve() {
      calls++;
      return empty;
    },
    async download() {
      throw new Error('no media to download');
    },
  };
  assert.equal(await resolveWithRetry(engine, 'https://tumblr.test/post/1'), empty);
  assert.equal(calls, 1, 'an honest "no media" answer is not retried');
});