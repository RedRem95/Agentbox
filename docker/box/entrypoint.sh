#!/usr/bin/env bash
# agentbox box entrypoint: settings from AGENTBOX_SPEC -> SSH -> packages and toolchains ->
# repositories -> desktop -> herdr -> agentboxd -> ready -> sshd in the foreground.
# Everything is idempotent: a restart or recreate only does what is missing.
set -euo pipefail

log()  { echo "[agentbox] $*" >&2; }
warn() { echo "[agentbox] warning: $*" >&2; }

DEV=dev
DEV_HOME=/home/dev
TOOLS=/opt/tools
SPEC=/etc/agentbox/spec.json
DONE=$TOOLS/.installed

mkdir -p /etc/agentbox /run/agentbox "$DONE"
rm -f /run/agentbox/ready /run/agentbox/progress.json
printf '%s\n' "${AGENTBOX_SPEC:-}" > "$SPEC"
jq -e 'type == "object"' "$SPEC" >/dev/null 2>&1 || { warn "AGENTBOX_SPEC is missing or not JSON"; echo '{}' > "$SPEC"; }
chmod 644 "$SPEC"
spec() { jq -r "$@" "$SPEC"; }
as_dev() { runuser -u "$DEV" -- env HOME="$DEV_HOME" USER="$DEV" LOGNAME="$DEV" PATH="$PATH" "$@"; }

log "project $(spec '.project.name // "?"') ($(spec '.project.id // "?"'))"

# ---------------------------------------------------------------- setup steps
# What this start will do, step by step, in /run/agentbox/progress.json. The health check prints
# it and the server shows it in the web UI. Only steps with something to do are listed.
PROGRESS=/run/agentbox/progress.json
STEP_LABELS=()
STEP_STATES=()
declare -A STEP_INDEX=()

step_add() {  # <key> <label>
  STEP_INDEX[$1]=${#STEP_LABELS[@]}
  STEP_LABELS+=("$2")
  STEP_STATES+=(pending)
}

step_write() {
  local args=() i
  for i in "${!STEP_LABELS[@]}"; do args+=("${STEP_LABELS[$i]}" "${STEP_STATES[$i]}"); done
  jq -cn '{steps: [$ARGS.positional | range(0; length; 2) as $i | {label: .[$i], state: .[$i + 1]}]}' \
    --args "${args[@]}" > "$PROGRESS.tmp" && mv "$PROGRESS.tmp" "$PROGRESS"
  chmod 644 "$PROGRESS"
}

step_set() {  # <key> <running|done|failed>: nothing for a step that wasn't planned
  local i=${STEP_INDEX[$1]:-}
  [[ -n "$i" ]] || return 0
  STEP_STATES[i]=$2
  step_write
}
step_start()  { step_set "$1" running; }
step_done()   { step_set "$1" "done"; }
step_failed() { step_set "$1" failed; }

toolchain_label() {  # <name[@version]>: like toolchainLabel() in packages/shared
  local name=${1%%@*} ver=""
  [[ "$1" == *@* ]] && ver=" ${1#*@}"
  case "$name" in
    python) name=Python ;; node) name=Node ;; yarn) name=Yarn ;; bun) name=Bun ;; dotnet) name=.NET ;;
    jdk) name=JDK ;; android-sdk) name="Android SDK" ;; go) name=Go ;; rust) name=Rust ;;
    gradle) name=Gradle ;;
  esac
  echo "$name$ver"
}

mapfile -t PACKAGES < <(spec '.packages // [] | .[]')
if spec '[.helpers // [] | .[] | select(.adb)] | length > 0' | grep -q true; then PACKAGES+=(adb); fi
for p in "${PACKAGES[@]}"; do
  if ! dpkg -s "$p" >/dev/null 2>&1; then step_add packages "Install system packages"; break; fi
done
while IFS= read -r t; do
  [[ -n "$t" && ! -f "$DONE/$t" ]] && step_add "toolchain:$t" "Install $(toolchain_label "$t")"
