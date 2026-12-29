#!/usr/bin/env bash
set -euo pipefail

project="clipflow-test-${GITHUB_RUN_ID:-local}-$$"
fixture_dir="$(mktemp -d)"
export CLIPFLOW_MEDIA_LOCK_DIR="$fixture_dir/media-locks"
source_url_key="$(printf '5a%.0s' {1..32})"
api_pid=""
worker_pid=""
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
  if [[ -n "$worker_pid" ]]; then
    kill "$worker_pid" >/dev/null 2>&1 || true
    wait "$worker_pid" >/dev/null 2>&1 || true
  fi
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf -- "$fixture_dir"
}
trap cleanup EXIT

node --test dist/integration/render.integration.test.js
TEST_AUDIO_MIX_FFMPEG=1 node --test dist/integration/audio-mix.integration.test.js dist/integration/work-render-audio.integration.test.js

"${compose[@]}" config --quiet
"${compose[@]}" up -d --wait --wait-timeout 120
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0001_works_artifacts.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0002_manual_results.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0003_work_artifacts.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0004_upload_sessions.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0005_render_origin.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0006_pipeline_runs.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0007_pipeline_request_payload.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0008_highlights.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0009_sources_and_credentials.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0010_remote_imports_and_origin.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0011_media_previews.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0012_costs.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0013_extracted_audio.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0014_budgets.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0015_recognition_operations.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0016_local_transcription.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0017_clip_versions.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0018_review_previews.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0019_clip_reviews.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow <<'SQL'
INSERT INTO works (id, owner_id, title)
VALUES ('legacy-a13-work', 'operator-1', 'Legacy A13');
INSERT INTO artifacts
  (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
VALUES
  ('legacy-a13-artifact', 'video', 1, '/legacy/a13/clip.mp4', repeat('b', 64), 12345, 'video/mp4', 'accepted');
INSERT INTO work_artifacts
  (id, work_id, artifact_id, role, origin, origin_ref, filename, actor_id, metadata)
VALUES
  ('legacy-a13-link', 'legacy-a13-work', 'legacy-a13-artifact', 'video', 'upload', NULL, 'legacy.mp4', 'operator-1', '{}'::jsonb);
INSERT INTO clip_versions
  (id, work_id, clip_id, revision, link_id, artifact_id, sha256, size_bytes,
   filename, actor_id, provenance, report_id, quality)
VALUES
  ('legacy-a13-version', 'legacy-a13-work', 'legacy-a13-clip', 1,
   'legacy-a13-link', 'legacy-a13-artifact', repeat('b', 64), 12345,
   'legacy.mp4', 'operator-1',
   '{"kind":"external","author":"Legacy author","source":"Legacy source","changes":null}'::jsonb,
   'legacy-a13-report',
   '{"passed":true,"observed":{"formatName":"mp4","durationMs":1000,"videoDurationMs":1000,"audioDurationMs":1000,"hasVideo":true,"hasAudio":true,"videoCodec":"h264","audioCodec":"aac","audioSilent":false},"findings":[]}'::jsonb);
SQL
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0020_clip_version_history.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0021_clip_candidates.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0022_object_ref_columns.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0023_publications.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0024_artifact_storage_migration.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0025_oauth_credentials.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0026_publication_upload_sessions.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0027_direct_clip_provenance.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0028_publication_scheduling.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0029_catalog_presets_batches.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/0030_publication_published_at.sql
for migration in migrations/003[1-9]_*.sql; do
  docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < "$migration"
done
docker exec "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow -Atqc \
  "SELECT (snapshot->'version'->>'id') || ':' || snapshot_version || ':' || char_length(input_fingerprint::text) FROM clip_versions WHERE id='legacy-a13-version'" \
  | grep -qx 'legacy-a13-version:1:64'
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0001.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0006.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0008.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0009.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0010.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0011.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0012.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0013.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0014.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0015.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0021.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0022.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0023.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0024.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0025.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0026.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0027.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0028.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0029.sql
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < migrations/verify_0030.sql
for verification in migrations/verify_003[1-9].sql; do
  docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < "$verification"
done
db_host="$(docker inspect -f '{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${project}-postgres-1")"
minio_host="$(docker inspect -f '{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${project}-minio-1")"
database_url="postgres://clipflow:local-example-only-change-me@${db_host}:5432/clipflow"

