import { log } from '../obs/log.ts';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { tx, type Db } from '../db/index.ts';
import { commitDigestWindow } from '../db/repos/digests.ts';
import type { MessagePlan } from '../render/message-plan.ts';

export interface DigestPart {
  part: number;
  plan: string;
  message_ids: string | null;
  sending_at: number | null;
}

export function digestParts(db: Db, id: number, window: number): DigestPart[] {
  return db.prepare('SELECT part, plan, message_ids, sending_at FROM digest_parts WHERE digest_id = ? AND window_end = ? ORDER BY part')
    .all(id, window) as unknown as DigestPart[];
}

function assetDir(dbPath: string, id: number, window: number): string {
  return join(dirname(dbPath), 'digest-assets', String(id), String(window));
}

export function withoutMedia(plan: Extract<MessagePlan, { kind: 'rich' }>): MessagePlan {
  return {
    ...plan,
    html: plan.html.replace(/<tg-slideshow>[\s\S]*?<\/tg-slideshow>|<img src="tg:\/\/photo\?id=[^"]+"\/>|<audio src="tg:\/\/audio\?id=[^"]+"><\/audio>(?:<p><i>[^<]*<\/i><\/p>)?/g, ''),
    media: [],
  };
}

export async function readPart(part: DigestPart): Promise<MessagePlan> {
  const plan = JSON.parse(part.plan) as MessagePlan;
  if (plan.kind !== 'rich' || plan.media.length === 0) return plan;
  for (const item of plan.media) {
    const available = await stat(item.file).then((info) => info.isFile() && info.size > 0, () => false);
    if (!available) return withoutMedia(plan);
  }
  return plan;
}

export async function stageParts(db: Db, dbPath: string, id: number, window: number, plans: MessagePlan[]): Promise<void> {
  const directory = assetDir(dbPath, id, window);
  const staged: Array<{ plan: MessagePlan; bytes: number }> = [];
  const { bytes: activeBytes } = db.prepare('SELECT COALESCE(SUM(asset_bytes), 0) AS bytes FROM digest_parts').get() as { bytes: number };
  let runBytes = 0;
  for (const [index, plan] of plans.entries()) {
    if (plan.kind !== 'rich' || plan.media.length === 0) {
      staged.push({ plan: plan.kind === 'rich' ? { ...plan, preservePlainLinks: true } : plan, bytes: 0 });
      continue;
    }
    let mediaFailed = false;
    const initialBytes = runBytes;
    const media = [];
    for (const [slot, entry] of plan.media.entries()) {
      const extension = extname(entry.file).toLowerCase();
      const suffix = /^(?:\.jpg|\.jpeg|\.png|\.webp|\.mp3)$/.test(extension)
        ? extension : entry.kind === 'audio' ? '.mp3' : '.jpg';
      const file = join(directory, `${index}-${slot}${suffix}`);
      try {
        const info = await stat(entry.file);
        if (runBytes + info.size > 128 * 1024 * 1024 || activeBytes + runBytes + info.size > 512 * 1024 * 1024) throw new Error('digest asset limit');
        await mkdir(directory, { recursive: true });
        await copyFile(entry.file, file + '.tmp');
        await rename(file + '.tmp', file);
        runBytes += info.size;
      } catch {
        mediaFailed = true;
        break;
      }
      media.push({ ...entry, file });
    }
    staged.push({ plan: mediaFailed ? withoutMedia({ ...plan, preservePlainLinks: true }) : { ...plan, media, preservePlainLinks: true }, bytes: runBytes - initialBytes });
  }
  tx(db, () => {
    const insert = db.prepare('INSERT INTO digest_parts(digest_id, window_end, part, plan, asset_bytes) VALUES (?, ?, ?, ?, ?)');
    for (const [index, part] of staged.entries()) insert.run(id, window, index + 1, JSON.stringify(part.plan), part.bytes);
  });
}

export function acknowledgePart(db: Db, id: number, window: number, part: number, ids: number[]): void {
  if (ids.length === 0) throw new Error('digest part returned no acknowledgement');
  db.prepare('UPDATE digest_parts SET message_ids = ? WHERE digest_id = ? AND window_end = ? AND part = ?')
    .run(JSON.stringify(ids), id, window, part);
}

export async function completeParts(db: Db, dbPath: string, id: number, window: number, jobId?: number): Promise<boolean> {
  const committed = tx(db, () => {
    const parts = digestParts(db, id, window);
    const owner = db.prepare('SELECT id FROM digests WHERE id = ? AND enabled = 1 AND window_end = ?').get(id, window);
    if (!owner || parts.length === 0 || parts.some((part) => part.message_ids === null)) return false;
    commitDigestWindow(db, id, window);
    if (jobId !== undefined) db.prepare("UPDATE jobs SET state = 'done', last_error = NULL WHERE id = ? AND kind = 'digest' AND target_id = ?")
      .run(jobId, id);
    db.prepare('DELETE FROM digest_run_budget WHERE digest_id = ? AND window_end = ?').run(id, window);
    db.prepare('DELETE FROM digest_parts WHERE digest_id = ? AND window_end = ?').run(id, window);
    return true;
  });
  if (committed) {
    await rm(assetDir(dbPath, id, window), { recursive: true, force: true }).catch(() => {
      log('warn', 'digest_assets_cleanup_failed', { digest: id, window });
    });
  }
  return committed;
}



export async function expireDigestParts(db: Db, dbPath: string, now: number): Promise<void> {
  const cutoff = now - 86_400_000;
  const expired = db.prepare(`SELECT DISTINCT digest_id, window_end FROM digest_parts
    WHERE window_end <= ? OR NOT EXISTS (SELECT 1 FROM digests d
      WHERE d.id = digest_parts.digest_id AND d.enabled = 1 AND d.window_end = digest_parts.window_end)`)
    .all(cutoff) as Array<{ digest_id: number; window_end: number }>;
  for (const part of expired) {
    await rm(assetDir(dbPath, part.digest_id, part.window_end), { recursive: true, force: true });
    db.prepare('DELETE FROM digest_parts WHERE digest_id = ? AND window_end = ?').run(part.digest_id, part.window_end);
  }
  db.prepare('DELETE FROM digest_run_budget WHERE window_end <= ?').run(cutoff);
  db.prepare('DELETE FROM gemini_requests WHERE at < ?').run(now - 30 * 86_400_000);
  await removeOrphanAssets(db, dbPath, cutoff);
}

async function removeOrphanAssets(db: Db, dbPath: string, cutoff: number): Promise<void> {
  const root = join(dirname(dbPath), 'digest-assets');
  const directories = async (path: string) => {
    try {
      return (await readdir(path, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  };
  const live = db.prepare(`SELECT 1 FROM digests d
    WHERE d.id = ? AND d.enabled = 1 AND d.window_end = ?`);
  for (const digest of await directories(root)) {
    for (const window of await directories(join(root, digest.name))) {
      const id = Number(digest.name);
      const end = Number(window.name);
      if (!Number.isSafeInteger(id) || !Number.isSafeInteger(end) || end > cutoff || live.get(id, end)) continue;
      await rm(join(root, digest.name, window.name), { recursive: true, force: true });
    }
  }
}
