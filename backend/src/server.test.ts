import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { Cache } from './cache.js';
import type { Config } from './config.js';
import { buildServer } from './server.js';

// Fake cross-platform tool: writes the source content in uppercase.
const upper = [
  process.execPath,
  '-e',
  "const fs=require('node:fs');fs.writeFileSync(process.argv[2],fs.readFileSync(process.argv[1],'utf8').toUpperCase())",
  '{input}',
  '{output}',
];

// Fake slow tool: copies the source after a delay, to observe queued/converting states.
const nap = [
  process.execPath,
  '-e',
  "setTimeout(()=>require('node:fs').copyFileSync(process.argv[1],process.argv[2]),600)",
  '{input}',
  '{output}',
];

let app: FastifyInstance;
let cacheDir: string;

async function multipart(filename: string, content: string, from: string | undefined, to: string) {
  const fd = new FormData();
  if (from) fd.append('from', from);
  fd.append('to', to);
  fd.append('file', new Blob([content]), filename);
  const res = new Response(fd);
  return {
    payload: Buffer.from(await res.arrayBuffer()),
    headers: { 'content-type': res.headers.get('content-type') ?? 'multipart/form-data' },
  };
}

async function post(filename: string, content: string, from: string | undefined, to: string) {
  return app.inject({
    method: 'POST',
    url: '/api/convert',
    ...(await multipart(filename, content, from, to)),
  });
}

interface JobView {
  id: string;
  state: 'queued' | 'converting' | 'done' | 'failed';
  cached?: boolean;
  error?: string;
  details?: string;
  size?: number;
}

async function createJob(filename: string, content: string, from: string, to: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    ...(await multipart(filename, content, from, to)),
  });
  assert.equal(res.statusCode, 202, res.body);
  return res.json<{ id: string }>().id;
}

async function jobView(id: string) {
  return (await app.inject(`/api/jobs/${id}`)).json<JobView>();
}