TEST_PREVIEW_FFMPEG=1 \
  TEST_DATABASE_URL="$database_url" \
  node --test \
    dist/infrastructure/media/source-preview-media.integration.test.js \
    dist/infrastructure/storage/sql-preview-cache.integration.test.js

ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=640x360:rate=25:duration=5 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=5 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  "$fixture_dir/full.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=25:duration=2 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  "$fixture_dir/short.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 \
  -c:a pcm_s16le "$fixture_dir/audio.wav"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=25:duration=5 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=5 \
  -f lavfi -i sine=frequency=880:sample_rate=44100:duration=5 \
  -map 0:v -map 1:a -map 2:a \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p \
  -c:a aac -metadata:s:a:0 language=rus -metadata:s:a:1 language=eng \
  -shortest "$fixture_dir/multi-audio.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=360x640:rate=25:duration=2 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  -movflags +faststart "$fixture_dir/vertical.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=360x640:rate=25:duration=3 \
  -f lavfi -i sine=frequency=550:sample_rate=48000:duration=3 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  -movflags +faststart "$fixture_dir/candidate-source.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=25:duration=2 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p "$fixture_dir/silent.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=25:duration=2 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=2 \
  -vf setsar=4/3 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  "$fixture_dir/sar.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=160x90:rate=25:duration=0.9 \
  -f lavfi -i testsrc2=size=160x90:rate=25:duration=1.9 \
  -filter_complex '[0:v]setpts=PTS-STARTPTS[a];[1:v]setpts=PTS-STARTPTS+0.4/TB[b];[a][b]concat=n=2:v=1:a=0[v]' \
  -map '[v]' -fps_mode vfr -c:v libx264 -preset ultrafast -pix_fmt yuv420p \
  -movflags +faststart "$fixture_dir/vfr.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i testsrc2=size=320x180:rate=25:duration=1.2 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=1.2 \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  -fflags +bitexact -flags:v +bitexact -flags:a +bitexact \
  -movflags +faststart "$fixture_dir/a06.mp4"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj '/CN=fixture.test' \
  -keyout "$fixture_dir/a06-fixture-key.pem" \
  -out "$fixture_dir/a06-fixture-cert.pem" >/dev/null 2>&1
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i color=c=red:s=64x64 -frames:v 1 "$fixture_dir/banner.png"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i color=c=blue:s=360x640:r=30:d=3 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=3 \
  -vf 'drawbox=x=0:y=0:w=180:h=640:color=lime:t=fill' \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  "$fixture_dir/banner-base.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i color=c=lime:s=64x64:r=30:d=2 \
  -f lavfi -i sine=frequency=880:sample_rate=48000:duration=2 \
  -vf 'drawbox=x=16:y=16:w=32:h=32:color=magenta:t=fill' \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest \
  "$fixture_dir/banner-key.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i color=c=blue:s=160x90:r=30:d=166 \
  -f lavfi -i sine=frequency=440:sample_rate=48000:duration=166 \
  -vf "drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill:enable='gte(t,30)*lt(t,35)',drawbox=x=0:y=0:w=iw:h=ih:color=yellow:t=fill:enable='gte(t,140)'" \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -b:a 32k -shortest \
  "$fixture_dir/insert-base.mp4"
ffmpeg -hide_banner -loglevel error -y \
  -f lavfi -i sine=frequency=660:sample_rate=48000:duration=2 \
  "$fixture_dir/workspace-mix.wav"
printf '\x89PNG\r\n\x1a\ninvalid' > "$fixture_dir/broken.png"
vertical_size="$(stat -c %s "$fixture_dir/vertical.mp4")"
head -c "$((vertical_size * 2 / 3))" "$fixture_dir/vertical.mp4" > "$fixture_dir/broken-clip.mp4"

