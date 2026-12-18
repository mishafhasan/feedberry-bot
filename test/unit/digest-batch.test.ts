import test from 'node:test';
import assert from 'node:assert/strict';
import { validateBatch } from '../../src/digest/batch.ts';

test('batch validation keeps valid IDs and rejects duplicates, unknown and off-language results', () => {
  const article = (id: string, headline = 'Title') => ({ id, headline, description: 'A complete description', key_points: [] });
  const result = validateBatch({ articles: [article('2'), article('1'), article('1'), article('99'), article('3', 'தமிழ்')] }, new Set(['1', '2', '3', '4']), 'en');
  assert.deepEqual([...result.keys()], ['2']);
});
