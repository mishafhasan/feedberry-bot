import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Api } from 'grammy';
import { TelegramSender } from '../../src/telegram/api.ts';
import { fakeBotApi } from '../fake-api.ts';

const photo = fileURLToPath(new URL('../fixtures/media/photo.jpg', import.meta.url));
const video = fileURLToPath(new URL('../fixtures/media/video.mp4', import.meta.url));
const senderFor = (apiRoot: string) => new TelegramSender(new Api('123:fake', { apiRoot }));

test('scratch upload: one photo captures its file_id and deletes the scratch message', async () => {
  const api = await fakeBotApi();
  try {
    const uploaded = await senderFor(api.apiRoot).uploadScratch(42, [{ path: photo, kind: 'photo' }]);
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0]?.kind, 'photo');
    assert.match(uploaded[0]?.fileId ?? '', /^fid-photo-\d+$/);
    const send = api.last('sendPhoto');
    assert.equal(Number(send?.body.chat_id), 42);
    assert.equal(String(send?.body.disable_notification), 'true');
    const deleted = api.last('deleteMessage');
    assert.ok(deleted, 'the scratch message is removed');
    assert.equal(Number(deleted?.body.chat_id), 42);
  } finally {
    await api.close();
  }
});

test('scratch upload: an album travels as one media group and deletes every scratch message', async () => {
  const api = await fakeBotApi();
  try {
    const uploaded = await senderFor(api.apiRoot).uploadScratch(43, [
      { path: photo, kind: 'photo' },
      { path: video, kind: 'video' },
    ]);
    assert.deepEqual(uploaded.map((item) => item.kind), ['photo', 'video']);
    assert.match(uploaded[0]?.fileId ?? '', /^fid-photo-\d+$/);
    assert.match(uploaded[1]?.fileId ?? '', /^fid-video-\d+$/);
    const group = api.last('sendMediaGroup');
    assert.equal((group?.body.media as unknown[]).length, 2);
    assert.equal(api.calls.filter((call) => call.method === 'deleteMessage').length, 2, 'both scratch messages are gone');
  } finally {
    await api.close();
  }
});

test('scratch upload: mixing a document keeps the whole album as documents', async () => {
  const api = await fakeBotApi();
  try {
    const uploaded = await senderFor(api.apiRoot).uploadScratch(44, [
      { path: photo, kind: 'photo' },
      { path: photo, kind: 'document' },
    ]);
    assert.deepEqual(uploaded.map((item) => item.kind), ['document', 'document']);
    const media = (api.last('sendMediaGroup')?.body.media ?? []) as Array<{ type: string }>;
    assert.deepEqual(media.map((item) => item.type), ['document', 'document']);
  } finally {
    await api.close();
  }
});

test('scratch upload: animations travel singly with their animation file_id', async () => {
  const api = await fakeBotApi();
  try {
    const uploaded = await senderFor(api.apiRoot).uploadScratch(45, [
      { path: video, kind: 'animation' },
      { path: video, kind: 'audio' },
    ]);
    assert.deepEqual(uploaded.map((item) => item.kind), ['animation', 'audio']);
    assert.match(uploaded[0]?.fileId ?? '', /^fid-animation-\d+$/);
    assert.match(uploaded[1]?.fileId ?? '', /^fid-audio-\d+$/);
    assert.equal(api.calls.filter((call) => call.method === 'deleteMessage').length, 2);
  } finally {
    await api.close();
  }
});

test('scratch upload: a refused media send surfaces as a coded error', async () => {
  const api = await fakeBotApi({}, { failMediaOnce: true });
  try {
    await assert.rejects(
      () => senderFor(api.apiRoot).uploadScratch(46, [{ path: photo, kind: 'photo' }]),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_TOO_LARGE',
    );
    assert.equal(api.calls.filter((call) => call.method === 'deleteMessage').length, 0, 'nothing was sent, nothing to delete');
  } finally {
    await api.close();
  }
});
