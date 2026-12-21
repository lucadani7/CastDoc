# Backend image: Node + the conversion tools used by castdoc.config.yaml.
# Build context: ./backend
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        pandoc ghostscript \
        libreoffice-writer libreoffice-calc libreoffice-impress fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

ARG PNPM_VERSION=12.30.1
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install
COPY tsconfig.json castdoc.config.yaml ./
COPY src ./src
RUN pnpm build && pnpm prune --prod

# The cache lives under /app/data (mounted as a volume by docker-compose.yml).
RUN mkdir -p /app/data && chown -R node:node /app
USER node
ENV NODE_ENV=production
EXPOSE 3001
CMD ["node", "dist/index.js"]
