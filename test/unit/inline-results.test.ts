import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachedMediaResults, cutInlineHtml, inlineUploads, linkFallbackResult, postMessageHtml, preparedArticleResult, preparedPostFallback } from '../../src/bot/inline.ts';
import type { PreparedArticle, PreparedPost } from '../../src/pipeline/download-post.ts';
import type { MediaFile } from '../../src/render/message-plan.ts';

const link = 'https://instagram.com/p/C1';
const post = (text: string | null, files: MediaFile[] = []): PreparedPost => ({
  kind: 'post',
  plan: { kind: 'text', text: '' },
  platform: 'instagram',
  text,
  source: 'cristiano',
  publishedAt: Date.UTC(2025, 11, 13, 22, 37),
  files,
  engineAuthor: null,
  channel: null,
});

test('inline results: uploaded files map to cached photo, video, document, gif and audio results', () => {
  const caption = postMessageHtml({ link, platform: 'instagram', tz: 'UTC', text: 'Sunset over the bay', source: 'cristiano', publishedAt: null, files: [] });
  const results = cachedMediaResults({
    uploaded: [
      { kind: 'photo', fileId: 'p1' },
      { kind: 'video', fileId: 'v1' },
      { kind: 'document', fileId: 'd1' },
      { kind: 'animation', fileId: 'a1' },
      { kind: 'audio', fileId: 'au1' },
    ],
    caption,
    title: 'Sunset over the bay',
    description: 'cristiano · Instagram',
  });

  assert.deepEqual(results.map((result) => result.type), ['photo', 'video', 'document', 'mpeg4_gif', 'audio']);
  const [photo, video, document, animation, audio] = results as Array<Record<string, unknown>>;
  assert.equal(photo?.photo_file_id, 'p1');
  assert.equal(video?.video_file_id, 'v1');
  assert.equal(document?.document_file_id, 'd1');
  assert.equal(animation?.mpeg4_file_id, 'a1');
  assert.equal(audio?.audio_file_id, 'au1');
  assert.equal(photo?.parse_mode, 'HTML');
  assert.match(String(photo?.caption), /Sunset over the bay/);
  assert.match(String(photo?.caption), /https:\/\/instagram\.com\/p\/C1/);
  assert.equal(new Set(results.map((result) => result.id)).size, results.length, 'result ids are unique');
});

test('inline results: captions carry the source header, escaped words and labelled linked videos', () => {
  const files: MediaFile[] = [{ path: '', kind: 'video', size: 0, url: 'https://cdn.test/clip.mp4' }];
  const html = postMessageHtml({
    link,
    platform: 'instagram',
    tz: 'UTC',
    text: 'A < b & c',
    source: 'cristiano',
    publishedAt: Date.UTC(2025, 11, 13, 22, 37),
    files,
  });

  assert.match(html, /<a href="https:\/\/instagram\.com\/p\/C1">cristiano<\/a> \| Instagram/);
  assert.match(html, /⏱️ Time: Dec 13 10:37 PM/);
  assert.match(html, /A &lt; b &amp; c/);
  assert.match(html, /🎬 <a href="https:\/\/cdn\.test\/clip\.mp4">Video 1<\/a>/);
});

test('inline results: long HTML is cut at a word boundary with open tags closed', () => {
  const long = `prefix ${'word '.repeat(500)}`;
  const html = postMessageHtml({ link, platform: 'instagram', tz: 'UTC', text: long, source: 'cristiano', publishedAt: null, files: [] });
  const cut = cutInlineHtml(html, 1024);

  assert.ok(cut.length <= 1024, `cut is ${cut.length} characters`);
  assert.equal((cut.match(/<a\b/g) ?? []).length, (cut.match(/<\/a>/g) ?? []).length, 'every opened link is closed');
  assert.ok(cut.endsWith('…'), 'a cut caption carries the ellipsis');
});

test('inline results: an article result previews its Telegraph Instant View page', () => {
  const article: PreparedArticle = {
    kind: 'article',
    plan: { kind: 'text', text: '<b>Offline story</b>\n\n<a href="https://telegra.ph/Inline-story">👇🏼👇🏼👇🏼</a>' },
    ivUrl: 'https://telegra.ph/Inline-story',
    title: 'Offline story',
    lead: 'The first paragraph.',
  };
  const result = preparedArticleResult(article, 'https://blog.example.test/story', 'en');
  const content = result.input_message_content as { message_text: string; parse_mode: string; link_preview_options: { url: string } };

  assert.equal(result.type, 'article');
  assert.equal(result.id, 'article');
  assert.equal(result.title, 'Offline story');
  assert.equal(result.description, 'The first paragraph.');
  assert.equal(result.url, 'https://telegra.ph/Inline-story');
  assert.equal(content.parse_mode, 'HTML');
  assert.equal(content.link_preview_options.url, 'https://telegra.ph/Inline-story');
  assert.match(content.message_text, /telegra\.ph\/Inline-story/);
});

test('inline results: a post without media falls back to an article with its words and link preview', () => {
  const result = preparedPostFallback(post('But AI can’t do your job.'), 'https://jacobwren.tumblr.com/post/1', 'UTC', 'en');
  const content = result.input_message_content as { message_text: string; parse_mode: string; link_preview_options: { url: string } };

  assert.equal(result.type, 'article');
  assert.equal(result.title, 'But AI can’t do your job.');
  assert.match(result.description ?? '', /But AI can’t do your job\./);
  assert.equal(content.link_preview_options.url, 'https://jacobwren.tumblr.com/post/1');
  assert.match(content.message_text, /But AI can’t do your job\./);
  assert.match(content.message_text, /https:\/\/jacobwren\.tumblr\.com\/post\/1/);
});

test('inline results: a failed/timed-out link is still shareable as an article result', () => {
  const result = linkFallbackResult('https://instagram.com/p/C1', 'en', 'Open FeedBerry to finish this download.');
  const content = result.input_message_content as { message_text: string; link_preview_options: { url: string } };

  assert.equal(result.type, 'article');
  assert.equal(result.description, 'Open FeedBerry to finish this download.');
  assert.equal(content.message_text, 'https://instagram.com/p/C1');
  assert.equal(content.link_preview_options.url, 'https://instagram.com/p/C1');
});

test('inline uploads: skip missing/oversized files, keep 10 and move big photos to documents', () => {
  const file = (path: string, kind: MediaFile['kind'], size: number): MediaFile => ({ path, kind, size });
  const files: MediaFile[] = [
    file('ok.jpg', 'photo', 1024),
    file('big.jpg', 'photo', 11 * 1024 * 1024),
    file('', 'video', 1024),
    file('huge.mp4', 'video', 51 * 1024 * 1024),
    ...Array.from({ length: 10 }, (_, index) => file(`p${index}.jpg`, 'photo', 1024)),
  ];
  const uploads = inlineUploads(files);

  assert.equal(uploads.length, 10, 'capped at the album/batch size');
  assert.deepEqual(uploads[0], { path: 'ok.jpg', kind: 'photo' });
  assert.deepEqual(uploads[1], { path: 'big.jpg', kind: 'document' });
  assert.ok(!uploads.some((upload) => upload.path === '' || upload.path === 'huge.mp4'));
});
