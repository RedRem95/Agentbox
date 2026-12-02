#!/usr/bin/env bash
# The box's desktop: Xvfb + Openbox on DISPLAY=:0, VNC on localhost:5900 for the web UI (tunnelled
# through agentboxd, never published), and RustDesk when it is on.
# Usage (as dev): agentbox-desktop <resolution> <rustdesk 0|1>
set -u
RES=${1:-1600x900}
RD=${2:-0}
export DISPLAY=:0

rm -f /tmp/.X0-lock /tmp/.X11-unix/X0
Xvfb :0 -screen 0 "${RES}x24" -nolisten tcp -ac +extension RANDR &
for _ in $(seq 1 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.2; done

eval "$(dbus-launch --sh-syntax)"
export DBUS_SESSION_BUS_ADDRESS

xsetroot -solid '#14161c' 2>/dev/null || true
openbox &
tint2 >/dev/null 2>&1 &
(cd /src && xterm -geometry 120x35+40+40) &

# Only reachable from inside the box; the web UI gets it through the box's link.
( while true; do x11vnc -display :0 -localhost -rfbport 5900 -forever -shared -nopw -quiet; sleep 2; done ) &

if [[ "$RD" == 1 ]]; then
  ( while true; do rustdesk --server; sleep 3; done ) &
  sleep 3
  ( while true; do rustdesk; sleep 5; done ) &
fi

wait