done < <(spec '.toolchains // [] | .[]')
while IFS=$'\t' read -r name has_setup; do
  [[ -d "/src/$name/.git" ]] || step_add "clone:$name" "Clone $name"
  if [[ "$has_setup" == true && ! -f "/src/$name/.git/agentbox-setup-done" ]]; then
    step_add "setup:$name" "Set up $name"
  fi
done < <(spec -r '.repos // [] | .[] | [.name, ((.setup // "") != "" | tostring)] | @tsv')
if [[ "$(spec '.desktop.enabled // false')" == true ]]; then
  if ! dpkg -s xvfb >/dev/null 2>&1 \
    || { [[ "$(spec '.desktop.rustdesk // false')" == true ]] && ! command -v rustdesk >/dev/null; }; then
    step_add desktop "Install the desktop"
  fi
fi
step_write

# ---------------------------------------------------------------- user and volumes
mkdir -p /persist/logins
for d in "$DEV_HOME" "$TOOLS" /src /persist/logins /run/agentbox; do
  [[ "$(stat -c %U "$d")" == "$DEV" ]] || chown "$DEV:$DEV" "$d"
done
chown "$DEV:$DEV" "$DONE"
# The box belongs to its user; agents install what they need.
echo "$DEV ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/dev && chmod 440 /etc/sudoers.d/dev

# Variables from helpers (e.g. DATABASE_URL) and the server connection, also for SSH and terminals.
{
  while IFS= read -r -d '' kv; do
    name=${kv%%=*}
    case "$name" in
      AGENTBOX_SPEC|RUSTDESK_PASSWORD|HOME|PATH|HOSTNAME|PWD|SHLVL|TERM|_|LANG|LC_ALL|DEBIAN_FRONTEND) continue ;;
    esac
    [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    printf 'export %s=%q\n' "$name" "${kv#*=}"
  done < <(env -0)
} > /etc/agentbox/env.sh
chown root:"$DEV" /etc/agentbox/env.sh
chmod 640 /etc/agentbox/env.sh

# ---------------------------------------------------------------- SSH
mkdir -p /persist/ssh_host
for t in ed25519 rsa; do
  f=/persist/ssh_host/ssh_host_${t}_key
  [[ -f "$f" ]] || ssh-keygen -q -t "$t" -N '' -f "$f"
