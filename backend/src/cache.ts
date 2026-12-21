import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

export interface CacheMeta {
  key: string;
  filename: string;
  from: string;
  to: string;
  sha256: string;
  size: number;
  createdAt: string;
}

export interface CacheHit {
  meta: CacheMeta;
  filePath: string;
}

export interface CachePolicy {
  /** above this total size, least recently used entries are evicted */
  maxBytes: number;
  /** entries not used for longer than this expire */
  maxAgeMs: number;
  /** entries used more recently than this are never removed: they may be streaming to a client */
  graceMs: number;
}

export interface CacheStats {
  entries: number;
  bytes: number;
}

export interface SweepResult extends CacheStats {
  expired: number;
  evicted: number;
  freedBytes: number;
}

export interface CacheHooks {
  onSweep?(result: SweepResult): void;
  onError?(err: unknown): void;
}

interface Entry {
  dir: string;
  size: number;
  /** last use: the entry directory's mtime, refreshed on every hit */
  mtimeMs: number;
  /** false when meta or result is missing (a corrupted entry) */
  complete: boolean;
}

/** Leftover temporary directories from a crashed write are removed after this long. */
const STALE_TMP_MS = 60 * 60 * 1000;

/**
 * On-disk cache. The key combines the file name, the content hash and the type pair,
 * so the same content under another name or another target type is a separate entry.
 * Layout: <dir>/<first 2 chars of key>/<key>/{meta.json,result}
 *
 * Limits: entries expire after `maxAgeMs` without use, and when the total size exceeds
 * `maxBytes` the least recently used entries are evicted first. "Use" is tracked through
 * the entry directory's modification time.
 */
export class Cache {
  private sweeping: Promise<SweepResult> | null = null;

  constructor(
    private readonly dir: string,
    private readonly policy: CachePolicy,
    private readonly hooks: CacheHooks = {},
  ) {}

  static key(filename: string, sha256: string, from: string, to: string): string {
    return createHash('sha256').update([filename, sha256, from, to].join('\0')).digest('hex');
  }

  private entryDir(key: string): string {
    return path.join(this.dir, key.slice(0, 2), key);
  }

  async get(key: string, sha256: string): Promise<CacheHit | null> {
    const dir = this.entryDir(key);
    try {
      const meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8')) as CacheMeta;
      const filePath = path.join(dir, 'result');
      const { size } = await stat(filePath);
      // extra checks: content hash and integrity of the stored result
      if (meta.key !== key || meta.sha256 !== sha256 || meta.size !== size) return null;
      await this.touch(key);
      return { meta, filePath };
    } catch {
      return null;
    }
  }

  /** Marks an entry as just used, so it moves to the back of the eviction queue. */
  async touch(key: string): Promise<void> {
    const now = new Date();
    await utimes(this.entryDir(key), now, now).catch(() => undefined);
  }

  async put(meta: Omit<CacheMeta, 'size' | 'createdAt'>, sourcePath: string): Promise<CacheHit> {
    const finalDir = this.entryDir(meta.key);
    const tmpDir = `${finalDir}.tmp-${randomUUID()}`;
    await mkdir(tmpDir, { recursive: true });
    try {
      await copyFile(sourcePath, path.join(tmpDir, 'result'));
      const { size } = await stat(path.join(tmpDir, 'result'));
      const full: CacheMeta = { ...meta, size, createdAt: new Date().toISOString() };
      await writeFile(path.join(tmpDir, 'meta.json'), JSON.stringify(full, null, 2));
      await rm(finalDir, { recursive: true, force: true }); // replace a corrupted entry
      await rename(tmpDir, finalDir);
      this.sweepSoon();
      return { meta: full, filePath: path.join(finalDir, 'result') };
    } catch (err) {
      await rm(tmpDir, { recursive: true, force: true });
      throw err;
    }
  }

  async stats(): Promise<CacheStats> {
    const entries = (await this.scan(Date.now())).filter((e) => e.complete);
    return { entries: entries.length, bytes: entries.reduce((sum, e) => sum + e.size, 0) };
  }

  /**
   * Applies the policy: first drops expired entries, then, while the cache is over its
   * size limit, evicts the least recently used ones. Concurrent calls share one run.
   */
  sweep(now = Date.now()): Promise<SweepResult> {
    if (!this.sweeping) {
      this.sweeping = this.doSweep(now).finally(() => {
        this.sweeping = null;
      });
    }
    return this.sweeping;
  }

  /** Fire-and-forget sweep; results and errors go to the hooks. */
  sweepSoon(): void {
    this.sweep().then(
      (result) => this.hooks.onSweep?.(result),
      (err) => this.hooks.onError?.(err),
    );
  }

  /** Resolves once a running sweep (if any) has finished. */
  async idle(): Promise<void> {
    await this.sweeping?.catch(() => undefined);
  }

  private async doSweep(now: number): Promise<SweepResult> {
    const { graceMs, maxAgeMs, maxBytes } = this.policy;
    let expired = 0;
    let evicted = 0;
    let freedBytes = 0;

    const live: Entry[] = [];
    for (const entry of await this.scan(now)) {
      const age = now - entry.mtimeMs;
      if (age <= graceMs) {
        live.push(entry); // recently used or just written: never touch
      } else if (!entry.complete || age > maxAgeMs) {
        await rm(entry.dir, { recursive: true, force: true });
        expired++;
        freedBytes += entry.size;
      } else {
        live.push(entry);
      }
    }

    let bytes = live.reduce((sum, e) => sum + e.size, 0);
    const kept: Entry[] = [];
    for (const entry of live.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (bytes > maxBytes && now - entry.mtimeMs > graceMs) {
        await rm(entry.dir, { recursive: true, force: true });
        evicted++;
        freedBytes += entry.size;
        bytes -= entry.size;
      } else {
        kept.push(entry);
      }
    }

    return { expired, evicted, freedBytes, entries: kept.length, bytes };
  }

  private async scan(now: number): Promise<Entry[]> {
    const entries: Entry[] = [];
    const shards = await readdir(this.dir, { withFileTypes: true }).catch(() => []);
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(this.dir, shard.name);
      const items = await readdir(shardDir, { withFileTypes: true }).catch(() => []);
      for (const item of items) {
        if (!item.isDirectory()) continue;
        const dir = path.join(shardDir, item.name);
        try {
          const { mtimeMs } = await stat(dir);
          if (item.name.includes('.tmp-')) {
            if (now - mtimeMs > STALE_TMP_MS) await rm(dir, { recursive: true, force: true });
            continue;
          }
          const result = await stat(path.join(dir, 'result')).catch(() => null);
          const meta = await stat(path.join(dir, 'meta.json')).catch(() => null);
          entries.push({ dir, size: result?.size ?? 0, mtimeMs, complete: !!result && !!meta });
        } catch {
          // the entry vanished while scanning (evicted or replaced): skip it
        }
      }
    }
    return entries;
  }
}
