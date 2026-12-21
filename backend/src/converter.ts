import { spawn } from 'node:child_process';
import { access, rename } from 'node:fs/promises';
import path from 'node:path';
import type { Conversion } from './config.js';

export class ConversionError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 422,
    public readonly details?: string,
  ) {
    super(message);
  }
}

/**
 * Runs the configured tool without a shell, inside `workDir`, with a timeout.
 * Returns the path of the resulting file.
 */
export async function runConversion(
  conv: Conversion,
  workDir: string,
  input: string,
  output: string,
): Promise<string> {
  const [cmd, ...rest] = conv.command as [string, ...string[]];
  const args = rest.map((a) =>
    a.replaceAll('{input}', input).replaceAll('{output}', output).replaceAll('{outdir}', workDir),
  );

  await new Promise<void>((resolve, reject) => {
    // separate HOME per conversion: tool profiles (e.g. LibreOffice) don't clash with each other
    const child = spawn(cmd, args, {
      cwd: workDir,
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: workDir },
    });

    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, conv.timeoutSec * 1000);

    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        err.code === 'ENOENT'
          ? new ConversionError(`Tool "${cmd}" is not installed on the server`, 503)
          : new ConversionError(`Could not start "${cmd}"`, 500, err.message),
      );
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new ConversionError(`Conversion exceeded ${conv.timeoutSec}s`, 504));
      } else if (code !== 0) {
        reject(new ConversionError(`Conversion failed (exit code ${code})`, 422, stderr.trim()));
      } else {
        resolve();
      }
    });
  });

  try {
    await access(output);
    return output;
  } catch {
    // tools like soffice choose their own output name: input.<to> in {outdir}
    const guess = path.join(workDir, `${path.basename(input, path.extname(input))}.${conv.to}`);
    try {
      await rename(guess, output);
      return output;
    } catch {
      throw new ConversionError('The tool did not produce the output file', 500);
    }
  }
}
