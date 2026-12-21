import { type DragEvent, useEffect, useRef, useState } from 'react';
import { type Conversion, convertFile, listConversions, type Progress } from './api';
import './App.css';

type Result = { url: string; name: string; size: number; cached: boolean };

type Item = {
  id: number;
  file: File;
  from: string;
  /** the target the user picked; '' means "the first one available" */
  to: string;
  state: 'idle' | 'running' | 'done' | 'failed';
  progress: Progress | null;
  result?: Result;
  error?: string;
};

const extOf = (name: string) =>
  name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
const stemOf = (name: string) => name.replace(/\.[^.]*$/, '') || name;
const formatSize = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 ** 2
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1024 ** 2).toFixed(1)} MB`;

function describe(p: Progress): string {
  switch (p.stage) {
    case 'pending':
      return 'Waiting to upload…';
    case 'uploading':
      return `Uploading… ${p.percent}%`;
    case 'queued':
      return `Waiting for a free slot… ${p.seconds}s`;
    case 'converting':
      return `Converting… ${p.seconds}s`;
    case 'downloading':
      return 'Downloading the result…';
  }
}

function targetsFor(conversions: Conversion[], from: string): string[] {
  return conversions.filter((c) => c.from === from).map((c) => c.to);
}

export default function App() {
  const [conversions, setConversions] = useState<Conversion[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const nextId = useRef(1);
  const controllers = useRef(new Map<number, AbortController>());
  const urls = useRef(new Set<string>());
  /** the last target picked for each source type, used as the default for the next files of that type */
  const preferred = useRef(new Map<string, string>());

  useEffect(() => {
    const ctrl = new AbortController();
    listConversions(ctrl.signal)
      .then(setConversions)
      .catch((e: Error) => {
        if (e.name !== 'AbortError')
          setServerError('The CastDoc server is not responding. Start the backend.');
      });
    const running = controllers.current;
    const objectUrls = urls.current;
    return () => {
      ctrl.abort();
      for (const c of running.values()) c.abort(); // stop uploading/polling when the page closes
      for (const u of objectUrls) URL.revokeObjectURL(u);
    };
  }, []);

  const targetOf = (item: Item) => {
    const targets = targetsFor(conversions, item.from);
    return targets.includes(item.to) ? item.to : (targets[0] ?? '');
  };
  const canStart = (item: Item) =>
    (item.state === 'idle' || item.state === 'failed') && targetOf(item) !== '';
  const startable = items.filter(canStart);
  const finished = items.filter((i) => i.state === 'done' || i.state === 'failed');

  function update(id: number, patch: Partial<Item>) {
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }

  function addFiles(list: FileList | null) {
    if (!list?.length) return;
    const added: Item[] = Array.from(list).map((file) => {
      const from = extOf(file.name);
      return {
        id: nextId.current++,
        file,
        from,
        to: preferred.current.get(from) ?? '',
        state: 'idle',
        progress: null,
      };
    });
    setItems((prev) => [...prev, ...added]);
  }

  function onDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setDragging(false);
    addFiles(e.dataTransfer.files);
  }

  function setTarget(item: Item, to: string) {
    preferred.current.set(item.from, to);
    update(item.id, { to });
  }

  function dropResult(item: Item) {
    if (item.result) {
      URL.revokeObjectURL(item.result.url);
      urls.current.delete(item.result.url);
    }
  }

  function removeItem(item: Item) {
    controllers.current.get(item.id)?.abort(); // stop waiting; the server still finishes and caches it
    dropResult(item);
    setItems((prev) => prev.filter((i) => i.id !== item.id));
  }

  function clearFinished() {
    for (const item of finished) dropResult(item);
    setItems((prev) => prev.filter((i) => i.state === 'idle' || i.state === 'running'));
  }

  async function convertItem(item: Item) {
    const target = targetOf(item);
    if (!target) return;

    dropResult(item);
    const ctrl = new AbortController();
    controllers.current.set(item.id, ctrl);
    update(item.id, {
      state: 'running',
      progress: { stage: 'pending' },
      result: undefined,
      error: undefined,
    });

    try {
      const { blob, cached } = await convertFile(
        item.file,
        item.from,
        target,
        (progress) => update(item.id, { progress }),
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      urls.current.add(url);
      update(item.id, {
        state: 'done',
        progress: null,
        result: { url, name: `${stemOf(item.file.name)}.${target}`, size: blob.size, cached },
      });
    } catch (e) {
      if (!ctrl.signal.aborted) {
        update(item.id, {
          state: 'failed',
          progress: null,
          error: e instanceof Error ? e.message : 'Conversion failed',
        });
      }
    } finally {
      controllers.current.delete(item.id);
    }
  }

  function convertAll() {
    for (const item of startable) void convertItem(item);
  }

  return (
    <main className="app">
      <h1>CastDoc</h1>
      <p className="tagline">Convert documents from one type to another.</p>

      <section className="card">
        <label
          className={`drop${dragging ? ' over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <input
            type="file"
            multiple
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = ''; // lets the same file be picked again
            }}
          />
          <strong>Choose files</strong> or drag them here
        </label>

        {serverError && <p className="msg err">{serverError}</p>}

        {items.length > 0 && (
          <>
            <div className="toolbar">
              <button
                type="button"
                className="primary"
                onClick={convertAll}
                disabled={startable.length === 0}
              >
                Convert all{startable.length > 0 ? ` (${startable.length})` : ''}
              </button>
              <button type="button" onClick={clearFinished} disabled={finished.length === 0}>
                Clear finished
              </button>
            </div>

            <ul className="items">
              {items.map((item) => {
                const targets = targetsFor(conversions, item.from);
                const locked = item.state === 'running' || item.state === 'done';
                return (
                  <li className="item" key={item.id}>
                    <div className="item-head">
                      <span className="item-name">{item.file.name}</span>
                      <span className="chip">{item.from || '?'}</span>
                      <span className="muted">{formatSize(item.file.size)}</span>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Remove ${item.file.name}`}
                        title={item.state === 'running' ? 'Stop waiting' : 'Remove'}
                        onClick={() => removeItem(item)}
                      >
                        ✕
                      </button>
                    </div>

                    {targets.length === 0 ? (
                      <p className="msg err">
                        The server cannot convert “{item.from || 'unknown'}” files.
                      </p>
                    ) : (
                      <div className="item-body">
                        <span className="muted">→</span>
                        <select
                          aria-label={`Convert ${item.file.name} to`}
                          value={targetOf(item)}
                          disabled={locked}
                          onChange={(e) => setTarget(item, e.target.value)}
                        >
                          {targets.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>

                        {(item.state === 'idle' || item.state === 'failed') && (
                          <button type="button" onClick={() => convertItem(item)}>
                            {item.state === 'failed' ? 'Retry' : 'Convert'}
                          </button>
                        )}

                        {item.state === 'done' && item.result && (
                          <>
                            <a
                              className="btn primary"
                              href={item.result.url}
                              download={item.result.name}
                            >
                              Download
                            </a>
                            <span className="muted">
                              {item.result.name} · {formatSize(item.result.size)}
                            </span>
                            <span className={`badge ${item.result.cached ? 'hit' : 'miss'}`}>
                              {item.result.cached ? 'from cache' : 'converted now'}
                            </span>
                          </>
                        )}
                      </div>
                    )}

                    {item.progress && (
                      <div className="progress" aria-live="polite">
                        {/* a value gives a determinate bar (upload); no value gives the native indeterminate one */}
                        <progress
                          max={100}
                          value={
                            item.progress.stage === 'uploading' ? item.progress.percent : undefined
                          }
                        />
                        <span className="muted">{describe(item.progress)}</span>
                      </div>
                    )}

                    {item.state === 'failed' && item.error && (
                      <p className="msg err">{item.error}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>

      {conversions.length > 0 && (
        <details className="card formats">
          <summary>Supported conversions ({conversions.length})</summary>
          <ul>
            {conversions.map((c) => (
              <li key={`${c.from}-${c.to}`} className="chip">
                {c.from} → {c.to}
              </li>
            ))}
          </ul>
        </details>
      )}
    </main>
  );
}