done
chmod 600 /persist/ssh_host/*_key
spec '.sshKeys // ""' > /etc/agentbox/authorized_keys
chmod 644 /etc/agentbox/authorized_keys
cat > /etc/ssh/sshd_config.d/agentbox.conf <<EOF
HostKey /persist/ssh_host/ssh_host_ed25519_key
HostKey /persist/ssh_host/ssh_host_rsa_key
AuthorizedKeysFile .ssh/authorized_keys /etc/agentbox/authorized_keys
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers $DEV
ClientAliveInterval 30
ClientAliveCountMax 6
EOF
[[ -s /etc/agentbox/authorized_keys ]] || log "no SSH keys yet: add yours in Settings › SSH keys"

# The box's own key, for pushing over SSH (add it as a deploy key or to your account).
if [[ ! -f "$DEV_HOME/.ssh/id_ed25519" ]]; then
  as_dev mkdir -p "$DEV_HOME/.ssh"
  chmod 700 "$DEV_HOME/.ssh"
  as_dev ssh-keygen -q -t ed25519 -N '' -C "agentbox@$(hostname)" -f "$DEV_HOME/.ssh/id_ed25519"
  as_dev bash -c "printf 'Host *\n  StrictHostKeyChecking accept-new\n  ServerAliveInterval 30\n' > ~/.ssh/config"
fi
log "public key of this box: $(cat "$DEV_HOME/.ssh/id_ed25519.pub")"

# ---------------------------------------------------------------- packages
APT_UPDATED=0
apt_install() {
  local missing=() p
  for p in "$@"; do dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
  ((${#missing[@]})) || return 0
  if ((APT_UPDATED == 0)); then apt-get update -qq; APT_UPDATED=1; fi
  log "apt install ${missing[*]}"
  apt-get install -y -qq --no-install-recommends "${missing[@]}"
}

if ((${#PACKAGES[@]})); then
  step_start packages
  if apt_install "${PACKAGES[@]}"; then step_done packages; else
    step_failed packages
    warn "installing ${PACKAGES[*]} failed"
  fi
fi

# ---------------------------------------------------------------- toolchains
arch() { case "$(dpkg --print-architecture)" in amd64) echo "${1:-x64}" ;; arm64) echo "${2:-arm64}" ;; esac; }

link_tools() {  # <dir> <names…>: put them first on PATH
  local dir=$1 n; shift
  for n in "$@"; do [[ -x "$dir/$n" ]] && ln -sf "$dir/$n" "$TOOLS/bin/$n"; done
}

install_jdk() {  # <major>
  local v=$1 cur
  cur=$("$TOOLS/jdk/bin/java" -version 2>&1 | awk -F'"' '/version/ {split($2, a, "."); print a[1]; exit}')
  [[ "$cur" == "$v" ]] && return 0
  log "Temurin JDK $v"
  as_dev bash -c "set -e; rm -rf $TOOLS/jdk; mkdir -p $TOOLS/jdk
    curl -fsSL 'https://api.adoptium.net/v3/binary/latest/$v/ga/linux/$(arch x64 aarch64)/jdk/hotspot/normal/eclipse' \
      | tar -xz -C $TOOLS/jdk --strip-components=1"
}

install_toolchain() {  # <name[@version]>
  local id=$1 name=${1%%@*} ver=""
  [[ "$id" == *@* ]] && ver=${id#*@}
  case "$name" in
    uv)
      command -v uv >/dev/null || as_dev bash -c "curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=$TOOLS/bin UV_NO_MODIFY_PATH=1 sh" ;;
    python)
      [[ -n "$ver" ]] || return 0   # Debian's python3 is there already
      install_toolchain uv
      if [[ "$("$TOOLS/venv/bin/python" -c 'import sys;print("%d.%d"%sys.version_info[:2])' 2>/dev/null)" != "$ver" ]]; then
        log "Python $ver"
        as_dev uv venv --clear --seed --python "$ver" "$TOOLS/venv"
      fi ;;
    node)
      local major=${ver%%.*} dir
      [[ -n "$major" && "$major" != "$(node -p 'process.versions.node.split(".")[0]')" ]] || return 0
      dir=$TOOLS/node-$major
      if [[ ! -x "$dir/bin/node" ]]; then
        log "Node $major"
        local file
        file=$(curl -fsSL "https://nodejs.org/dist/latest-v${major}.x/SHASUMS256.txt" | awk -v a="linux-$(arch x64 arm64).tar.xz" '$2 ~ a {print $2; exit}')
        as_dev bash -c "set -e; mkdir -p $dir; curl -fsSL https://nodejs.org/dist/latest-v${major}.x/$file | tar -xJ -C $dir --strip-components=1"
      fi
      link_tools "$dir/bin" node npm npx corepack ;;
    pnpm|yarn)
      as_dev env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack enable --install-directory "$TOOLS/bin" "$name" ;;
    bun)
      command -v bun >/dev/null || as_dev bash -c "curl -fsSL https://bun.sh/install | BUN_INSTALL=$TOOLS/bun bash" ;;
    go)
      local want cur
      want=$(curl -fsSL 'https://go.dev/dl/?mode=json&include=all' \
        | jq -r --arg v "${ver:-}" '[.[] | select(.stable) | .version | select($v == "" or startswith("go" + $v + ".") or . == "go" + $v)][0] // empty')
      [[ -n "$want" ]] || { warn "Go ${ver:-latest} not found"; return 1; }
      cur=$("$TOOLS/go/bin/go" env GOVERSION 2>/dev/null || true)
      [[ "$cur" == "$want" ]] && return 0
      log "Go ${want#go}"
      as_dev bash -c "set -e; rm -rf $TOOLS/go; curl -fsSL https://go.dev/dl/$want.linux-$(arch amd64 arm64).tar.gz | tar -xz -C $TOOLS" ;;
    rust)
      command -v cargo >/dev/null || as_dev bash -c 'curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path' ;;
    jdk|java)
      install_jdk "${ver:-21}" ;;
    gradle)
      [[ -x "$TOOLS/gradle/bin/gradle" ]] && return 0
      install_jdk 21
      local v
      v=$(curl -fsSL https://services.gradle.org/versions/current | jq -r .version)
      log "Gradle $v"
      as_dev bash -c "set -e; cd /tmp; curl -fsSLo gradle.zip https://services.gradle.org/distributions/gradle-$v-bin.zip
        rm -rf $TOOLS/gradle; unzip -q gradle.zip -d /tmp/gradle-x; mv /tmp/gradle-x/gradle-$v $TOOLS/gradle; rm -rf gradle.zip /tmp/gradle-x" ;;
    dotnet)
      apt_install libicu72 libssl3 zlib1g
      local flag=--channel
      [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] && flag=--version
      if ! "$TOOLS/dotnet/dotnet" --list-sdks 2>/dev/null | grep -q "^${ver:-}"; then
        log ".NET SDK ${ver:-LTS}"
        as_dev bash -c "curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- $flag '${ver:-LTS}' --install-dir $TOOLS/dotnet --no-path"
      fi ;;
    android-sdk)
      install_jdk 21
      local sdk=$TOOLS/android-sdk
      if [[ ! -x "$sdk/cmdline-tools/latest/bin/sdkmanager" ]]; then
        log "Android command-line tools"
        as_dev bash -c "set -e; cd /tmp; mkdir -p $sdk/cmdline-tools
          curl -fsSLo clt.zip https://dl.google.com/android/repository/commandlinetools-linux-13114758_latest.zip
          unzip -q clt.zip; rm -rf $sdk/cmdline-tools/latest; mv cmdline-tools $sdk/cmdline-tools/latest; rm clt.zip"
      fi
      as_dev bash -c 'yes | sdkmanager --licenses >/dev/null 2>&1' || true
      as_dev sdkmanager --install platform-tools "platforms;android-35" "build-tools;35.0.0" >/dev/null ;;
    *)
      warn "unknown toolchain $id: install it with apt or the repository's setup command"
      return 1 ;;
  esac
}

while IFS= read -r t; do
  [[ -z "$t" ]] && continue
  [[ -f "$DONE/$t" ]] && continue
  step_start "toolchain:$t"
  if install_toolchain "$t"; then
    as_dev touch "$DONE/$t"
    step_done "toolchain:$t"
  else
    step_failed "toolchain:$t"
    warn "installing $t failed"
  fi
done < <(spec '.toolchains // [] | .[]')

# ---------------------------------------------------------------- repositories
as_dev git config --global init.defaultBranch main
as_dev git config --global pull.ff only
if as_dev gh auth status >/dev/null 2>&1; then as_dev gh auth setup-git || true; fi
# agentbox's GitHub access (Settings › Git): short-lived tokens for this project's repositories,
# asked from the server per repository. Without it the helper answers nothing.
if ! as_dev git config --global --get-all credential.helper 2>/dev/null | grep -q agentboxd; then
  as_dev git config --global --add credential.helper '!agentboxd git-credential'
fi
as_dev git config --global credential.useHttpPath true

while IFS= read -r r; do
  name=$(jq -r .name <<<"$r"); url=$(jq -r .url <<<"$r"); base=$(jq -r '.baseBranch // "main"' <<<"$r")
  dir=/src/$name
  if [[ -d "$dir/.git" ]]; then
    if [[ -z "$(as_dev git -C "$dir" status --porcelain)" && "$(as_dev git -C "$dir" branch --show-current)" == "$base" ]]; then
      as_dev git -C "$dir" pull --quiet --ff-only || warn "pulling $name failed"
    else
      as_dev git -C "$dir" fetch --quiet || warn "fetching $name failed"
    fi
  else
    log "clone $url -> $dir"
    step_start "clone:$name"
    as_dev git clone --quiet --branch "$base" "$url" "$dir" 2>/dev/null \
      || as_dev git clone --quiet "$url" "$dir" \
      || {
        step_failed "clone:$name"
        step_failed "setup:$name"
        warn "cloning $url failed (private repositories need GitHub access in Settings › Git, a gh login or the box's SSH key)"
        continue
      }
    step_done "clone:$name"
  fi
  setup=$(jq -r '.setup // empty' <<<"$r")
  # The setup command runs until it succeeded once (marker in .git, ignored by git).
  if [[ -n "$setup" && ! -f "$dir/.git/agentbox-setup-done" ]]; then
    log "setup $name: $setup"
    step_start "setup:$name"
    if (cd "$dir" && as_dev bash -lc "$setup"); then
      as_dev touch "$dir/.git/agentbox-setup-done"
      step_done "setup:$name"
    else
      step_failed "setup:$name"
      warn "setup of $name failed; it runs again on the next start"
    fi
  fi
done < <(spec -c '.repos // [] | .[]')

# ---------------------------------------------------------------- helpers
mapfile -t ADB < <(spec '.helpers // [] | .[] | .adb // empty')
if ((${#ADB[@]})); then
  log "adb-watch ${ADB[*]}"
  runuser -u "$DEV" -- env HOME="$DEV_HOME" PATH="$PATH" adb-watch "${ADB[@]}" >> /run/agentbox/adb-watch.log 2>&1 &
fi
# What agents are told about the helpers (picked up by the agents from milestone 3 on).
spec -r '.helpers // [] | .[] | "- \(.name) (\(.plugin)\(if .shared then ", shared" else "" end)): \(.info)"' > /etc/agentbox/helpers.md

# ---------------------------------------------------------------- desktop
toml_str() { local x=${1//\\/\\\\}; x=${x//\"/\\\"}; printf '"%s"' "$x"; }

install_rustdesk() {
  command -v rustdesk >/dev/null && return 0
  local ver arch deb
  ver=$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/rustdesk/rustdesk/releases/latest)
  ver=${ver##*/}
  case "$(dpkg --print-architecture)" in amd64) arch=x86_64 ;; arm64) arch=aarch64 ;; esac
  deb="$TOOLS/cache/rustdesk-$ver-$arch.deb"
  as_dev mkdir -p "$TOOLS/cache"
  if [[ ! -s "$deb" ]]; then
    log "RustDesk $ver"
    if ! as_dev curl -fsSL --retry 4 --retry-all-errors -o "$deb.part" \
      "https://github.com/rustdesk/rustdesk/releases/download/$ver/rustdesk-$ver-$arch.deb"; then
      warn "downloading RustDesk failed"
      return 1
    fi
    as_dev mv "$deb.part" "$deb"
  fi
  # No systemd in a container: a stub keeps the package scripts from failing.
  if ! command -v systemctl >/dev/null; then printf '#!/bin/sh\nexit 0\n' > /usr/local/bin/systemctl; chmod +x /usr/local/bin/systemctl; fi
  if ((APT_UPDATED == 0)); then apt-get update -qq; APT_UPDATED=1; fi
  apt-get install -y -qq --no-install-recommends "$deb" || { warn "installing RustDesk failed"; return 1; }
}

