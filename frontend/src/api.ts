import { Semaphore } from './semaphore';

const API = import.meta.env.VITE_API_URL ?? '';

export type Conversion = { from: string; to: string };

/** What the UI shows for one file while it is being converted. */
export type Progress =
  | { stage: 'pending' }
  | { stage: 'uploading'; percent: number }
  | { stage: 'queued'; seconds: number }
  | { stage: 'converting'; seconds: number }
  | { stage: 'downloading' };

export type ConvertOutcome = { blob: Blob; cached: boolean };

type JobView = {
  id: string;
  state: 'queued' | 'converting' | 'done' | 'failed';
  elapsedMs: number;
  runningMs: number;
  error?: string;
};

const POLL_INTERVAL_MS = 600;
/** Browsers allow only ~6 connections per host: keep uploads from starving the status polls. */
const uploadSlots = new Semaphore(3);
/** Job ids per status request (the server answers up to 100). */
const POLL_BATCH = 50;
const MAX_POLL_FAILURES = 5;

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

async function errorFrom(res: Response): Promise<Error> {
  const info = await res.json().catch(() => null);
  return new Error(info?.error ?? `Error ${res.status}`);
}

export async function listConversions(signal?: AbortSignal): Promise<Conversion[]> {
  const res = await fetch(`${API}/api/conversions`, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Uploads with XMLHttpRequest because fetch cannot report upload progress. Resolves to the job id. */
function uploadFile(
  file: File,
  from: string,
  to: string,
  onPercent: (percent: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());

    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API}/api/jobs`);
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onPercent(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status === 202 && xhr.response?.id) resolve(xhr.response.id);
      else reject(new Error(xhr.response?.error ?? `Error ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('Could not reach the server'));
    xhr.onabort = () => reject(abortError());
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });

    const body = new FormData();
    body.append('from', from);
    body.append('to', to);
    body.append('file', file);
    xhr.send(body);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- One shared poller: every running conversion is checked with a single request per tick ----

type Watcher = {
  onUpdate: (job: JobView) => void;
  resolve: (job: JobView) => void;
  reject: (err: Error) => void;
};

const watchers = new Map<string, Watcher>();
let polling = false;

async function pollLoop(): Promise<void> {
  if (polling) return;
  polling = true;
  let failures = 0;
  try {
    while (watchers.size > 0) {
      const ids = [...watchers.keys()];
      try {
        for (let i = 0; i < ids.length; i += POLL_BATCH) {
          const batch = ids.slice(i, i + POLL_BATCH);
          const res = await fetch(`${API}/api/jobs?ids=${batch.join(',')}`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const views = new Map(((await res.json()) as JobView[]).map((v) => [v.id, v]));
          for (const id of batch) {
            const watcher = watchers.get(id);
            if (!watcher) continue; // stopped waiting in the meantime
            const view = views.get(id);
            if (!view) {
              watchers.delete(id);
              watcher.reject(new Error('The job is no longer known to the server'));
            } else if (view.state === 'done' || view.state === 'failed') {
              watchers.delete(id);
              watcher.resolve(view);
            } else {
              watcher.onUpdate(view);
            }
          }
        }
        failures = 0;
      } catch {
        if (++failures >= MAX_POLL_FAILURES) {
          for (const [id, watcher] of watchers) {
            watchers.delete(id);
            watcher.reject(new Error('Lost connection to the server'));
          }
        }
      }
      await sleep(POLL_INTERVAL_MS);
    }
  } finally {
    polling = false;
  }
}

/** Resolves when the job finishes (done or failed); `onUpdate` sees every state in between. */
function watchJob(
  id: string,
  onUpdate: (job: JobView) => void,
  signal?: AbortSignal,
): Promise<JobView> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    watchers.set(id, { onUpdate, resolve, reject });
    signal?.addEventListener(
      'abort',
      () => {
        watchers.delete(id);
        reject(abortError());
      },
      { once: true },
    );
    void pollLoop();
  });
}

/**
 * Uploads the file, waits for its conversion job to finish, then downloads the result.
 * Safe to call for many files at once: uploads are limited to a few at a time, the server
 * queues conversions beyond its own limit, and all status checks share one request.
 */
export async function convertFile(
  file: File,
  from: string,
  to: string,
  onProgress: (progress: Progress) => void,
  signal?: AbortSignal,
): Promise<ConvertOutcome> {
  onProgress({ stage: 'pending' });
  const id = await uploadSlots.run(() => {
    onProgress({ stage: 'uploading', percent: 0 });
    return uploadFile(
      file,
      from,
      to,
      (percent) => onProgress({ stage: 'uploading', percent }),
      signal,
    );
  });

  const job = await watchJob(
    id,
    (j) =>
      onProgress(
        j.state === 'queued'
          ? { stage: 'queued', seconds: Math.floor(j.elapsedMs / 1000) }
          : { stage: 'converting', seconds: Math.floor(j.runningMs / 1000) },
      ),
    signal,
  );
  if (job.state === 'failed') throw new Error(job.error ?? 'Conversion failed');

  onProgress({ stage: 'downloading' });
  const result = await fetch(`${API}/api/jobs/${id}/result`, { signal });
  if (!result.ok) throw await errorFrom(result);
  return { blob: await result.blob(), cached: result.headers.get('X-Cache') === 'HIT' };
}
