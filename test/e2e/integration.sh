#!/usr/bin/env bash
set -euo pipefail

project="clipflow-test-${GITHUB_RUN_ID:-local}-$$"
fixture_dir="$(mktemp -d)"
api_pid=""
web_pid=""
compose=(docker compose -p "$project" --env-file deploy/.env.example -f deploy/compose.local.yml)
cleanup() {
  if [[ -n "$api_pid" ]]; then
    kill "$api_pid" >/dev/null 2>&1 || true
    wait "$api_pid" >/dev/null 2>&1 || true
  fi
  if [[ -n "$web_pid" ]]; then
    kill "$web_pid" >/dev/null 2>&1 || true
    wait "$web_pid" >/dev/null 2>&1 || true
  fi
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf -- "$fixture_dir"
}
trap cleanup EXIT

"${compose[@]}" config --quiet
"${compose[@]}" up -d --wait --wait-timeout 120
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0001_works_artifacts.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0002_manual_results.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0001.sql
db_host="$(docker inspect -f '{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${project}-postgres-1")"
TEST_DATABASE_URL="postgres://clipflow:local-example-only-change-me@${db_host}:5432/clipflow" \
  node --test dist/modules/pipeline/work.integration.test.js dist/modules/pipeline/exchange.integration.test.js dist/infrastructure/storage/sql-artifact-registry.integration.test.js
api_port="$((31000 + $$ % 10000))"
DATABASE_URL="postgres://clipflow:local-example-only-change-me@${db_host}:5432/clipflow" \
  CLIPFLOW_OPERATOR_ID=operator-1 CLIPFLOW_OPERATOR_TOKEN=local-integration-token \
  CLIPFLOW_ARTIFACT_DIR="$fixture_dir/objects" PORT="$api_port" \
  node dist/main.js > "$fixture_dir/api.log" 2>&1 &
api_pid="$!"
for _ in {1..30}; do
  if curl --silent --fail "http://127.0.0.1:${api_port}/health" >/dev/null; then break; fi
  sleep 1
done
curl --silent --fail "http://127.0.0.1:${api_port}/health" >/dev/null
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="postgres://clipflow:local-example-only-change-me@${db_host}:5432/clipflow" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  node --test dist/modules/access/api.integration.test.js
web_port="$((41000 + $$ % 10000))"
VITE_API_TARGET="http://127.0.0.1:${api_port}" \
  pnpm exec vite --host 127.0.0.1 --port "$web_port" > "$fixture_dir/web.log" 2>&1 &
web_pid="$!"
for _ in {1..30}; do
  if curl --silent --fail "http://127.0.0.1:${web_port}/" >/dev/null; then break; fi
  sleep 1
done
curl --silent --fail "http://127.0.0.1:${web_port}/" >/dev/null
test "$(curl --silent --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:${web_port}/api/v1/session")" = 401
"${compose[@]}" ps --format json > "$fixture_dir/services.json"
node -e 'const fs=require("node:fs"); const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse); if(rows.length!==3||rows.some(r=>r.Health!=="healthy"||r.Publishers?.some(p=>p.PublishedPort))) process.exit(1)' "$fixture_dir/services.json"

ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=25:duration=2 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest "$fixture_dir/smoke.mp4"
ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$fixture_dir/smoke.mp4" > "$fixture_dir/streams.txt"
test "$(wc -l < "$fixture_dir/streams.txt")" -eq 2
ffmpeg -hide_banner -loglevel error -i "$fixture_dir/smoke.mp4" -f null -
