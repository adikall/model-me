# syntax=docker/dockerfile:1
# One image for every command (server, migrate, the owner setup code, the health probe),
# for both editions.
# The base image is pinned by tag and digest; bump both together.
ARG NODE_IMAGE=node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# The pages an installation shows its operator: sign-in, start and connect, from the source of
# the website. .dockerignore lets in only what these need.
FROM ${NODE_IMAGE} AS pages
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build:installed

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
# MALLOC_ARENA_MAX: each thread that draws pictures would otherwise keep memory of its own for good.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    MEDIA_ROOT=/var/lib/model-me/media \
    MALLOC_ARENA_MAX=2
WORKDIR /app
# The media directory is created with the runtime user's ownership so that a named volume
# mounted here inherits it. Application files stay owned by root and are not writable.
RUN mkdir -p /var/lib/model-me/media && chown -R node:node /var/lib/model-me
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=pages /app/pages ./pages
COPY package.json ./
COPY migrations ./migrations
COPY contract ./contract
COPY SKILL.md ./
USER node
EXPOSE 8787
# No credentials, tokens or admin accounts are baked in. HOST is 0.0.0.0 inside the
# container, so ALLOWED_HOSTS and PUBLIC_URL must be supplied at run time or the server
# refuses to start. A platform that assigns the port sets PORT.
CMD ["node", "dist/server.js"]
