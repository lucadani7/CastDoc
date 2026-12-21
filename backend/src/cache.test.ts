import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { Cache, type CachePolicy } from './cache.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const loose: CachePolicy = { maxBytes: 1e12, maxAgeMs: 1e12, graceMs: 1e12 };

let root: string;
let counter = 0;
let dir: string;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'castdoc-cache-test-'));
});
after(() => rm(root, { recursive: true, force: true }));
afterEach(() => undefined);

/** Stores an entry of `bytes` bytes whose last use was `ageMs` ago. Uses a policy that never evicts. */
async function seed(name: string, bytes: number, ageMs: number) {
  const source = path.join(root, `src-${counter++}`);
  await writeFile(source, 'x'.repeat(bytes));
  const cache = new Cache(dir, loose);
  const key = Cache.key(name, `sha-${name}`, 'a', 'b');
  const hit = await cache.put(
    { key, filename: name, from: 'a', to: 'b', sha256: `sha-${name}` },
    source,
  );
  await cache.idle();
  const entryDir = path.dirname(hit.filePath);
  const when = new Date(Date.now() - ageMs);
  await utimes(entryDir, when, when);
  return { key, entryDir, sha256: `sha-${name}` };
}

async function exists(p: string) {
  return stat(p).then(
    () => true,
    () => false,
  );
}

describe('Cache policy', () => {
  // every test gets its own empty cache directory
  const fresh = async () => {
    dir = path.join(root, `cache-${counter++}`);
    await mkdir(dir, { recursive: true });
  };

  it('expires entries not used for longer than maxAge, keeps recent ones', async () => {
    await fresh();
    const old = await seed('old', 100, 2 * HOUR);
    const recent = await seed('recent', 100, 10 * MIN);

    const result = await new Cache(dir, { maxBytes: 1e9, maxAgeMs: HOUR, graceMs: 1000 }).sweep();

    assert.equal(result.expired, 1);
    assert.equal(await exists(old.entryDir), false);
    assert.equal(await exists(recent.entryDir), true);
    assert.equal(result.entries, 1);
    assert.equal(result.bytes, 100);
  });

  it('evicts least recently used entries first when over the size limit', async () => {
    await fresh();
    const oldest = await seed('oldest', 400, 30 * MIN);
    const middle = await seed('middle', 400, 20 * MIN);
    const newest = await seed('newest', 400, 10 * MIN);

    // 1200 bytes stored, limit 900: evicting the oldest (400) brings it to 800
    const result = await new Cache(dir, {
      maxBytes: 900,
      maxAgeMs: 24 * HOUR,
      graceMs: 1000,
    }).sweep();

    assert.equal(result.evicted, 1);
    assert.equal(result.freedBytes, 400);
    assert.equal(await exists(oldest.entryDir), false);
    assert.equal(await exists(middle.entryDir), true);
    assert.equal(await exists(newest.entryDir), true);
    assert.equal(result.bytes, 800);
  });

  it('keeps evicting until the cache fits', async () => {
    await fresh();
    const a = await seed('a', 400, 30 * MIN);
    const b = await seed('b', 400, 20 * MIN);
    const c = await seed('c', 400, 10 * MIN);

    const result = await new Cache(dir, {
      maxBytes: 500,
      maxAgeMs: 24 * HOUR,
      graceMs: 1000,
    }).sweep();

    assert.equal(result.evicted, 2);
    assert.equal(await exists(a.entryDir), false);
    assert.equal(await exists(b.entryDir), false);
    assert.equal(await exists(c.entryDir), true);
  });

  it('never removes entries used within the grace period, even when over the limit', async () => {
    await fresh();
    const fresh1 = await seed('fresh1', 400, 5 * 1000);
    const fresh2 = await seed('fresh2', 400, 2 * 1000);

    const result = await new Cache(dir, { maxBytes: 100, maxAgeMs: HOUR, graceMs: MIN }).sweep();

    assert.equal(result.evicted, 0);
    assert.equal(await exists(fresh1.entryDir), true);
    assert.equal(await exists(fresh2.entryDir), true);
  });

  it('a cache hit counts as use: it moves the entry to the back of the eviction queue', async () => {
    await fresh();
    const hot = await seed('hot', 400, 40 * MIN); // oldest, but about to be used
    const cold = await seed('cold', 400, 30 * MIN);

    assert.ok(await new Cache(dir, loose).get(hot.key, hot.sha256));

    await new Cache(dir, { maxBytes: 500, maxAgeMs: 24 * HOUR, graceMs: 1000 }).sweep();

    assert.equal(await exists(hot.entryDir), true);
    assert.equal(await exists(cold.entryDir), false);
  });

  it('removes corrupted entries and stale temporary directories, keeps fresh temporary ones', async () => {
    await fresh();
    const corrupted = await seed('corrupted', 100, 10 * MIN);
    await rm(path.join(corrupted.entryDir, 'result'));
    // deleting a file inside the entry refreshed its mtime: make it look unused again
    const tenMinAgo = new Date(Date.now() - 10 * MIN);
    await utimes(corrupted.entryDir, tenMinAgo, tenMinAgo);

    const shard = path.join(dir, 'zz');
    const staleTmp = path.join(shard, 'abc.tmp-1');
    const freshTmp = path.join(shard, 'abc.tmp-2');
    await mkdir(staleTmp, { recursive: true });
    await mkdir(freshTmp, { recursive: true });
    const longAgo = new Date(Date.now() - 3 * HOUR);
    await utimes(staleTmp, longAgo, longAgo);

    await new Cache(dir, { maxBytes: 1e9, maxAgeMs: 24 * HOUR, graceMs: 1000 }).sweep();

    assert.equal(await exists(corrupted.entryDir), false);
    assert.equal(await exists(staleTmp), false);
    assert.equal(await exists(freshTmp), true);
  });

  it('a put triggers a sweep, so the limit is enforced without waiting for the timer', async () => {
    await fresh();
    const old = await seed('old', 400, 30 * MIN);

    const source = path.join(root, `src-${counter++}`);
    await writeFile(source, 'y'.repeat(400));
    const cache = new Cache(dir, { maxBytes: 500, maxAgeMs: 24 * HOUR, graceMs: 1000 });
    await cache.put(
      { key: 'k'.repeat(64), filename: 'n', from: 'a', to: 'b', sha256: 's' },
      source,
    );
    await cache.idle();

    assert.equal(await exists(old.entryDir), false);
    assert.equal((await cache.stats()).entries, 1);
  });

  it('copes with a cache directory that does not exist yet', async () => {
    const missing = new Cache(path.join(root, 'never-created'), loose);
    assert.deepEqual(await missing.stats(), { entries: 0, bytes: 0 });
    assert.equal((await missing.sweep()).entries, 0);
    assert.deepEqual(await readdir(root).then((names) => names.includes('never-created')), false);
  });
});
