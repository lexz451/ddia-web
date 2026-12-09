FROM node:22.13-alpine AS base
# Avoid Corepack keyid mismatch: bundled Corepack cannot verify current pnpm signatures.
RUN npm install -g pnpm@11.1.3

# 1. Install dependencies only when needed
FROM base AS deps
# Check https://github.com/nodejs/docker-node/tree/b4117f9333da4138b03a546ec926ef50a31506c3#nodealpine to understand why libc6-compat might be needed.
RUN apk add --no-cache libc6-compat

# Add wget
RUN apk add --no-cache wget

WORKDIR /app

ENV CI=true

# Install dependencies based on the preferred package manager
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile


# 2. Rebuild the source code only when needed
FROM base AS builder
WORKDIR /app

ENV CI=true
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN pnpm run build

# 3. Production image, copy all the files and run next
FROM base AS runner
WORKDIR /app

ENV CI=true

ENV NODE_ENV production
ENV NEXT_TELEMETRY_DISABLED 1

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public

# Automatically leverage output traces to reduce image size
# https://nextjs.org/docs/advanced-features/output-file-tracing
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# El output standalone no trae .next/cache, y Next lo necesita para la caché de
# fetch/ISR (revalidate: 60, revalidateTag). Sin él, cada escritura de caché
# falla con "ENOENT: mkdir '/app/.next/cache'" y cada request vuelve a pegarle
# a Strapi. Se crea aquí, después de los COPY, y se deja todo .next en manos
# del usuario que corre el server.
RUN mkdir -p .next/cache && chown -R nextjs:nodejs .next


USER nextjs

EXPOSE 3000

ENV PORT 3000
ENV HOSTNAME "0.0.0.0"

CMD ["node", "server.js"]
