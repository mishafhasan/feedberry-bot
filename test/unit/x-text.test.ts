import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Http } from '../../src/platform/http.ts';
import { xFullText, xMirrorPost } from '../../src/platform/x-text.ts';

const body = JSON.stringify({ tweet: { text: '  The whole note tweet, in full.  ' } });

function httpServing(status: number, payload: string, seen: string[] = []): Http {
  return async (url) => {
    seen.push(url);
    return { status, url, contentType: 'application/json', body: payload };
  };
}

test('x full text: the mirror is asked with the same handle and status id', async () => {
  const seen: string[] = [];
  const text = await xFullText(httpServing(200, body, seen), 'https://x.com/MissDelulu9/status/2116793013774975408');
  assert.equal(text, 'The whole note tweet, in full.');
  assert.deepEqual(seen, ['https://api.fxtwitter.com/MissDelulu9/status/2116793013774975408']);
});

test('x full text: twitter.com and www hosts map to the same mirror call', async () => {
  const seen: string[] = [];
  const http = httpServing(200, body, seen);
  await xFullText(http, 'https://www.twitter.com/blue/status/42');
  assert.deepEqual(seen, ['https://api.fxtwitter.com/blue/status/42']);
});

test('x full text: anything else, a failure or an empty text is null', async () => {
  assert.equal(await xFullText(httpServing(200, body), 'https://x.com/blue'), null, 'not a post link');
  assert.equal(await xFullText(httpServing(500, body), 'https://x.com/blue/status/42'), null);
  assert.equal(await xFullText(httpServing(200, '{"tweet":{}}'), 'https://x.com/blue/status/42'), null);
  assert.equal(
    await xFullText(async () => { throw new Error('network down'); }, 'https://x.com/blue/status/42'),
    null,
    'the caption path must never fail the download',
  );
});

test('X mirror supplies video and cover if the primary extractor has no media', async () => {
  const video = 'https://video.twimg.com/ext_tw_video/42/pu/vid/640x360/test.mp4';
  const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/42/test.jpg';
  const response = JSON.stringify({ tweet: { text: 'Clip', media: { all: [
    { type: 'video', url: video, thumbnail_url: poster },
    { type: 'video', url: 'https://untrusted.test/clip.mp4' },
  ] } } });
  assert.deepEqual(await xMirrorPost(httpServing(200, response), 'https://x.com/blue/status/42'), {
    text: 'Clip', items: [{ kind: 'video', url: video, poster, picker: false }],
  });
});