fake_clipyyy_dir="$fixture_dir/fake-clipyyy"
mkdir -p "$fake_clipyyy_dir"
cp "$fixture_dir/vertical.mp4" "$fake_clipyyy_dir/vertical.mp4"
cat > "$fake_clipyyy_dir/clipyyy" <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "--version" ]]; then
  printf 'clipyyy 0.1.0\n'
  exit 0
fi
if [[ "${1:-}" != "clip" ]]; then
  printf 'fake clipyyy supports only clip and --version\n' >&2
  exit 2
fi
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
printf '%s\n' "$@" > "$script_dir/args.txt"
{
  printf 'CLIPYYY_HOME=%s\n' "${CLIPYYY_HOME:-}"
  printf 'CLIPYYY_LLM_MODEL=%s\n' "${CLIPYYY_LLM_MODEL:-}"
  printf 'CLIPYYY_LLM_PROVIDER=%s\n' "${CLIPYYY_LLM_PROVIDER:-}"
  printf 'CLIPYYY_WHISPER_MODEL=%s\n' "${CLIPYYY_WHISPER_MODEL:-}"
} > "$script_dir/env.txt"
source_path="${2:-}"
if [[ -z "$source_path" || ! -f "$source_path" ]]; then
  printf 'source file missing\n' >&2
  exit 3
fi
shift 2
out=""
count=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      out="${2:-}"
      shift 2
      ;;
    --count)
      count="${2:-1}"
      shift 2
      ;;
    *)
      shift
      ;;
  esac
done
if [[ -z "$out" ]]; then
  printf 'output directory missing\n' >&2
  exit 4
fi
mkdir -p "$out"
cp "$script_dir/vertical.mp4" "$out/clip-01.mp4"
if [[ "$count" -gt 1 ]]; then
  cp "$script_dir/vertical.mp4" "$out/clip-02.mp4"
  printf '{"run_id":"fake-run-2","status":"completed","clips":[{"id":"clip-1","rank":1,"status":"ready","title":"Первая сцена","start_seconds":0.25,"end_seconds":0.95,"duration_seconds":0.7,"file":"%s","hook_start_seconds":0.25,"punchline_start_seconds":0.65,"last_sentence_end_seconds":0.9,"sentences":[{"start_seconds":0.25,"end_seconds":0.65,"text":"Завязка первой шутки."},{"start_seconds":0.65,"end_seconds":0.9,"text":"Полный панчлайн."}],"framing":{"mode":"center","source_width":360,"source_height":640,"boxes":[{"at_seconds":0.25,"x":78,"y":0,"width":203,"height":360}]}},{"id":"clip-2","rank":2,"status":"ready","title":"Вторая сцена","start_seconds":1.05,"end_seconds":1.7,"duration_seconds":0.65,"file":"%s","hook_start_seconds":1.05,"punchline_start_seconds":1.4,"last_sentence_end_seconds":1.65,"sentences":[{"start_seconds":1.05,"end_seconds":1.4,"text":"Другая подводка."},{"start_seconds":1.4,"end_seconds":1.65,"text":"Другая развязка."}],"framing":{"mode":"face","source_width":360,"source_height":640,"boxes":[{"at_seconds":1.05,"x":78,"y":0,"width":203,"height":360}]}}]}\n' "$out/clip-01.mp4" "$out/clip-02.mp4"
else
  printf '{"run_id":"fake-run-1","status":"completed","clips":[{"id":"clip-1","rank":1,"status":"ready","title":"Тестовая сцена","post_title":"Заголовок","caption":"Русская подпись","hashtags":["#тест"],"start_seconds":0.5,"end_seconds":2.5,"duration_seconds":2.0,"file":"%s"}]}\n' "$out/clip-01.mp4"
fi
SCRIPT
chmod 755 "$fake_clipyyy_dir/clipyyy"

fake_asr_dir="$fixture_dir/fake-asr"
mkdir -p "$fake_asr_dir"
touch "$fake_asr_dir/config.json" "$fake_asr_dir/model.bin" "$fake_asr_dir/tokenizer.json" "$fake_asr_dir/vocabulary.txt"
cat > "$fake_asr_dir/python" <<'SCRIPT'
#!/usr/bin/python3
import json
import os
import sys
import time
import wave
from pathlib import Path

