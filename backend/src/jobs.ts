import { randomUUID } from 'node:crypto';
import type { CacheHit } from './cache.js';
import { ConversionError } from './converter.js';
import type { ConvertResult } from './service.js';

export type JobState = 'queued' | 'converting' | 'done' | 'failed';

export interface JobMeta {
  filename: string;
  from: string;
  to: string;
}

export interface Job extends JobMeta {
  id: string;
  state: JobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  cached?: boolean;
  hit?: CacheHit;
  error?: string;
  details?: string;
}

/** What the API returns about a job. Durations, not timestamps, so client clocks don't matter. */
export interface JobView extends JobMeta {
  id: string;
  state: JobState;
  /** time since the job was created */
  elapsedMs: number;
  /** time since the conversion started (0 while still queued) */
  runningMs: number;
  cached?: boolean;
  size?: number;
  error?: string;
  details?: string;
}

/**
 * Tracks conversions that run in the background, so the HTTP request that started one
 * can return right away and clients poll for progress. Jobs live in memory and are
 * dropped some time after they finish.
 */
export class JobManager {
  private readonly jobs = new Map<string, Job>();

  constructor(
    private readonly retentionMs: number,
    private readonly onUnexpectedError: (err: unknown) => void = () => undefined,
  ) {}

  start(meta: JobMeta, task: (onStart: () => void) => Promise<ConvertResult>): Job {
    const job: Job = { id: randomUUID(), ...meta, state: 'queued', createdAt: Date.now() };
    this.jobs.set(job.id, job);

    task(() => {
      job.state = 'converting';
      job.startedAt = Date.now();
    })
      .then(({ hit, cached }) => {
        job.hit = hit;
        job.cached = cached;
        job.state = 'done';
      })
      .catch((err: unknown) => {
        job.state = 'failed';
        if (err instanceof ConversionError) {
          job.error = err.message;
          job.details = err.details;
        } else {
          job.error = 'Internal error';
          this.onUnexpectedError(err);
        }
      })
      .finally(() => {
        job.finishedAt = Date.now();
      });

    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  view(job: Job, now = Date.now()): JobView {
    const end = job.finishedAt ?? now;
    return {
      id: job.id,
      state: job.state,
      filename: job.filename,
      from: job.from,
      to: job.to,
      elapsedMs: end - job.createdAt,
      runningMs: job.startedAt ? end - job.startedAt : 0,
      cached: job.cached,
      size: job.hit?.meta.size,
      error: job.error,
      details: job.details,
    };
  }

  /** Forgets finished jobs older than the retention period. */
  purge(now = Date.now()): number {
    let removed = 0;
    for (const [id, job] of this.jobs) {
      if (job.finishedAt && now - job.finishedAt > this.retentionMs) {
        this.jobs.delete(id);
        removed++;
      }
    }
    return removed;
  }
}
