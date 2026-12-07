/**
 * ADR-029's message, offline: the English and Tamil layouts, the slideshow shapes, the trust boundary
 * (model output is escaped, never markup) and the three split budgets.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_PART_BYTES, MAX_PART_HTML, MAX_PART_MEDIA, MAX_PART_CHARS, overBudget, renderDigest, visibleChars, type RenderInput } from '../../src/digest/render.ts';
import type { DigestItem } from '../../src/digest/summarise.ts';

const item = (over: Partial<DigestItem> = {}): DigestItem => ({
  postId: 1,
  headline: 'A quiet headline',
  originalTitle: null,
  description: 'Two sentences about what happened.',
  points: ['first fact', 'second fact'],
  images: [],
  link: 'https://telegra.ph/Post-11-16',
  url: 'https://blog.test/post',
  publishedAt: Date.UTC(2026, 10, 16, 4, 40),
  sourceTitle: 'Blog',
  ...over,
});

const input = (over: Partial<RenderInput> = {}): RenderInput => ({
  lang: 'en',
  date: 'Mon, 16 Nov 2026',
  tz: 'UTC',
  sourceCount: 1,
  items: [item()],
  extra: [],
  postCount: 1,
  audio: null,
  ...over,
});

const htmlOf = (plans: ReturnType<typeof renderDigest>, index = 0): string => {
  const plan = plans[index];
  assert.equal(plan?.kind, 'rich');
  return plan?.kind === 'rich' ? plan.html : '';
};

test('digest: the English layout carries every block in order', () => {
  const plans = renderDigest(input({ audio: { file: '/tmp/a.mp3', seconds: 372 } }));
  assert.equal(plans.length, 1);
  const html = htmlOf(plans);

  assert.match(html, /^<h2>🫐 Daily Digest<\/h2>/);
  assert.match(html, /📅 Mon, 16 Nov 2026 · 🗞 1 posts · 1 sources/);
  assert.match(html, /<audio src="tg:\/\/audio\?id=overview"><\/audio>/);
  assert.match(html, /🎧 Audio overview · 6 min/);
  assert.match(html, /<h3>1\. A quiet headline<\/h3>/);
  assert.match(html, /\| RSS<\/h5>/);
  assert.match(html, /⏱️ <b>Time<\/b>: Nov 16 04:40 AM/);
  assert.match(html, /Two sentences about what happened\./);
  assert.match(html, /🔑 Key points<\/b><\/p><ul><li>first fact<\/li><li>second fact<\/li><\/ul>/);
  assert.match(html, /<a href="https:\/\/telegra\.ph\/Post-11-16">📖 Read full article<\/a>/);
  assert.doesNotMatch(html, />https:\/\/telegra\.ph\/Post-11-16</, 'the raw URL is never the visible label');
  assert.match(html, /<footer><b><i>By FeedBerry Bot<\/i><\/b><\/footer>/);
  assert.doesNotMatch(html, /<p><i>A quiet headline<\/i><\/p>/, 'the original title is Tamil-only');
  const plan = plans[0];
  assert.deepEqual(plan?.kind === 'rich' ? plan.media : [], [{ id: 'overview', file: '/tmp/a.mp3', kind: 'audio' }]);
});

test('digest: an item time follows the digest owner’s zone, not UTC', () => {
  // The window is a pair of instants, but the reader reads a wall clock: one post, two owners' zones.
  const at = Date.UTC(2026, 10, 16, 4, 40);
  const itemHtml = (tz: string): string => htmlOf(renderDigest(input({ tz, items: [item({ publishedAt: at })] })));

  assert.match(itemHtml('Asia/Colombo'), /⏱️ <b>Time<\/b>: Nov 16 10:10 AM/);
  assert.match(itemHtml('America/New_York'), /⏱️ <b>Time<\/b>: Nov 15 11:40 PM/, 'the reader’s day, not UTC’s');
});

test('digest: Tamil translates the content but keeps every label in English', () => {
  const html = htmlOf(
    renderDigest(
      input({
        lang: 'ta',
        items: [item({ headline: 'புதிய GPU திட்டம்', originalTitle: 'A new GPU plan' })],
        date: 'Mon, 16 Nov 2026',
      }),
    ),
  );
  assert.match(html, /^<h2>🫐 Daily Digest<\/h2>/);
  assert.match(html, /📅 Mon, 16 Nov 2026 · 🗞 1 posts · 1 sources/);
  assert.match(html, /<h3>1\. புதிய GPU திட்டம்<\/h3>/, 'the headline itself is Tamil');
  assert.match(html, /<p><i>A new GPU plan<\/i><\/p>/);
  assert.match(html, /🔑 Key points/);
  assert.match(html, /📖 Read full article/);
  assert.match(html, /<footer><b><i>By FeedBerry Bot<\/i><\/b><\/footer>/);
  assert.doesNotMatch(html, /முக்கிய குறிப்புகள்|முழு கட்டுரையைப் படிக்க/);
});

test('digest: one image is a bare img, three ride in a slideshow, a fourth is dropped', () => {
  const none = htmlOf(renderDigest(input()));
  assert.doesNotMatch(none, /<img src/);

  const one = htmlOf(renderDigest(input({ items: [item({ images: ['/a.jpg'] })] })));
  assert.match(one, /<img src="tg:\/\/photo\?id=i1m0"\/>/);
  assert.doesNotMatch(one, /tg-slideshow/);

  const three = htmlOf(renderDigest(input({ items: [item({ images: ['/a.jpg', '/b.jpg', '/c.jpg', '/d.jpg'] })] })));
  assert.match(three, /<tg-slideshow><img src="tg:\/\/photo\?id=i1m0"\/><img src="tg:\/\/photo\?id=i1m1"\/><img src="tg:\/\/photo\?id=i1m2"\/><\/tg-slideshow>/);
  assert.equal(three.match(/<img /g)?.length, 3, 'the renderer keeps its own three-image ceiling');
});

test('digest: model output is text, never markup — only our Telegraph link is an anchor', () => {
  const html = htmlOf(
    renderDigest(
      input({
        items: [
          item({
            headline: 'A <b>bold</b> claim & "quotes"',
            description: '<a href="https://evil.test">click</a>',
            points: ['5 < 6 & 7 > 6'],
            link: 'https://telegra.ph/Post',
            url: null,
          }),
        ],
      }),
    ),
  );
  assert.match(html, /A &lt;b&gt;bold&lt;\/b&gt; claim &amp; "quotes"/);
  assert.match(html, /&lt;a href="https:\/\/evil\.test"&gt;click&lt;\/a&gt;/);
  assert.doesNotMatch(html, /<a href="https:\/\/evil/, 'the escaped text is not an anchor');
  assert.match(html, /5 &lt; 6 &amp; 7 &gt; 6/);
  assert.equal(html.match(/<a href=/g)?.length, 1, 'only the read-full link');
});

test('digest: no audio prints the unavailable line, not a player', () => {
  const html = htmlOf(renderDigest(input({ audio: null })));
  assert.doesNotMatch(html, /tg:\/\/audio/);
  assert.match(html, /🎧 Audio unavailable today/);
});

test('digest: an empty window is one message and no audio line', () => {
  const plans = renderDigest(input({ items: [], audio: null, postCount: 0, sourceCount: 0 }));
  assert.equal(plans.length, 1);
  const html = htmlOf(plans);
  assert.match(html, /Daily Digest/);
  assert.match(html, /No new posts from your digest sources in the last 24 hours\./);
  assert.doesNotMatch(html, /Audio unavailable/);
  assert.doesNotMatch(html, /<footer>/);
});

test('digest: the media budget splits the message and only Part 1 carries the player', () => {
  const items = Array.from({ length: 20 }, (_, index) => item({ postId: index + 1, images: ['/a.jpg', '/b.jpg', '/c.jpg'] }));
  const plans = renderDigest(input({ items, postCount: items.length, audio: { file: '/tmp/a.mp3', seconds: 60 } }));
  assert.ok(plans.length > 1, 'sixty photos cannot ride in one message');

  const first = plans[0];
  const media = first?.kind === 'rich' ? first.media : [];
  assert.equal(media.length, MAX_PART_MEDIA, '48 photos plus the audio fill Part 1 to 49');
  assert.equal(media.filter((entry) => entry.kind === 'audio').length, 1);

  const rest = plans.slice(1).flatMap((plan) => (plan.kind === 'rich' ? plan.media : []));
  assert.equal(rest.filter((entry) => entry.kind === 'audio').length, 0, 'the player is Part 1 only');
  assert.equal(htmlOf(plans, 1).match(/<h3>/)?.[0] !== undefined, true);
  assert.match(htmlOf(plans, 1), /<h3>17\. /, 'numbering continues across parts');
  assert.match(htmlOf(plans, 1), /Part 2\/2/);
  assert.doesNotMatch(htmlOf(plans, 0), /<footer>/);
  assert.match(htmlOf(plans, plans.length - 1), /<footer>/);
});

test('digest: the text and block budgets split at whole item boundaries', () => {
  // 20 items of ~2 100 visible characters: the split has to fall between two items, never inside one.
  const long = Array.from({ length: 20 }, (_, index) =>
    item({ postId: index + 1, headline: `Headline ${String(index + 1).padStart(2, '0')}`, description: `Body ${String(index + 1).padStart(2, '0')} ${'x'.repeat(2000)}` }),
  );
  const byText = renderDigest(input({ items: long, postCount: long.length }));
  const parts = byText.map((plan) => (plan.kind === 'rich' ? plan.html : ''));
  assert.ok(byText.length > 1);

  const holders = (needle: string): number => parts.filter((part) => part.includes(needle)).length;
  for (const story of long) {
    assert.equal(holders(story.headline), 1, `${story.headline} appears in exactly one part`);
    assert.equal(holders(story.description), 1, 'and so does the body that belongs to it');
  }
  for (const [index, part] of parts.entries()) {
    assert.equal(overBudget(part), false, `part ${index + 1} stays inside every budget`);
    // A block cut across two parts leaves a segment without its closing heading and rule.
    for (const segment of part.split('<h3>').slice(1)) assert.ok(segment.includes('</h3>') && segment.includes('<hr/>'), `part ${index + 1} cuts only between items`);
  }

  const many = Array.from({ length: 40 }, (_, index) => item({ postId: index + 1, points: ['a', 'b', 'c', 'd', 'e', 'f'] }));
  const byBlocks = renderDigest(input({ items: many, postCount: many.length }));
  assert.ok(byBlocks.length > 1, 'forty items with six points each pass the 480-block cap');
  const firstItems = (htmlOf(byBlocks).match(/<h3>/g) ?? []).length;
  assert.ok(firstItems <= 33, `Part 1 holds ${firstItems} items, each about 14 blocks`);
});

test('digest: a 400-story "Also today" list is split and no story is lost', () => {
  // The one piece whose size the clamps do not bound: the list that used to ride in a single part.
  const extra = Array.from({ length: 400 }, (_, index) => ({ headline: `Story ${index + 1} ${'x'.repeat(100)}`, url: 'https://telegra.ph/Overflow-11-22' }));
  const plans = renderDigest(input({ postCount: 401, extra }));
  const html = plans.map((plan) => (plan.kind === 'rich' ? plan.html : '')).join('');

  assert.ok(plans.length > 1, 'the list alone cannot fit one part');
  assert.equal(html.match(/Story \d+ /g)?.length, 400, 'every story is still in the message');
  for (const plan of plans) {
    const part = plan.kind === 'rich' ? plan.html : '';
    assert.ok(visibleChars(part) <= MAX_PART_CHARS, 'and no part needs to be refused');
  }
});

test('digest: Tamil parts stay under the 32 768-byte text cap, which Telegram truncates at', () => {
  // Telegram accepts a larger part and silently drops the tail past 32 768 UTF-8 bytes of text, so a
  // fifth of a maximal Tamil digest used to arrive as a message cut mid-sentence (ADR-037).
  const items = Array.from({ length: 20 }, (_, index) =>
    item({
      postId: index + 1,
      headline: 'த'.repeat(110),
      originalTitle: 'An original English page title',
      description: 'ட'.repeat(580),
      points: Array.from({ length: 6 }, () => 'க'.repeat(230)),
    }),
  );
  const plans = renderDigest(input({ lang: 'ta', items, postCount: items.length }));

  assert.ok(plans.length >= 2, 'twenty maximal stories cannot ride in one part');
  for (const plan of plans) {
    const part = plan.kind === 'rich' ? plan.html : '';
    assert.ok(visibleChars(part) <= MAX_PART_CHARS, 'the character budget holds');
    assert.ok(part.length <= MAX_PART_HTML, 'and the source-length budget');
    // The API figure itself, not the budget that is being pinned: a reverted constant still has to fail here.
    assert.ok(Buffer.byteLength(part, 'utf8') < 32_768, 'no part reaches the point where Telegram drops its tail');
  }
  assert.ok(MAX_PART_BYTES < 32_768, 'and the budget that produces them sits under that point');
  const bytes = plans.map((plan) => Buffer.byteLength(plan.kind === 'rich' ? plan.html : '', 'utf8'));
  assert.ok(Math.max(...bytes) > 24_000, 'a Tamil part still carries tens of kilobytes of UTF-8');
});

test('digest: the worst single story the clamps allow still fits one part', () => {
  // `pack` can only close a part between pieces, so one item over a budget fails the whole digest.
  // `&` is what used to do it: it costs five characters in the payload, so 1 989 raw characters of
  // href weigh 9 850 bytes each, and a story carries two of them.
  const huge = `https://blog.test/?${'&'.repeat(1_970)}`;
  const amp = (n: number): string => '&'.repeat(n);
  const plans = renderDigest(
    input({ lang: 'ta', items: [item({ headline: amp(120), originalTitle: amp(400), description: amp(600), points: Array.from({ length: 6 }, () => amp(240)), link: huge, url: huge, sourceTitle: amp(200) })] }),
  );

  assert.equal(plans.length, 1);
  for (const plan of plans) assert.equal(overBudget(plan.kind === 'rich' ? plan.html : ''), false, 'one story never makes a part the guard must refuse');
});

test('digest: a Tamil digest that fits the text budget but not the payload ceiling is split', () => {
  // The live shape: 20 summaries and 60 "Also today" links weigh 77 186 bytes in 24 533 characters,
  // so a character budget alone lets Telegram refuse the whole digest as one message (ADR-034).
  const items = Array.from({ length: 20 }, (_, index) =>
    item({ postId: index + 1, headline: `செய்தி ${index + 1} ${'த'.repeat(80)}`, description: 'ட'.repeat(300), points: Array.from({ length: 3 }, () => 'க'.repeat(150)) }),
  );
  const extra = Array.from({ length: 60 }, (_, index) => ({ headline: `கூடுதல் ${index + 1} ${'த'.repeat(80)}`, url: 'https://telegra.ph/Tamilwin-11-22' }));
  const plans = renderDigest(input({ lang: 'ta', items, postCount: 80, extra }));
  const html = plans.map((plan) => (plan.kind === 'rich' ? plan.html : ''));

  assert.ok(plans.length > 1, 'the digest that used to ride in one refused message is split');
  for (const part of html) {
    assert.ok(visibleChars(part) <= MAX_PART_CHARS, 'the character budget still holds');
    assert.ok(part.length <= MAX_PART_HTML, 'and so does the source-length budget');
    assert.ok(Buffer.byteLength(part, 'utf8') <= MAX_PART_BYTES, 'and so does the measured payload ceiling');
  }
  const all = html.join('');
  for (const story of items) assert.ok(all.includes(story.headline), `no summary is lost: ${story.headline}`);
  assert.equal(all.match(/<li><a href=/g)?.length, 60, 'and every "Also today" story is still there');
});

test('digest: the live shape loses nothing — every summary and link lands in exactly one part', () => {
  // 20 Tamil summaries + 60 "Also today" links, the shape the live digest reported short.
  const items = Array.from({ length: 20 }, (_, index) =>
    item({
      postId: index + 1,
      headline: `தலைப்பு ${index + 1} ${'த'.repeat(80)}`,
      description: `விவரம் ${index + 1} ${'ட'.repeat(290)}`,
      points: Array.from({ length: 3 }, (_, point) => `புள்ளி ${index + 1}.${point + 1} ${'க'.repeat(140)}`),
      link: `https://telegra.ph/Story-${index + 1}`,
      url: `https://tamilwin.test/post-${index + 1}`,
    }),
  );
  const extra = Array.from({ length: 60 }, (_, index) => ({ headline: `கூடுதல் ${index + 1} ${'த'.repeat(80)}`, url: `https://telegra.ph/Overflow-${index + 1}` }));
  const plans = renderDigest(input({ lang: 'ta', items, extra, postCount: 80 }));
  const parts = plans.map((plan) => (plan.kind === 'rich' ? plan.html : ''));

  const holders = (needle: string): number => parts.filter((part) => part.includes(needle)).length;
  const lost: string[] = [];
  for (const story of items) {
    for (const text of [story.headline, story.description, ...story.points]) if (holders(text) !== 1) lost.push(text.slice(0, 20));
  }
  for (const story of extra) if (holders(story.headline) !== 1) lost.push(story.headline.slice(0, 20));

  assert.deepEqual(lost, [], 'every headline, description, key point and overflow link appears exactly once');
  assert.ok(plans.length > 1, 'the live shape cannot ride in one message');
  for (const [index, part] of parts.entries()) {
    assert.equal(overBudget(part), false, `part ${index + 1} would not be refused for its size`);
    // A block cut across two parts leaves a segment without its closing heading and rule.
    for (const segment of part.split('<h3>').slice(1)) assert.ok(segment.includes('</h3>') && segment.includes('<hr/>'), `part ${index + 1} holds whole item blocks only`);
    assert.equal((part.match(/<ul>/g) ?? []).length, (part.match(/<\/ul>/g) ?? []).length, `part ${index + 1} holds whole lists only`);
  }
});

test('digest: an unopenably long link is dropped, never allowed to break its part', () => {
  // The one input no clamp reached: a feed URL long enough to make a piece past every budget.
  const huge = `https://telegra.ph/${'x'.repeat(5_000)}`;
  const plans = renderDigest(input({ items: [item({ link: huge, url: huge })], extra: [{ headline: 'Older story', url: huge }] }));
  const html = htmlOf(plans);

  assert.match(html, /A quiet headline/, 'the story itself still ships');
  assert.match(html, /2\. Older story/, 'and the overflow headline ships as a plain label');
  assert.ok(html.length < 4_000, 'the 5 000-character URL never reached the part');
  for (const plan of plans) assert.equal(overBudget(plan.kind === 'rich' ? plan.html : ''), false);
});

test('digest: posts past the cap are numbered headline links under "Also today"', () => {
  const html = htmlOf(
    renderDigest(
      input({
        postCount: 2,
        extra: [{ headline: 'Older story', url: 'https://blog.test/older' }],
      }),
    ),
  );
  assert.match(html, /Also today<\/b><\/p><ul><li><a href="https:\/\/blog\.test\/older">2\. Older story<\/a><\/li><\/ul>/);
  assert.match(html, /<footer><b><i>By FeedBerry Bot<\/i><\/b><\/footer>/);
});