assert sys.argv[1] == "-I" and Path(sys.argv[2]).name == "transcribe.py"
assert Path(os.environ["CLIPYYY_HOME"]).is_absolute()
assert os.environ["HF_HUB_OFFLINE"] == "1"
assert not any("OPENROUTER" in key or "CLIPYYY_LLM" in key for key in os.environ)
with wave.open(sys.argv[3], "rb") as audio:
    duration_ms = audio.getnframes() * 1000 / audio.getframerate()
if 600 <= duration_ms < 700:
    sys.exit(1)
if 700 <= duration_ms < 800:
    time.sleep(15)
silent = 800 <= duration_ms < 900
long_text = [{"text": "Продолжение речи.", "start": 6, "end": 7.5}] if duration_ms >= 45000 else []
long_words = [{"word": "Продолжение", "start": 6, "end": 6.7}, {"word": "речи.", "start": 6.8, "end": 7.5}] if long_text else []
print(json.dumps({
    "language": "ru",
    "model": "small",
    "words": [] if silent else [
        {"word": "Проверка", "start": 0.1, "end": 0.2},
        {"word": "речи.", "start": 0.3, "end": 0.5},
    ] + long_words,
    "sentences": [] if silent else [{"text": "Проверка речи.", "start": 0.1, "end": 0.5}] + long_text,
    "resources": {"wallMs": 12, "cpuMs": 5, "peakRssBytes": 1024, "diskBytes": 512},
}))
SCRIPT
chmod 755 "$fake_asr_dir/python"

TEST_DATABASE_URL="$database_url" \
  node --test dist/modules/pipeline/work.integration.test.js dist/modules/pipeline/exchange.integration.test.js dist/modules/pipeline/step-state.integration.test.js dist/modules/pipeline/attempt-lease.integration.test.js dist/modules/pipeline/step-delivery.integration.test.js dist/modules/pipeline/step-control.integration.test.js dist/modules/pipeline/step-retry.integration.test.js dist/modules/pipeline/worker-runner.integration.test.js dist/integration/background-copy.integration.test.js dist/infrastructure/storage/sql-artifact-registry.integration.test.js
TEST_DATABASE_URL="$database_url" \
  node --test dist/integration/background-render.integration.test.js
TEST_DATABASE_URL="$database_url" \
  node --test dist/integration/oauth-repository.integration.test.js
TEST_DATABASE_URL="$database_url" \
  node --test dist/integration/publication-upload-repository.integration.test.js
TEST_DATABASE_URL="$database_url" \
  node --test dist/integration/publication-scheduler-repository.integration.test.js
TEST_DATABASE_URL="$database_url" \
  node --test dist/integration/publication-reconciliation.integration.test.js
TEST_DATABASE_URL="$database_url" \
  node --test dist/integration/catalog-repository.integration.test.js
TEST_DATABASE_URL="$database_url" \
  node --test dist/modules/sources/media-catalog.integration.test.js dist/infrastructure/storage/sql-workspace-run-repository.integration.test.js
TEST_DATABASE_URL="$database_url" \
  TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  node --test dist/integration/sql-media-intake.integration.test.js
TEST_S3_ENDPOINT="http://${minio_host}:9000" \
  TEST_S3_REGION=us-east-1 \
  TEST_S3_ACCESS_KEY=local-example-admin \
  TEST_S3_SECRET_KEY=local-example-only-change-me \
  node --test dist/infrastructure/storage/s3-object-client.integration.test.js
TEST_DATABASE_URL="$database_url" \
  CLIPFLOW_ARTIFACT_STORAGE_BACKEND=s3 \
  CLIPFLOW_ARTIFACT_BUCKET=clipflow-artifacts \
  CLIPFLOW_ARTIFACT_PREFIX=integration-artifacts \
  CLIPFLOW_S3_ENDPOINT="http://${minio_host}:9000" \
  CLIPFLOW_S3_REGION=us-east-1 \
  CLIPFLOW_S3_ACCESS_KEY_ID=local-example-admin \
  CLIPFLOW_S3_SECRET_ACCESS_KEY=local-example-only-change-me \
  node --test dist/integration/object-storage-runtime.integration.test.js
