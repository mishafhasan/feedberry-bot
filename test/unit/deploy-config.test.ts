/**
 * ADR-030: the bot's media extractor signs in with the operator's Instagram session. Compose blanks
 * the credentials that belong only to the RSSHub sidecar, and blanking this one silently turned every
 * Instagram Reel into its thumbnail (or into text) — measured on two reported posts, 2026-11-30.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8');

test('deploy: the bot keeps the Instagram session its extractor needs', () => {
  assert.doesNotMatch(compose, /^\s*INSTAGRAM_COOKIE:\s*""\s*$/m, 'a blank here walls the extractor');
});

test('deploy: the Facebook cookie still belongs to the RSSHub sidecar alone (ADR-006)', () => {
  assert.match(compose, /^\s*FACEBOOK_COOKIE:\s*""\s*$/m);
});