import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { Cache, type CacheHit } from './cache.js';
import { type Config, isExecutable } from './config.js';
import { ConversionError } from './converter.js';
import { JobManager } from './jobs.js';
import { ConversionService } from './service.js';

function sanitizeFilename(name: string | undefined): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const clean = [...base]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code > 31 && code !== 127; // drop control characters
    })
    .join('')
    .trim()
    .slice(0, 200);
  return clean && clean !== '.' && clean !== '..' ? clean : 'document';
}

function extensionOf(name: string): string {
  return path.extname(name).slice(1).toLowerCase();
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\w.-]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

interface Upload {
  filename: string;
  sha256: string;
  from: string;
  to: string;
  uploadPath: string;
}

/** Reads the multipart body: streams the file to disk while hashing it, and collects from/to. */
async function receiveUpload(req: FastifyRequest, workDir: string): Promise<Upload> {
  const uploadPath = path.join(workDir, 'upload.bin');
  let filename: string | undefined;
  let sha256: string | undefined;
  let from: string | undefined;
  let to: string | undefined;

  for await (const part of req.parts()) {
    if (part.type === 'file') {
      if (part.fieldname !== 'file' || filename !== undefined) {
        part.file.resume();
        continue;
      }
      filename = sanitizeFilename(part.filename);
      const hash = createHash('sha256');
      const hasher = new Transform({
        transform(chunk, _enc, cb) {
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      await pipeline(part.file, hasher, createWriteStream(uploadPath));
      sha256 = hash.digest('hex');
    } else if (typeof part.value === 'string') {
      const value = part.value.trim().toLowerCase();
      if (part.fieldname === 'from') from = value;
      if (part.fieldname === 'to') to = value;
    }
  }

  if (!filename || !sha256) throw new ConversionError('Missing file (field "file")', 400);
  from ||= extensionOf(filename);
  if (!from || !to) {
    throw new ConversionError('Missing source type ("from") or target type ("to")', 400);
  }
  return { filename, sha256, from, to, uploadPath };
}

function sendResult(
  reply: FastifyReply,
  hit: CacheHit,
  filename: string,
  to: string,
  cached: boolean,
) {
  const stem = path.basename(filename, path.extname(filename)) || 'document';
  return reply
    .header('X-Cache', cached ? 'HIT' : 'MISS')
    .header('Content-Type', 'application/octet-stream')
    .header('Content-Length', hit.meta.size)
    .header('Content-Disposition', contentDisposition(`${stem}.${to}`))
    .send(createReadStream(hit.filePath));
}

export async function buildServer(config: Config, opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? true });

  const available = [];
  for (const conv of config.conversions) {
    const [tool] = conv.command;
    if (tool && (await isExecutable(tool))) available.push(conv);
    else app.log.warn(`"${tool}" not found: ${conv.from} → ${conv.to} disabled`);
  }

  const cache = new Cache(
    config.cache.dir,
    {
      maxBytes: config.cache.maxSizeMB * 1024 * 1024,
      maxAgeMs: config.cache.ttlHours * 60 * 60 * 1000,
      graceMs: 60 * 1000,
    },
    {
      onSweep: (r) => {
        if (r.expired || r.evicted) app.log.info(r, 'cache cleaned');
      },
      onError: (err) => app.log.error(err, 'cache cleanup failed'),
    },
  );
  const service = new ConversionService(available, cache, config.server.maxConcurrentConversions);
  const jobs = new JobManager(config.server.jobRetentionMinutes * 60 * 1000, (err) =>
    app.log.error(err),
  );

  // periodic housekeeping: cache expiry/size limit and finished jobs
  cache.sweepSoon();
  const sweepTimer = setInterval(
    () => cache.sweepSoon(),
    config.cache.sweepIntervalMinutes * 60 * 1000,
  );
  const purgeTimer = setInterval(() => jobs.purge(), 60 * 1000);
  sweepTimer.unref();
  purgeTimer.unref();
  app.addHook('onClose', async () => {
    clearInterval(sweepTimer);
    clearInterval(purgeTimer);
    await cache.idle();
  });

  await app.register(cors, {
    origin: config.server.corsOrigin === '*' ? true : config.server.corsOrigin,
    exposedHeaders: ['X-Cache', 'Content-Disposition'],
  });
  await app.register(multipart, {
    limits: { fileSize: config.server.maxUploadMB * 1024 * 1024, files: 1, fields: 5 },
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    if (err instanceof ConversionError) {
      return reply.status(err.statusCode).send({ error: err.message, details: err.details });
    }
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) app.log.error(err);
    return reply.status(status).send({ error: status === 500 ? 'Internal error' : err.message });
  });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/conversions', async () => service.list());

  app.get('/api/cache', async () => ({
    ...(await cache.stats()),
    maxBytes: config.cache.maxSizeMB * 1024 * 1024,
    ttlHours: config.cache.ttlHours,
  }));

  // --- Asynchronous API: upload, then poll the job, then download the result -------------

  app.post('/api/jobs', async (req, reply) => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'castdoc-'));
    let started = false;
    try {
      const upload = await receiveUpload(req, workDir);
      if (!service.has(upload.from, upload.to)) {
        throw new ConversionError(`Conversion ${upload.from} → ${upload.to} is not supported`, 400);
      }
      const job = jobs.start(
        { filename: upload.filename, from: upload.from, to: upload.to },
        async (onStart) => {
          try {
            return await service.convert({ ...upload, workDir }, { onStart });
          } finally {
            await rm(workDir, { recursive: true, force: true });
          }
        },
      );
      started = true; // from now on the job owns (and removes) the work directory
      return reply
        .status(202)
        .header('Location', `/api/jobs/${job.id}`)
        .send({ id: job.id, state: job.state });
    } finally {
      if (!started) await rm(workDir, { recursive: true, force: true });
    }
  });

  // Status of several jobs in one request, so a page converting many files polls once per tick.
  // Unknown or expired ids are simply left out of the answer.
  app.get<{ Querystring: { ids?: string } }>('/api/jobs', async (req) => {
    const ids = (req.query.ids ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
      .slice(0, 100);
    return ids.flatMap((id) => {
      const job = jobs.get(id);
      return job ? [jobs.view(job)] : [];
    });
  });

  app.get<{ Params: { id: string } }>('/api/jobs/:id', async (req) => {
    const job = jobs.get(req.params.id);
    if (!job) throw new ConversionError('Unknown or expired job', 404);
    return jobs.view(job);
  });

  app.get<{ Params: { id: string } }>('/api/jobs/:id/result', async (req, reply) => {
    const job = jobs.get(req.params.id);
    if (!job) throw new ConversionError('Unknown or expired job', 404);
    if (job.state !== 'done' || !job.hit) {
      throw new ConversionError(`Job is ${job.state}, not finished`, 409);
    }
    try {
      await stat(job.hit.filePath);
    } catch {
      throw new ConversionError('The result is no longer cached; convert the file again', 410);
    }
    await cache.touch(job.hit.meta.key);
    return sendResult(reply, job.hit, job.filename, job.to, job.cached ?? false);
  });

  // --- Synchronous API: one request, the response is the converted file (handy for curl) ---

  app.post('/api/convert', async (req, reply) => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'castdoc-'));
    try {
      const upload = await receiveUpload(req, workDir);
      const { hit, cached } = await service.convert({ ...upload, workDir });
      return sendResult(reply, hit, upload.filename, upload.to, cached);
    } finally {
      // the result is served from the cache, so the temp directory can be removed right away
      await rm(workDir, { recursive: true, force: true });
    }
  });

  return app;
}
