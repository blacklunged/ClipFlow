#!/usr/bin/env bash
set -euo pipefail

image="${1:?Usage: image-smoke.sh IMAGE [EXPECTED_REVISION]}"
expected_revision="${2:-}"
project="clipflow-image-smoke-${GITHUB_RUN_ID:-local}-$$"

set -a
source deploy/.env.example
set +a

export CLIPFLOW_IMAGE="$image"
export CLIPFLOW_API_PORT="$(node -e 'const net=require("node:net"); const server=net.createServer(); server.listen(0,"127.0.0.1",()=>{process.stdout.write(String(server.address().port)); server.close();});')"

compose=(docker compose -p "$project" --env-file deploy/.env.example -f deploy/compose.release.yml)
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

image_revision="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")"
if [[ -n "$expected_revision" ]]; then
  test "$image_revision" = "$expected_revision"
fi
test "$(docker image inspect --format '{{index .Config.Labels "io.clipflow.clipyyy.revision"}}' "$image")" = "fb45e2b0efc300e8f5a090618dc4f4a3c61016e2"

"${compose[@]}" config --quiet
"${compose[@]}" up -d --wait --wait-timeout 120 postgres redis
for migration in migrations/[0-9][0-9][0-9][0-9]_*.sql; do
  docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < "$migration" >/dev/null
done
for verification in migrations/verify_*.sql; do
  docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < "$verification" >/dev/null
done

"${compose[@]}" up -d --wait --wait-timeout 120 api worker

api_container="$("${compose[@]}" ps -q api)"
worker_container="$("${compose[@]}" ps -q worker)"
test -n "$api_container"
test -n "$worker_container"
test "$(docker inspect --format '{{.Image}}' "$api_container")" = "$(docker inspect --format '{{.Image}}' "$worker_container")"

"${compose[@]}" exec -T worker node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { CAPTION_FONT_CATALOG } from './dist/modules/clips/captions/caption-fonts.js';
import { PinnedCaptionFontVerifier } from './dist/infrastructure/media/pinned-caption-font.js';

const verifier = new PinnedCaptionFontVerifier();
for (const font of CAPTION_FONT_CATALOG) {
  await verifier.verify(font.id);
  const selectedFile = execFileSync('fc-match', [
    '--format=%{file}',
    `${font.family}:style=Regular:lang=ru`,
  ], { encoding: 'utf8' });
  assert.equal(selectedFile, font.filePath);
}
JS
filters="$("${compose[@]}" exec -T api ffmpeg -hide_banner -filters)"
grep -Eq ' (ass|subtitles) ' <<< "$filters"
"${compose[@]}" exec -T api test -x /usr/local/bin/clipyyy
test "$("${compose[@]}" exec -T api clipyyy --version | tr -d '\r')" = "clipyyy 0.1.0"
"${compose[@]}" exec -T worker /opt/clipyyy/.venv/bin/python -I /app/deploy/clipyyy/transcribe.py --help >/dev/null
"${compose[@]}" exec -T api sh -eu -c '
  tmp=$(mktemp -d)
  trap "rm -rf \"$tmp\"" EXIT
  cat > "$tmp/captions.ass"
  ffmpeg -hide_banner -loglevel error -f lavfi -i color=c=black:s=320x180:r=25:d=1 \
    -vf "ass=$tmp/captions.ass" -frames:v 1 "$tmp/out.png"
  test -s "$tmp/out.png"
' <<'ASS'
[Script Info]
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Lato,24,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Проверка кириллицы
ASS

TEST_API_URL="http://127.0.0.1:${CLIPFLOW_API_PORT}" \
  TEST_OPERATOR_TOKEN="$CLIPFLOW_OPERATOR_TOKEN" \
  node test/e2e/image-smoke.mjs

"${compose[@]}" stop postgres >/dev/null
ready_status=""
for _ in {1..20}; do
  ready_status="$(curl --silent --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:${CLIPFLOW_API_PORT}/health")"
  if [[ "$ready_status" = "503" ]]; then break; fi
  sleep 0.25
done
test "$ready_status" = "503"
test "$(curl --silent --fail "http://127.0.0.1:${CLIPFLOW_API_PORT}/health/live")" = '{"status":"ok","role":"api"}'

printf 'image-smoke: image=%s revision=%s api=%s worker=%s\n' \
  "$image" "$image_revision" "$api_container" "$worker_container"
