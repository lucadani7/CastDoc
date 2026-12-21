import { rename } from 'node:fs/promises';
import path from 'node:path';
import { Cache, type CacheHit } from './cache.js';
import type { Conversion } from './config.js';
import { ConversionError, runConversion } from './converter.js';
import { Semaphore } from './semaphore.js';

export interface ConvertRequest {
  filename: string;
  from: string;
  to: string;
  sha256: string;
  /** the uploaded file; the service moves it into workDir */
  uploadPath: string;
  workDir: string;
}

export interface ConvertResult {
  hit: CacheHit;
  cached: boolean;
}

export interface ConvertHooks {
  /** called when the conversion actually starts, i.e. once it has a free slot */
  onStart?: () => void;
}

export class ConversionService {
  /** conversions in progress, so two identical simultaneous requests don't run the tool twice */
  private readonly inflight = new Map<string, Promise<CacheHit>>();
  private readonly slots: Semaphore;

  constructor(
    private readonly conversions: Conversion[],
    private readonly cache: Cache,
    maxConcurrent = 2,
  ) {
    this.slots = new Semaphore(maxConcurrent);
  }

  list(): { from: string; to: string }[] {
    return this.conversions.map(({ from, to }) => ({ from, to }));
  }

  has(from: string, to: string): boolean {
    return this.conversions.some((c) => c.from === from && c.to === to);
  }

  async convert(req: ConvertRequest, hooks: ConvertHooks = {}): Promise<ConvertResult> {
    const conv = this.conversions.find((c) => c.from === req.from && c.to === req.to);
    if (!conv) {
      throw new ConversionError(`Conversion ${req.from} → ${req.to} is not supported`, 400);
    }

    const key = Cache.key(req.filename, req.sha256, req.from, req.to);
    const cached = await this.cache.get(key, req.sha256);
    if (cached) return { hit: cached, cached: true };

    let pending = this.inflight.get(key);
    if (pending) {
      hooks.onStart?.(); // joined an identical conversion that is already queued or running
    } else {
      pending = this.slots
        .run(() => {
          hooks.onStart?.();
          return this.produce(conv, key, req);
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    return { hit: await pending, cached: false };
  }

  private async produce(conv: Conversion, key: string, req: ConvertRequest): Promise<CacheHit> {
    const input = path.join(req.workDir, `input.${req.from}`);
    const output = path.join(req.workDir, `output.${req.to}`);
    await rename(req.uploadPath, input);
    const result = await runConversion(conv, req.workDir, input, output);
    return this.cache.put(
      { key, filename: req.filename, from: req.from, to: req.to, sha256: req.sha256 },
      result,
    );
  }
}