TEST_DATABASE_URL="$database_url" \
  CLIPFLOW_ARTIFACT_STORAGE_BACKEND=s3 \
  CLIPFLOW_ARTIFACT_BUCKET=clipflow-artifacts \
  CLIPFLOW_ARTIFACT_PREFIX=integration-artifacts \
  CLIPFLOW_S3_ENDPOINT="http://${minio_host}:9000" \
  CLIPFLOW_S3_REGION=us-east-1 \
  CLIPFLOW_S3_ACCESS_KEY_ID=local-example-admin \
  CLIPFLOW_S3_SECRET_ACCESS_KEY=local-example-only-change-me \
  node --test dist/integration/artifact-storage-migration.integration.test.js
TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  TEST_VERTICAL_FIXTURE="$fixture_dir/vertical.mp4" \
  TEST_AUDIO_FIXTURE="$fixture_dir/audio.wav" \
  TEST_SILENT_FIXTURE="$fixture_dir/silent.mp4" \
  TEST_SAR_FIXTURE="$fixture_dir/sar.mp4" \
  TEST_BANNER_FIXTURE="$fixture_dir/banner.png" \
  TEST_BROKEN_PNG_FIXTURE="$fixture_dir/broken.png" \
  TEST_BROKEN_CLIP_FIXTURE="$fixture_dir/broken-clip.mp4" \
  node --test dist/integration/media-tools.integration.test.js

fake_episode_selector="$fixture_dir/fake-episode-selector"
cat > "$fake_episode_selector" <<'SCRIPT'
#!/usr/bin/python3
import json
import sys
from pathlib import Path

