import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { acknowledgePart, completeParts, digestParts, stageParts } from '../../src/digest/outbox.ts';
import { openDb } from '../../src/db/index.ts';

test('confirmed parts survive reopening the database and only a complete run commits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'feedberry-outbox-'));
  const file = join(dir, 'bot.db');
  let db = openDb(file);
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('INSERT INTO digests(id, user_id, chat_id, enabled, window_end) VALUES (1, 1, 1, 1, 42)');
    await stageParts(db, file, 1, 42, [{ kind: 'text', text: 'one' }, { kind: 'text', text: 'two' }]);
    acknowledgePart(db, 1, 42, 1, [99]);
    assert.equal(await completeParts(db, file, 1, 42), false);
    db.close();
    db = openDb(file);
    assert.deepEqual(digestParts(db, 1, 42).filter((part) => part.message_ids === null).map((part) => part.part), [2]);
    acknowledgePart(db, 1, 42, 2, [100]);
    assert.equal(await completeParts(db, file, 1, 42), true);
    assert.equal(await completeParts(db, file, 1, 42), false);
    assert.equal(db.prepare('SELECT last_window_end FROM digests WHERE id = 1').get()?.last_window_end, 42);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
