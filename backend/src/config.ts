import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

const extSchema = z
  .string()
  .regex(/^[a-z0-9]{1,10}$/, 'lowercase letters and digits, without a dot');

const conversionSchema = z.object({
  from: extSchema,
  to: extSchema,
  command: z
    .array(z.string())
    .min(1)
    .refine((c) => c.some((a) => a.includes('{input}')), 'command must contain {input}')
    .refine(
      (c) => c.some((a) => a.includes('{output}') || a.includes('{outdir}')),
      'command must contain {output} or {outdir}',
    ),
  timeoutSec: z.number().positive().default(60),
});

const configSchema = z.object({
  server: z
    .object({
      host: z.string().default('0.0.0.0'),
      port: z.number().int().min(1).max(65535).default(3001),
      maxUploadMB: z.number().positive().default(50),
      /** how many conversions may run at the same time; the rest wait in a queue */
      maxConcurrentConversions: z.number().int().min(1).default(2),
      /** how long finished jobs stay available for status and download */
      jobRetentionMinutes: z.number().positive().default(15),
      corsOrigin: z.union([z.literal('*'), z.array(z.string())]).default('*'),
    })
    .prefault({}),
  cache: z
    .object({
      dir: z.string().default('./data/cache'),
      /** above this total size, the least recently used entries are evicted */
      maxSizeMB: z.number().positive().default(512),
      /** entries not used for this long expire */
      ttlHours: z.number().positive().default(168),
      sweepIntervalMinutes: z.number().positive().default(10),
    })
    .prefault({}),
  conversions: z.array(conversionSchema).min(1),
});

export type Conversion = z.infer<typeof conversionSchema>;
export type Config = z.infer<typeof configSchema>;

export async function loadConfig(
  file = process.env.CASTDOC_CONFIG ?? 'castdoc.config.yaml',
): Promise<Config> {
  const abs = path.resolve(file);
  const config = configSchema.parse(parse(await readFile(abs, 'utf8')));
  config.cache.dir = path.resolve(path.dirname(abs), config.cache.dir);

  const seen = new Set<string>();
  for (const c of config.conversions) {
    const id = `${c.from}->${c.to}`;
    if (seen.has(id)) throw new Error(`Duplicate conversion in config: ${id}`);
    seen.add(id);
  }
  return config;
}

/** True if the executable exists (explicit path or on PATH). */
export async function isExecutable(cmd: string): Promise<boolean> {
  const exts =
    process.platform === 'win32' ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD').split(';')] : [''];
  const dirs = cmd.includes(path.sep) ? [''] : (process.env.PATH ?? '').split(path.delimiter);
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        await access(path.join(dir, cmd + ext), constants.X_OK);
        return true;
      } catch {
        /* try the next candidate */
      }
    }
  }
  return false;
}
