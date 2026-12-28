#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

env_file="${CLIPFLOW_DEPLOY_ENV:-deploy/.env}"
project="${CLIPFLOW_DEPLOY_PROJECT:-clipflow-release}"
action="${1:-up}"

case "$action" in
  up|ps|logs|stop) ;;
  *) printf 'Usage: %s [up|ps|logs|stop]\n' "$0" >&2; exit 2 ;;
esac
if (( $# > 1 )); then
  printf 'Usage: %s [up|ps|logs|stop]\n' "$0" >&2
  exit 2
fi

docker compose version >/dev/null
export CLIPFLOW_IMAGE="${CLIPFLOW_IMAGE:-clipflow:${project}}"
compose=(docker compose -p "$project" --env-file "$env_file"
  -f deploy/compose.release.yml -f deploy/compose.bootstrap.yml)

if [[ "$action" != up ]]; then
  exec "${compose[@]}" "$action"
fi

if [[ ! -f "$env_file" ]]; then
  random_hex() { od -An -v -tx1 -N32 /dev/urandom | tr -d '[:space:]'; }
  umask 077
  temp_env="$(mktemp "${env_file}.XXXXXX")"
  trap 'rm -f -- "$temp_env"' EXIT
  {
    printf 'CLIPFLOW_OPERATOR_ID=local-operator\n'
    printf 'CLIPFLOW_OPERATOR_TOKEN=%s\n' "$(random_hex)"
    printf 'CLIPFLOW_POSTGRES_PASSWORD=%s\n' "$(random_hex)"
    printf 'CLIPFLOW_REDIS_PASSWORD=%s\n' "$(random_hex)"
    printf 'CLIPFLOW_SOURCE_URL_KEY=%s\n' "$(random_hex)"
    printf '# OPENROUTER_API_KEY=\n'
  } > "$temp_env"
  if ln -- "$temp_env" "$env_file"; then
    printf 'Created %s. Read CLIPFLOW_OPERATOR_TOKEN there to sign in.\n' "$env_file"
  elif [[ ! -f "$env_file" ]]; then
    exit 1
  fi
fi

"${compose[@]}" config --quiet
if [[ "$CLIPFLOW_IMAGE" == "clipflow:${project}" ]]; then
  docker build --network "${CLIPFLOW_BUILD_NETWORK:-default}" --build-arg "CLIPFLOW_REVISION=$(git rev-parse HEAD)" -t "$CLIPFLOW_IMAGE" .
elif ! docker image inspect "$CLIPFLOW_IMAGE" >/dev/null 2>&1; then
  "${compose[@]}" pull
fi

"${compose[@]}" up -d --wait --wait-timeout "${CLIPFLOW_DEPLOY_WAIT_SECONDS:-1200}"
printf 'ClipFlow is ready at %s\n' "$("${compose[@]}" port api 3000 | sed 's|^|http://|')"