/** Polls a job until `until` holds (or fails after 8 s). */
async function waitFor(id: string, until: (job: JobView) => boolean): Promise<JobView> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const job = await jobView(id);
    if (until(job)) return job;
    assert.ok(Date.now() < deadline, `timed out waiting for job ${id} (state: ${job.state})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('CastDoc API', () => {
  before(async () => {
    cacheDir = await mkdtemp(path.join(tmpdir(), 'castdoc-test-'));
    const config: Config = {
      server: {
        host: '127.0.0.1',
        port: 0,
        maxUploadMB: 1,
        maxConcurrentConversions: 1,
        jobRetentionMinutes: 15,
        corsOrigin: '*',
      },
      cache: { dir: cacheDir, maxSizeMB: 100, ttlHours: 24, sweepIntervalMinutes: 60 },
      conversions: [
        { from: 'txt', to: 'big', command: upper, timeoutSec: 10 },
        { from: 'txt', to: 'nap', command: nap, timeoutSec: 10 },
        {
          from: 'txt',
          to: 'fail',
          command: [process.execPath, '-e', 'process.exit(3)', '{input}', '{output}'],
          timeoutSec: 10,
        },
        {
          from: 'txt',
          to: 'slow',
          command: [process.execPath, '-e', 'setTimeout(()=>{},60000)', '{input}', '{output}'],
          timeoutSec: 0.3,
        },
        {
          from: 'txt',
          to: 'ghost',
          command: ['nonexistent-tool-xyz', '{input}', '{output}'],
          timeoutSec: 10,
        },
      ],
    };
    app = await buildServer(config, { logger: false });
  });
  after(async () => {
    await app.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  describe('synchronous /api/convert', () => {
    it('lists only conversions whose tool is installed', async () => {
      const res = await app.inject('/api/conversions');
      const pairs = res.json<{ from: string; to: string }[]>().map((c) => `${c.from}->${c.to}`);
      assert.ok(pairs.includes('txt->big'));
      assert.ok(!pairs.includes('txt->ghost'));
    });

    it('first request is a MISS, an identical second one is a HIT with the same result', async () => {
      const a = await post('nota.txt', 'salut', 'txt', 'big');
      assert.equal(a.statusCode, 200);
      assert.equal(a.headers['x-cache'], 'MISS');
      assert.equal(a.body, 'SALUT');
      assert.match(String(a.headers['content-disposition']), /nota\.big/);

      const b = await post('nota.txt', 'salut', 'txt', 'big');
      assert.equal(b.headers['x-cache'], 'HIT');
      assert.equal(b.body, 'SALUT');
    });

    it('same content under another name, or other content under the same name, is a MISS', async () => {
      assert.equal((await post('altul.txt', 'salut', 'txt', 'big')).headers['x-cache'], 'MISS');
      const changed = await post('nota.txt', 'salut2', 'txt', 'big');
      assert.equal(changed.headers['x-cache'], 'MISS');
      assert.equal(changed.body, 'SALUT2');
    });

    it('infers the source type from the extension when "from" is missing', async () => {
      const res = await post('fara.txt', 'x', undefined, 'big');
      assert.equal(res.statusCode, 200);
      assert.equal(res.body, 'X');
    });

    it('rejects unsupported conversions and a missing file', async () => {
      assert.equal((await post('a.txt', 'x', 'txt', 'zip')).statusCode, 400);
      const res = await app.inject({ method: 'POST', url: '/api/convert', payload: {} });
      assert.ok(res.statusCode >= 400 && res.statusCode < 500);
    });

    it('reports failure and timeout without caching anything', async () => {
      assert.equal((await post('a.txt', 'x', 'txt', 'fail')).statusCode, 422);
      assert.equal((await post('a.txt', 'x', 'txt', 'slow')).statusCode, 504);
      assert.equal((await post('a.txt', 'x', 'txt', 'fail')).headers['x-cache'], undefined);
    });

    it('rejects files over the limit (1 MB)', async () => {
      const res = await post('mare.txt', 'a'.repeat(2 * 1024 * 1024), 'txt', 'big');
      assert.equal(res.statusCode, 413);
    });
  });

  describe('asynchronous jobs', () => {
    it('creates a job that finishes, then serves the result (MISS, then HIT)', async () => {
      const id = await createJob('job1.txt', 'hello', 'txt', 'big');
      const done = await waitFor(id, (j) => j.state === 'done');
      assert.equal(done.cached, false);
      assert.equal(done.size, 5);

      const result = await app.inject(`/api/jobs/${id}/result`);
      assert.equal(result.statusCode, 200);
      assert.equal(result.body, 'HELLO');
      assert.equal(result.headers['x-cache'], 'MISS');
      assert.match(String(result.headers['content-disposition']), /job1\.big/);

      const again = await createJob('job1.txt', 'hello', 'txt', 'big');
      const cached = await waitFor(again, (j) => j.state === 'done');
      assert.equal(cached.cached, true);
      assert.equal((await app.inject(`/api/jobs/${again}/result`)).headers['x-cache'], 'HIT');
    });

    it('shows queued and converting states while the single slot is busy', async () => {
      const first = await createJob('q1.txt', 'one', 'txt', 'nap');
      const second = await createJob('q2.txt', 'two', 'txt', 'nap');

      await waitFor(first, (j) => j.state === 'converting');
      assert.equal((await jobView(second)).state, 'queued');
      assert.equal((await app.inject(`/api/jobs/${second}/result`)).statusCode, 409);

      await waitFor(first, (j) => j.state === 'done');
      await waitFor(second, (j) => j.state === 'converting' || j.state === 'done');
      const done = await waitFor(second, (j) => j.state === 'done');
      assert.equal(done.cached, false);
    });

    it('reports the status of several jobs in one request, leaving out unknown ids', async () => {
      const a = await createJob('batch-a.txt', 'a', 'txt', 'big');
      const b = await createJob('batch-b.txt', 'b', 'txt', 'big');
      await waitFor(a, (j) => j.state === 'done');
      await waitFor(b, (j) => j.state === 'done');

      const res = await app.inject(`/api/jobs?ids=${a},nope,${b}`);
      assert.equal(res.statusCode, 200);
      const views = res.json<JobView[]>();
      assert.deepEqual(views.map((v) => v.id).sort(), [a, b].sort());
      assert.ok(views.every((v) => v.state === 'done'));

      assert.deepEqual((await app.inject('/api/jobs')).json(), []);
    });

    it('reports a failed job with the tool error', async () => {
      const id = await createJob('f.txt', 'x', 'txt', 'fail');
      const job = await waitFor(id, (j) => j.state === 'failed');
      assert.match(job.error ?? '', /Conversion failed/);
      assert.equal((await app.inject(`/api/jobs/${id}/result`)).statusCode, 409);
    });

    it('rejects an unsupported conversion up front and unknown job ids', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        ...(await multipart('a.txt', 'x', 'txt', 'zip')),
      });
      assert.equal(res.statusCode, 400);
      assert.equal((await app.inject('/api/jobs/does-not-exist')).statusCode, 404);
      assert.equal((await app.inject('/api/jobs/does-not-exist/result')).statusCode, 404);
    });

    it('answers 410 when the cached result was evicted before download', async () => {
      const id = await createJob('gone.txt', 'bye', 'txt', 'big');
      await waitFor(id, (j) => j.state === 'done');

      const sha256 = createHash('sha256').update('bye').digest('hex');
      const key = Cache.key('gone.txt', sha256, 'txt', 'big');
      await rm(path.join(cacheDir, key.slice(0, 2), key), { recursive: true, force: true });

      assert.equal((await app.inject(`/api/jobs/${id}/result`)).statusCode, 410);
    });

    it('reports cache usage', async () => {
      const stats = (await app.inject('/api/cache')).json<{
        entries: number;
        bytes: number;
        maxBytes: number;
      }>();
      assert.ok(stats.entries >= 1);
      assert.ok(stats.bytes > 0);
      assert.equal(stats.maxBytes, 100 * 1024 * 1024);
      await stat(cacheDir);
    });
  });
});