assert sys.argv[1] == "-I" and Path(sys.argv[2]).name == "select-scenes.py"
source = json.loads(Path(sys.argv[3]).read_text())
assert source["genre"] in ("series", "standup") and source["durationMs"] >= 128000
assert source["count"] == 2 and source["minSeconds"] == 5 and source["maxSeconds"] == 10
assert source["model"] == "moonshotai/kimi-k3.1-pro"
width, height = source["width"], source["height"]
result = []
for rank, offset in enumerate((0, 2), 1):
    sentences = source["segments"][offset:offset + 2]
    start, end = sentences[0]["startMs"], sentences[-1]["endMs"]
    mode = source.get("framing", "face")
    boxes = (
        [{"startMs": start, "x": (width - 50) // 2, "y": 0, "width": 50, "height": height}]
        if mode == "center"
        else [{"startMs": start, "x": 30, "y": 0, "width": 50, "height": height},
              {"startMs": start + 2000, "x": 60, "y": 0, "width": 50, "height": height}]
    )
    result.append({
        "id": f"test-scene-{rank}", "rank": rank, "title": "Test scene",
        "startMs": start, "endMs": end, "hookStartMs": start,
        "punchlineStartMs": sentences[1]["startMs"], "lastSentenceEndMs": end,
        "sentences": sentences,
        "framing": {"mode": mode, "sourceWidth": width, "sourceHeight": height, "boxes": boxes},
    })
print(json.dumps(result))
SCRIPT
chmod 755 "$fake_episode_selector"

api_port="$((31000 + $$ % 10000))"
start_api() {
  env -u OPENROUTER_API_KEY \
    CLIPFLOW_ASR_PYTHON="${1:-${CLIPFLOW_TEST_ASR_PYTHON:-$fake_asr_dir/python}}" \
    CLIPFLOW_WHISPER_MODEL_DIR="${CLIPFLOW_TEST_WHISPER_MODEL_DIR:-$fake_asr_dir}" \
    DATABASE_URL="$database_url" \
    CLIPFLOW_OPERATOR_ID=operator-1 CLIPFLOW_OPERATOR_TOKEN=local-integration-token \
    CLIPFLOW_ARTIFACT_DIR="$fixture_dir/objects" \
    CLIPFLOW_MATERIALIZED_DIR="$fixture_dir/materialized" \
    CLIPFLOW_ARTIFACT_STORAGE_BACKEND=s3 \
    CLIPFLOW_ARTIFACT_BUCKET=clipflow-artifacts \
    CLIPFLOW_ARTIFACT_PREFIX=integration-artifacts \
    CLIPFLOW_STAGING_DIR="$fixture_dir/staging" \
    CLIPFLOW_PREVIEW_DIR="$fixture_dir/previews" \
    CLIPFLOW_UPLOAD_DIR="$fixture_dir/uploads" \
    CLIPFLOW_JOB_DIR="$fixture_dir/jobs" \
    CLIPFLOW_MODEL_CACHE_DIR="$fixture_dir/models" \
    CLIPFLOW_MAX_UPLOAD_BYTES=4194304 \
    CLIPFLOW_CHUNK_SIZE_BYTES=65536 \
    CLIPFLOW_MAX_S3_BYTES=4194304 \
    CLIPFLOW_S3_ENDPOINT="http://${minio_host}:9000" \
    CLIPFLOW_S3_REGION=us-east-1 \
    CLIPFLOW_S3_ACCESS_KEY_ID=local-example-admin \
    CLIPFLOW_S3_SECRET_ACCESS_KEY=local-example-only-change-me \
    CLIPFLOW_S3_FORCE_PATH_STYLE=true \
    CLIPFLOW_SOURCE_URL_KEY="$source_url_key" \
    CLIPFLOW_SOURCE_URL_KEY_ID=integration-v1 \
    CLIPFLOW_REMOTE_MAX_BYTES=4194304 \
    CLIPFLOW_REMOTE_TIMEOUT_MS=30000 \
    CLIPFLOW_REMOTE_IDLE_TIMEOUT_MS=10000 \
    CLIPFLOW_CLIPYYY_BIN="$fake_clipyyy_dir/clipyyy" \
    PORT="$api_port" \
    node dist/main.js >> "$fixture_dir/api.log" 2>&1 &
  api_pid="$!"
  for _ in {1..30}; do
    if curl --silent --fail "http://127.0.0.1:${api_port}/health" >/dev/null; then break; fi
    sleep 1
  done
  curl --silent --fail "http://127.0.0.1:${api_port}/health" >/dev/null
}

start_worker() {
  env OPENROUTER_API_KEY=local-episode-fixture-only \
    CLIPFLOW_SCENE_PYTHON="$fake_episode_selector" \
    CLIPFLOW_ASR_PYTHON="${CLIPFLOW_TEST_ASR_PYTHON:-$fake_asr_dir/python}" \
    CLIPFLOW_WHISPER_MODEL_DIR="${CLIPFLOW_TEST_WHISPER_MODEL_DIR:-$fake_asr_dir}" \
    DATABASE_URL="$database_url" \
    CLIPFLOW_ARTIFACT_DIR="$fixture_dir/objects" \
    CLIPFLOW_MATERIALIZED_DIR="$fixture_dir/materialized" \
    CLIPFLOW_ARTIFACT_STORAGE_BACKEND=s3 \
    CLIPFLOW_ARTIFACT_BUCKET=clipflow-artifacts \
    CLIPFLOW_ARTIFACT_PREFIX=integration-artifacts \
    CLIPFLOW_JOB_DIR="$fixture_dir/jobs" \
    CLIPFLOW_STAGING_DIR="$fixture_dir/staging" \
    CLIPFLOW_UPLOAD_DIR="$fixture_dir/uploads" \
    CLIPFLOW_S3_ENDPOINT="http://${minio_host}:9000" \
    CLIPFLOW_S3_REGION=us-east-1 \
    CLIPFLOW_S3_ACCESS_KEY_ID=local-example-admin \
    CLIPFLOW_S3_SECRET_ACCESS_KEY=local-example-only-change-me \
    CLIPFLOW_S3_FORCE_PATH_STYLE=true \
    CLIPFLOW_MAX_UPLOAD_BYTES=4194304 \
    CLIPFLOW_CHUNK_SIZE_BYTES=65536 \
    CLIPFLOW_SOURCE_URL_KEY="$source_url_key" \
    CLIPFLOW_SOURCE_URL_KEY_ID=integration-v1 \
    CLIPFLOW_WORKER_LEASE_MS=1000 \
    CLIPFLOW_WORKER_HEARTBEAT_MS=250 \
    CLIPFLOW_WORKER_POLL_MS=50 \
    node dist/worker.js >> "$fixture_dir/worker.log" 2>&1 &
  worker_pid="$!"
  for _ in {1..30}; do
    if grep -q 'ClipFlow worker .* started' "$fixture_dir/worker.log" 2>/dev/null; then break; fi
    sleep 1
  done
  grep -q 'ClipFlow worker .* started' "$fixture_dir/worker.log"
}

start_api "$fixture_dir/unavailable-asr-python"
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_A06_FIXTURE="$fixture_dir/a06.mp4" \
  TEST_A06_CERT_FILE="$fixture_dir/a06-fixture-cert.pem" \
  TEST_A06_KEY_FILE="$fixture_dir/a06-fixture-key.pem" \
  TEST_A06_ARTIFACT_DIR="$fixture_dir/objects" \
  TEST_A06_STAGING_DIR="$fixture_dir/staging" \
  TEST_A06_WORKER_ENTRY="$PWD/dist/integration/a06-test-worker.js" \
  TEST_S3_ENDPOINT="http://${minio_host}:9000" \
  TEST_S3_REGION=us-east-1 \
  TEST_S3_ACCESS_KEY=local-example-admin \
  TEST_S3_SECRET_KEY=local-example-only-change-me \
  CLIPFLOW_SOURCE_URL_KEY="$source_url_key" \
  CLIPFLOW_SOURCE_URL_KEY_ID=integration-v1 \
  node --test dist/integration/api-remote-source.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  node --test dist/integration/api-remote.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  node --test dist/integration/api-source-replace.integration.test.js
docker exec -i "${project}-postgres-1" psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow \
  -c "UPDATE pipeline_steps SET status = 'cancelled', next_attempt_at = NULL, updated_at = now() WHERE stage = 'remoteFetch' AND status = 'queued'"
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  TEST_SHORT_FIXTURE="$fixture_dir/short.mp4" \
  TEST_VFR_FIXTURE="$fixture_dir/vfr.mp4" \
  node --test dist/integration/api-highlights.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_CANDIDATE_FIXTURE="$fixture_dir/candidate-source.mp4" \
  node --test dist/integration/api-clip-candidates.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_AUDIO_FIXTURE="$fixture_dir/audio.wav" \
  node --test dist/integration/api-transcripts.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  TEST_VFR_FIXTURE="$fixture_dir/vfr.mp4" \
  node --test dist/integration/api-previews.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_RENDER_STAGING_DIR="$fixture_dir/staging" \
  node --test dist/integration/api-render.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  TEST_SHORT_FIXTURE="$fixture_dir/short.mp4" \
  TEST_AUDIO_FIXTURE="$fixture_dir/audio.wav" \
  TEST_VERTICAL_FIXTURE="$fixture_dir/vertical.mp4" \
  TEST_MAX_UPLOAD_BYTES=4194304 \
  TEST_CLIPYYY_ARGS_FILE="$fake_clipyyy_dir/args.txt" \
  TEST_CLIPYYY_ENV_FILE="$fake_clipyyy_dir/env.txt" \
  TEST_STATE_FILE="$fixture_dir/state.json" \
  TEST_S3_ENDPOINT="http://${minio_host}:9000" \
  TEST_S3_REGION=us-east-1 \
  TEST_S3_ACCESS_KEY=local-example-admin \
  TEST_S3_SECRET_KEY=local-example-only-change-me \
  node --test dist/modules/access/api.integration.test.js dist/integration/api-media.integration.test.js

kill "$api_pid"
wait "$api_pid" >/dev/null 2>&1 || true
api_pid=""
start_api
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_STATE_FILE="$fixture_dir/state.json" \
  TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  TEST_SHORT_FIXTURE="$fixture_dir/short.mp4" \
  TEST_AUDIO_FIXTURE="$fixture_dir/audio.wav" \
  TEST_VERTICAL_FIXTURE="$fixture_dir/vertical.mp4" \
  node --test dist/integration/api-restart.integration.test.js

start_worker
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_MULTI_AUDIO_FIXTURE="$fixture_dir/multi-audio.mp4" \
  TEST_REAL_ASR_FIXTURE="${TEST_REAL_ASR_FIXTURE:-}" \
  TEST_ASR_MODE="${TEST_ASR_MODE:-fake}" \
  node --test dist/integration/api-recognition.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  node --test dist/integration/api-background-copy.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_DATABASE_URL="$database_url" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  CLIPFLOW_ARTIFACT_STORAGE_BACKEND=s3 \
  CLIPFLOW_ARTIFACT_BUCKET=clipflow-artifacts \
  CLIPFLOW_ARTIFACT_PREFIX=integration-artifacts \
  CLIPFLOW_S3_ENDPOINT="http://${minio_host}:9000" \
  CLIPFLOW_S3_REGION=us-east-1 \
  CLIPFLOW_S3_ACCESS_KEY_ID=local-example-admin \
  CLIPFLOW_S3_SECRET_ACCESS_KEY=local-example-only-change-me \
  CLIPFLOW_S3_FORCE_PATH_STYLE=true \
  TEST_MEDIA_FIXTURE="$fixture_dir/full.mp4" \
  TEST_VERTICAL_FIXTURE="$fixture_dir/vertical.mp4" \
  TEST_BANNER_BASE_FIXTURE="$fixture_dir/banner-base.mp4" \
  node --test dist/integration/api-library.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_VERTICAL_FIXTURE="$fixture_dir/vertical.mp4" \
  node --test dist/integration/api-direct-clip.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_VERTICAL_FIXTURE="$fixture_dir/vertical.mp4" \
  node --test dist/integration/api-catalog.integration.test.js
TEST_API_URL="http://127.0.0.1:${api_port}" \
  TEST_OPERATOR_TOKEN=local-integration-token \
  TEST_VERTICAL_FIXTURE="$fixture_dir/vertical.mp4" \
  TEST_BANNER_FIXTURE="$fixture_dir/banner.png" \
  TEST_BANNER_BASE_FIXTURE="$fixture_dir/banner-base.mp4" \
  TEST_BANNER_VIDEO_FIXTURE="$fixture_dir/banner-key.mp4" \
  TEST_REAL_BANNER_VIDEO="${TEST_REAL_BANNER_VIDEO:-}" \
  TEST_INSERT_BASE_FIXTURE="$fixture_dir/insert-base.mp4" \
  TEST_SILENT_INSERT_FIXTURE="$fixture_dir/silent.mp4" \
  TEST_EPISODE_SOURCE="$fixture_dir/insert-base.mp4" \
  TEST_REAL_INSERT_VIDEO="${TEST_REAL_INSERT_VIDEO:-}" \
  TEST_ASR_MODE="${TEST_ASR_MODE:-fake}" \
  TEST_WORKSPACE=1 TEST_WORKSPACE_AUDIO="$fixture_dir/workspace-mix.wav" \
  node --test dist/integration/api-background-render.integration.test.js

for route in /media /media/materials /queue/example /review/example /publications /presets/new /channels/example; do
  curl --silent --fail "http://127.0.0.1:${api_port}${route}" | grep -q '<div id="root"></div>'
done
test "$(curl --silent --output /dev/null --write-out '%{http_code}' "http://127.0.0.1:${api_port}/api/v1/nonexistent")" = 404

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

ffprobe -v error -show_entries stream=codec_type -of csv=p=0 "$fixture_dir/short.mp4" > "$fixture_dir/streams.txt"
test "$(wc -l < "$fixture_dir/streams.txt")" -eq 2
ffmpeg -hide_banner -loglevel error -i "$fixture_dir/short.mp4" -f null -
