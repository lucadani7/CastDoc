# CastDoc

Document conversion from one type to another, through a web interface.
The client picks a file and a target type; the server runs the matching tool
(configured in `backend/castdoc.config.yaml`) and keeps the result in a cache.

- **backend/**: Node.js + Fastify + TypeScript
- **frontend/**: Vite + React + TypeScript

## Why CastDoc exists

CastDoc is a personal project, built for educational purposes: to learn and to have something
real to experiment with. It is not meant to replace well-known services such as iLovePDF or
Smallpdf, which are far more polished, support many more formats and are built for everyday
users. CastDoc is not intended for production use or for end users.

Conversion tools such as pandoc, LibreOffice and Ghostscript are powerful, but each has its
own command line, flags and quirks. CastDoc puts them behind one small service: you describe
each conversion once in a config file, and everything else (upload, queueing, progress,
caching, download) works the same for all of them.

It is also a playground for a few backend and frontend topics:

- running external programs safely (no shell, timeouts, an isolated working directory);
- long-running work: async jobs, a bounded queue, progress reporting and polling;
- caching with a content hash, a size limit (LRU) and expiry;
- a typed full-stack setup (TypeScript everywhere, Biome, Vite, Fastify) behind Nginx.

Adding a new conversion means adding a few lines to the YAML file, with no code changes.

## Getting started

```bash
make install   # install dependencies (root tooling, backend, frontend)
make dev       # backend on http://localhost:3001, frontend on http://localhost:5173
make help      # list all commands
```

Or manually:

```bash
# backend (http://localhost:3001)
cd backend && pnpm install && pnpm dev

# frontend (http://localhost:5173, /api is proxied to the backend)
cd frontend && pnpm install && pnpm dev
```

The tools named in the configuration must be installed on the server machine
(`pandoc`, `soffice` from LibreOffice, `ps2pdf`/`pdf2ps` from Ghostscript).
Missing ones are skipped at startup, with a warning in the log. `make doctor`
shows which are available.

## How it works

- `GET /api/conversions`: the available conversions (from the config, only those whose tool is installed).
- **Jobs (used by the web UI):** conversions run in the background so a request never stays open while a
  slow tool works.
  - `POST /api/jobs`: multipart with `from`, `to` and `file`; answers `202` with the job `id`.
  - `GET /api/jobs?ids=a,b,c`: the status of several jobs at once (unknown ids are left out). The web UI
    polls with this, once per tick for all its running conversions.
  - `GET /api/jobs/:id`: `state` is `queued`, `converting`, `done` or `failed`, plus `elapsedMs`,
    `runningMs`, `cached` and, on failure, `error`. The UI polls this to show progress.
  - `GET /api/jobs/:id/result`: the converted document (`409` while unfinished, `410` if the result was
    evicted from the cache in the meantime).
- `POST /api/convert`: the same conversion as one synchronous request whose response is the converted
  document. Handy with `curl`:
  `curl -F to=docx -F file=@report.md http://localhost:3001/api/convert -o report.docx`
- Result responses carry an `X-Cache` header: `HIT` if the result came from the cache, `MISS` if it was
  produced now.
- `GET /api/cache`: current cache size and limits.
- Tools run without a shell, in a temporary directory, with a timeout. At most
  `server.maxConcurrentConversions` run at once; the rest wait in a queue.

## Using the web UI

Drop any number of files on the page (or pick them with the file dialog). Each file gets its own row with
a target type, chosen from the conversions available for its extension; the last choice for a type is
remembered for the next files of that type. "Convert all" starts every file that is ready, a row's own
button starts just that one, and ✕ removes a row (for a running one it only stops waiting: the server still
finishes the conversion and caches it). At most 3 files upload at a time; the server runs
`maxConcurrentConversions` at a time and queues the rest.

## Cache

The key is (file name, SHA-256 of the content, source type, target type); results are stored in
`backend/data/cache/`. Two limits keep it from growing forever (`cache` section of the config):

- **Expiry:** an entry not used for `ttlHours` (default 7 days) is removed. Every cache hit or download
  counts as a use.
- **Size limit:** when the total exceeds `maxSizeMB` (default 512), the least recently used entries are
  evicted first until it fits.

Cleanup runs after every new entry, at startup and every `sweepIntervalMinutes`. Entries used in the last
minute are never removed, so a result that is being downloaded is not deleted under the client. A result
larger than the whole limit is kept for that minute and evicted afterwards.

Progress in the UI is real for the upload (percentage) and stage-based for the conversion (queued,
converting with elapsed seconds, downloading): pandoc, LibreOffice and the other tools do not report a
percentage.

## Adding a conversion

Add an entry to `backend/castdoc.config.yaml`, no code changes needed:

```yaml
- from: tex
  to: html
  command: [latex2html, "{input}"]
```

## Trying out slow conversions

`make samples` generates two large PowerPoint decks (about 600 slides with images each) and ten Word
reports (`report-01.docx` to `report-10.docx`, growing from about 1 MB to 8 MB) in `samples/`.
Drag both into the page at once, pick `pdf` for each (or just press "Convert all") and watch the per-file
progress: with `maxConcurrentConversions: 1` the second one shows "Waiting for a free slot…" until the
first finishes. `node scripts/make-samples.mjs 1500` makes the decks bigger. Dropping all ten reports at once
is a good test of the queue: the small ones finish first while the large ones wait their turn.

## Tests

```bash
make test      # or: cd backend && pnpm test
make format    # format and auto-fix everything with Biome
make check     # type-check, lint, tests and build
```

## Production

Run the backend in a container with the tools installed (not on Vercel or other serverless platforms).
The frontend is static (`pnpm build`) and can be hosted anywhere static files are served;
set `VITE_API_URL` to the backend's address and `corsOrigin` in the server configuration.

### Free hosting (Render + Vercel)

The backend can run on Render's free plan using `render.yaml` (a Blueprint that builds
`backend/Dockerfile`): in the Render dashboard choose **New → Blueprint** and select this repository.
The server picks up Render's `PORT` automatically. Then deploy `frontend/` on Vercel with
`VITE_API_URL` set to the Render URL (no trailing slash). Free-plan caveats:

- the service sleeps after about 15 minutes without traffic, so the first request takes ~1 minute;
- the disk is ephemeral, so the conversion cache is emptied on every restart (fine for a demo);
- 512 MB of RAM is tight for LibreOffice; if conversions get killed, set
  `maxConcurrentConversions: 1` in `backend/castdoc.config.yaml`;
- set `corsOrigin` there to your Vercel address once you know it.

## Code style

Formatting and linting for the whole repository are handled by [Biome](https://biomejs.dev)
(`biome.json` at the root): `make format` fixes, `make lint` only checks.

## Running behind Nginx

`docker compose up --build` (or `make up`) starts two containers and serves everything on
http://localhost:8080:

- **web**: Nginx serving the built frontend and proxying `/api/` to the backend (`deploy/nginx.conf`).
- **backend**: the Fastify server with pandoc, LibreOffice and Ghostscript installed (`backend/Dockerfile`).

The browser only talks to Nginx, so frontend and backend share one origin: no CORS and no
`VITE_API_URL`. Notes:

- `client_max_body_size` in `deploy/nginx.conf` must stay at or above `server.maxUploadMB` in the backend config.
- The proxy timeouts (180 s) only matter for the synchronous `/api/convert`; the web UI uses jobs, whose requests are short.
  Keep them above the slowest tool's `timeoutSec` if you use `/api/convert`.
- The conversion cache is stored in the `cache` Docker volume.
- During development without Nginx, the Vite dev server proxies `/api` itself.

### Nginx during development (optional, no Docker)

If Nginx is installed (`brew install nginx`), `make dev` starts it together with the backend and Vite,
and Ctrl+C stops all three. Open http://localhost:8080: `deploy/nginx.dev.conf` sends `/` to Vite
(hot reload included) and `/api/` to the backend, so you develop against a single origin, like production.
Without Nginx, `make dev` still works and you open http://localhost:5173 instead.
`make nginx-dev` runs Nginx alone; `make nginx-stop` stops one that is still running.
