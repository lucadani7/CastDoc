# CastDoc frontend

Vite + React + TypeScript single-page app for the CastDoc conversion server.

```bash
pnpm install
pnpm dev     # http://localhost:5173, /api is proxied to http://localhost:3001
pnpm build   # type-check and production build into dist/
```

In production, set `VITE_API_URL` to the backend's address. Formatting and linting are
handled by Biome from the repository root (see the root README).
