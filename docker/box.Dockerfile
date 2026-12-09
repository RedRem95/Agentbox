# syntax=docker/dockerfile:1
# agentbox-box: the container the agents work in. One per project; the runner starts it with the
# project's settings in AGENTBOX_SPEC. Toolchains and agents are installed on first start into
# /opt/tools (a volume), so the image stays small and a recreate doesn't download them again.

# agentboxd: the daemon that links the box to the server (one file, built from packages/boxd).
FROM --platform=$BUILDPLATFORM oven/bun:1.4.5 AS boxd
ARG TARGETARCH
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
COPY packages/shared packages/shared
COPY packages/boxd packages/boxd
RUN case "${TARGETARCH:-amd64}" in arm64) t=bun-linux-arm64 ;; *) t=bun-linux-x64 ;; esac \
 && bun build --compile --minify --target="$t" packages/boxd/src/main.ts --outfile /out/agentboxd

FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TERM=xterm-256color

RUN apt-get update && apt-get install -y --no-install-recommends \
        openssh-server git curl ca-certificates gnupg jq tini sudo less nano vim-tiny \
        procps unzip xz-utils zip ripgrep python3 python3-venv build-essential bsdextrautils \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# herdr: the terminal multiplexer the agents run in. Pin with --build-arg HERDR_VERSION=v0.9.5.
ARG HERDR_VERSION=latest
RUN set -e; \
    case "$(dpkg --print-architecture)" in amd64) a=x86_64 ;; arm64) a=aarch64 ;; esac; \
    if [ "$HERDR_VERSION" = latest ]; then \
      url="https://github.com/herdrdev/herdr/releases/latest/download/herdr-linux-$a"; \
    else \
      url="https://github.com/herdrdev/herdr/releases/download/$HERDR_VERSION/herdr-linux-$a"; \
    fi; \
    curl -fsSL --retry 4 --retry-all-errors --retry-delay 5 -o /usr/local/bin/herdr "$url"; \
    chmod +x /usr/local/bin/herdr; \
    herdr --version

RUN userdel -r node \
    && useradd -m -u 1000 -s /bin/bash dev \
    && mkdir -p /src /opt/tools/bin /persist/logins /run/sshd /etc/agentbox \
    && chown -R dev:dev /src /opt/tools \
    && rm -f /etc/ssh/ssh_host_*

# Everything installed at runtime goes to /opt/tools (a volume per project).
ENV NPM_CONFIG_PREFIX=/opt/tools/npm \
    DOTNET_ROOT=/opt/tools/dotnet \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 \
    RUSTUP_HOME=/opt/tools/rustup \
    CARGO_HOME=/opt/tools/cargo \
    BUN_INSTALL=/opt/tools/bun \
    ANDROID_HOME=/opt/tools/android-sdk \
    ANDROID_SDK_ROOT=/opt/tools/android-sdk \
    JAVA_HOME=/opt/tools/jdk \
    UV_PYTHON_INSTALL_DIR=/opt/tools/python \
    PATH=/opt/tools/bin:/opt/tools/venv/bin:/opt/tools/jdk/bin:/opt/tools/npm/bin:/opt/tools/dotnet:/opt/tools/cargo/bin:/opt/tools/go/bin:/opt/tools/bun/bin:/opt/tools/gradle/bin:/opt/tools/android-sdk/cmdline-tools/latest/bin:/opt/tools/android-sdk/platform-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# The same environment for SSH logins and terminals (sshd resets PATH otherwise).
RUN { \
      echo "export NPM_CONFIG_PREFIX=$NPM_CONFIG_PREFIX DOTNET_ROOT=$DOTNET_ROOT DOTNET_CLI_TELEMETRY_OPTOUT=1"; \
      echo "export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1"; \
      echo "export RUSTUP_HOME=$RUSTUP_HOME CARGO_HOME=$CARGO_HOME BUN_INSTALL=$BUN_INSTALL UV_PYTHON_INSTALL_DIR=$UV_PYTHON_INSTALL_DIR"; \
      echo "export ANDROID_HOME=$ANDROID_HOME ANDROID_SDK_ROOT=$ANDROID_SDK_ROOT JAVA_HOME=$JAVA_HOME"; \
      echo "export PATH=$PATH"; \
      echo '[ -r /etc/agentbox/env.sh ] && . /etc/agentbox/env.sh'; \
    } > /etc/profile.d/agentbox.sh \
    && printf '\n[ -f /etc/profile.d/agentbox.sh ] && . /etc/profile.d/agentbox.sh\n' >> /etc/bash.bashrc

COPY LICENSE /usr/share/doc/agentbox/LICENSE
COPY docker/box/entrypoint.sh /usr/local/bin/agentbox-entrypoint
COPY docker/box/agentbox-box.sh /usr/local/bin/agentbox-box
COPY docker/box/adb-watch.sh /usr/local/bin/adb-watch
COPY docker/box/desktop.sh /usr/local/bin/agentbox-desktop
COPY --from=boxd /out/agentboxd /usr/local/bin/agentboxd
RUN chmod +x /usr/local/bin/agentbox-entrypoint /usr/local/bin/agentbox-box /usr/local/bin/adb-watch \
        /usr/local/bin/agentbox-desktop /usr/local/bin/agentboxd

EXPOSE 22
# Ready once toolchains are installed and repositories cloned (can take a while the first time).
# The check prints the setup steps; the server reads them from the health log for the web UI.
HEALTHCHECK --interval=5s --timeout=3s --start-period=1h --retries=3 \
  CMD cat /run/agentbox/progress.json 2>/dev/null; test -f /run/agentbox/ready
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/agentbox-entrypoint"]
