# syntax=docker/dockerfile:1
# The agentbox control plane: one image, started as `server` (default), `ui` or `cli`.
# The box the agents work in is a separate image: docker/box.Dockerfile (agentbox-box).
# The server's built-in runner needs the Docker socket: mount /var/run/docker.sock and add its
# group (--group-add $(stat -c %g /var/run/docker.sock)).

FROM oven/bun:1.4.5 AS build
WORKDIR /src
# package.json also holds the version (AGENTS.md)
COPY package.json bun.lock tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/runner/package.json packages/runner/
COPY packages/boxd/package.json packages/boxd/
COPY packages/server/package.json packages/server/
COPY packages/ui/package.json packages/ui/
COPY packages/cli/package.json packages/cli/
RUN bun install --frozen-lockfile
COPY packages packages
# "What's new" in the web UI comes from the changelog's highlights
COPY CHANGELOG.md ./
RUN bun run --cwd packages/ui build \
 && bun build --target bun --minify packages/server/src/main.ts --outfile /out/server.js \
 && bun build --target bun --minify packages/cli/src/main.ts --outfile /out/cli.js \
 && cp -r packages/server/drizzle /out/drizzle \
 && cp -r packages/ui/dist /out/ui

FROM oven/bun:1.4.5-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chown bun:bun /data
WORKDIR /app
COPY --from=build /out /app
COPY LICENSE /usr/share/doc/agentbox/LICENSE
COPY docker/entrypoint.sh /usr/local/bin/agentbox
ENV AGENTBOX_UI_DIR=/app/ui \
    AGENTBOX_MIGRATIONS_DIR=/app/drizzle \
    AGENTBOX_DATA_DIR=/data \
    AGENTBOX_PORT=8420
VOLUME /data
EXPOSE 8420 8421
USER bun
HEALTHCHECK --interval=30s --timeout=5s CMD ["bun", "-e", "fetch('http://127.0.0.1:'+(process.env.AGENTBOX_PORT||8420)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["agentbox"]
CMD ["server"]
