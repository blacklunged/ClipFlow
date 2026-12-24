#!/usr/bin/env bash
set -eu

if (( $# == 0 )); then
  printf 'Usage: %s COMMAND [ARG ...]\n' "$0" >&2
  exit 2
fi

log=$(mktemp /tmp/plan-executor.XXXXXXXXXX)
printf 'log=%s\n' "$log"
status=0
"$@" >"$log" 2>&1 || status=$?
printf 'exit=%d\n' "$status"
exit "$status"