configure_rustdesk() {
  local dir="$DEV_HOME/.config/rustdesk" pw=${RUSTDESK_PASSWORD:-}
  [[ ${#pw} -ge 8 ]] || { warn "no RustDesk password; RustDesk stays off"; return 1; }
  as_dev mkdir -p "$dir"
  {
    printf "rendezvous_server = ''\nnat_type = 1\nserial = 0\n\n[options]\nverification-method = 'use-permanent-password'\napprove-mode = 'password'\nenable-lan-discovery = 'N'\n"
    # Settings › General: public servers, own server, or LAN only (direct connections only).
    local o k mode
    mode=$(spec '.desktop.server.mode // "public"')
    if [[ "$mode" == own ]]; then
      for k in idServer:custom-rendezvous-server relayServer:relay-server apiServer:api-server key:key; do
        o=$(spec ".desktop.server.${k%%:*} // \"\"")
        if [[ -n "$o" ]]; then echo "${k#*:} = $(toml_str "$o")"; fi
      done
    elif [[ "$mode" == lan ]]; then
      # No ID server to register with: point it at nothing so nothing leaves the network.
      echo "custom-rendezvous-server = '127.0.0.1'"
    fi
    if [[ "$(spec '.desktop.server.direct // false')" == true ]]; then
      echo "direct-server = 'Y'"
      echo "direct-access-port = '21118'"
    fi
  } > "$dir/RustDesk2.toml"
  # RustDesk.toml keeps the ID and keys (home volume: the ID stays); only the password is set here.
  touch "$dir/RustDesk.toml"
  grep -v '^password = ' "$dir/RustDesk.toml" > "$dir/RustDesk.toml.tmp" || true
  { echo "password = $(toml_str "$pw")"; cat "$dir/RustDesk.toml.tmp"; } > "$dir/RustDesk.toml"
  rm -f "$dir/RustDesk.toml.tmp"
  chown -R "$DEV:$DEV" "$dir"; chmod 600 "$dir"/*.toml
}

if [[ "$(spec '.desktop.enabled // false')" == true ]]; then
  RD_ON=0
  DESKTOP_OK=1
  [[ "$(spec '.desktop.rustdesk // false')" == true ]] && RD_ON=1
  step_start desktop
  apt_install xvfb x11-utils x11-xserver-utils openbox tint2 xterm dbus-x11 x11vnc xclip \
              fonts-dejavu-core libfontconfig1 libice6 libsm6 xdg-utils \
    || { warn "installing the desktop failed"; DESKTOP_OK=0; }
  if ((RD_ON)); then
    if install_rustdesk; then configure_rustdesk || RD_ON=0; else RD_ON=0; DESKTOP_OK=0; fi
  fi
  if ((DESKTOP_OK)); then step_done desktop; else step_failed desktop; fi
  mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix
  log "desktop on DISPLAY=:0 (RustDesk: $RD_ON)"
  runuser -u "$DEV" -- env HOME="$DEV_HOME" USER="$DEV" PATH="$PATH" \
    agentbox-desktop "$(spec '.desktop.resolution // "1600x900"')" "$RD_ON" >> /run/agentbox/desktop.log 2>&1 &
fi
# The password stays with RustDesk, not with herdr or the agents.
unset RUSTDESK_PASSWORD

# ---------------------------------------------------------------- herdr
as_dev mkdir -p "$DEV_HOME/.config/herdr"
runuser -u "$DEV" -- env HOME="$DEV_HOME" USER="$DEV" PATH="$PATH" \
  bash -c 'cd /src && exec herdr server >> ~/.config/herdr/agentbox-server.out 2>&1' &

# ---------------------------------------------------------------- agentboxd
# The link to the server: agents, sessions, questions, the desktop view. Restarted if it stops.
if [[ -n "${AGENTBOX_SERVER_URL:-}" && -n "${AGENTBOX_TOKEN:-}" ]]; then
  ( while true; do
      runuser -u "$DEV" -- env HOME="$DEV_HOME" USER="$DEV" PATH="$PATH" agentboxd daemon \
        >> /run/agentbox/agentboxd.log 2>&1
      sleep 3
    done ) &
else
  warn "no connection to the server (AGENTBOX_SERVER_URL): agents are off"
fi

touch /run/agentbox/ready
log "ready"
exec /usr/sbin/sshd -D -e
