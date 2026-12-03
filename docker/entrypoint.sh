#!/bin/sh
# Roles: server [--no-ui] | ui --server URL | runner --server URL | cli <command>
set -e
case "$1" in
  cli) shift; exec bun /app/cli.js "$@" ;;
  *) exec bun /app/server.js "$@" ;;
esac
