import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  ClipEngineError,
  type ClipEngineRequest,
  PRIMARY_CLIP_MODEL,
} from '../../modules/sources/clip-production.js';
import { MediaResourceManager } from '../process/media-resources.js';
import { ClipyyyAdapter } from './clipyyy-adapter.js';

type FakeMode =
  | 'ok'
  | 'traversal'
  | 'bad-json'
  | 'failed-status'
  | 'fail'
  | 'forbidden-report'
  | 'sleep';

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function fakeScript(
  root: string,
  mode: FakeMode,
): Promise<{ path: string; debugArgs: string; debugEnv: string }> {
  const path = join(root, `clipyyy-${mode}`);
  const debugArgs = join(root, 'debug.args');
  const debugEnv = join(root, 'debug.env');
  const actions: Record<FakeMode, string[]> = {
    ok: [
      'mkdir -p "$out"',
      `printf 'fake mp4' > "$out/clip-01.mp4"`,
      `printf '{"run_id":"run-1","status":"completed","clips":[{"id":"clip-1","rank":1,"status":"ready","title":"Сцена","post_title":"Заголовок","caption":"Описание","hashtags":["#тест"],"start_seconds":1.25,"end_seconds":6.5,"duration_seconds":5.25,"file":"%s"}]}\\n' "$out/clip-01.mp4"`,
    ],
    traversal: [
      `printf 'outside' > ${shellQuote(join(root, 'outside.mp4'))}`,
      `printf '{"run_id":"run-2","status":"completed","clips":[{"id":"clip-1","rank":1,"status":"ready","start_seconds":1,"end_seconds":2,"file":%s}]}\\n' ${shellQuote(JSON.stringify(join(root, 'outside.mp4')))}`,
    ],
    'bad-json': ["printf 'not json\\n'"],
    'failed-status': [
      `printf '{"run_id":"run-3","status":"failed","error":"provider failed","clips":[]}\\n'`,
    ],
    fail: [
      `printf 'provider failed with %s\\n' "\${OPENROUTER_API_KEY:-missing}" >&2`,
      'exit 3',
    ],
    'forbidden-report': [
      `printf '{"run_id":"run-4","status":"completed","model":"google/gemini-3.8-flash","clips":[{"status":"ready","file":"/tmp/x.mp4","start_seconds":1,"end_seconds":2}]}\\n'`,
    ],
    sleep: ['sleep 5'],
  };
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `if [[ "\${1:-}" == "--version" ]]; then`,
    "  printf 'clipyyy 0.1.0\\n'",
    '  exit 0',
    'fi',
    `printf '%s\\n' "$@" > ${shellQuote(debugArgs)}`,
    `printf '%s\\n' "\${CLIPYYY_HOME:-}" "\${CLIPYYY_LLM_MODEL:-}" "\${CLIPYYY_LLM_PROVIDER:-}" "\${OPENROUTER_API_KEY:-missing}" > ${shellQuote(debugEnv)}`,
    'out=""',
    'while [[ $# -gt 0 ]]; do',
    '  case "$1" in',
    '    --out) out="$2"; shift 2 ;;',
    '    *) shift ;;',
    '  esac',
    'done',
    ...actions[mode],
    '',
  ];
  await writeFile(path, lines.join('\n'));
  await chmod(path, 0o755);
  return { path, debugArgs, debugEnv };
}

function requestFor(root: string): ClipEngineRequest {
  return {
    sourcePath: join(root, 'source.mp4'),
    jobDirectory: join(root, 'job'),
    modelCacheDirectory: join(root, 'model-cache'),
    model: PRIMARY_CLIP_MODEL,
    count: 1,
    minSeconds: 5,
    maxSeconds: 30,
    aspect: '9:16',
    language: 'ru',
    whisperModel: 'tiny',
  };
}

describe('clipyyy adapter', () => {
  it('runs without a shell, overrides the model, isolates home and validates JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-clipyyy-'));
    try {
      const fake = await fakeScript(root, 'ok');
      const fakeSecret = 'sk-test-secret';
      const adapter = new ClipyyyAdapter({
        binaryPath: fake.path,
        openRouterApiKey: fakeSecret,
        timeoutMs: 5_000,
      });
      const result = await adapter.produce(requestFor(root));
      assert.equal(result.engine.version, '0.1.0');
      assert.equal(
        result.engine.revision,
        'fb45e2b0efc300e8f5a090618dc4f4a3c61016e2',
      );
      assert.equal(result.model, PRIMARY_CLIP_MODEL);
      assert.equal(result.provider, 'unknown');
      assert.deepEqual(result.cost, { status: 'unknown' });
      assert.equal(result.clips[0]?.startMs, 1250);
      assert.equal(result.clips[0]?.endMs, 6500);
      assert.equal(result.clips[0]?.durationMs, 5250);

      const args = (await readFile(fake.debugArgs, 'utf8')).trim().split('\n');
      assert.equal(args[0], 'clip');
      assert.ok(args.includes('--model'));
      assert.equal(args[args.indexOf('--model') + 1], PRIMARY_CLIP_MODEL);
      assert.ok(args.includes('--json'));
      assert.ok(args.includes('--out'));
      assert.ok(!args.includes('serve'));
      assert.ok(!args.join(' ').includes(fakeSecret));

      const env = (await readFile(fake.debugEnv, 'utf8')).trim().split('\n');
      assert.equal(env[0], join(root, 'job', 'clipyyy-home'));
      assert.equal(env[1], PRIMARY_CLIP_MODEL);
      assert.equal(env[2], 'openrouter');
      assert.equal(env[3], fakeSecret);
      const models = await lstat(join(root, 'job', 'clipyyy-home', 'models'));
      assert.equal(models.isSymbolicLink(), true);
      assert.equal(
        await readlink(join(root, 'job', 'clipyyy-home', 'models')),
        join(root, 'model-cache'),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects the upstream default and output paths outside the output directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-clipyyy-'));
    try {
      const fake = await fakeScript(root, 'ok');
      const adapter = new ClipyyyAdapter({ binaryPath: fake.path });
      await assert.rejects(
        () =>
          adapter.produce({
            ...requestFor(root),
            model: 'google/gemini-3.8-flash' as never,
          }),
        (error: unknown) =>
          error instanceof ClipEngineError && error.code === 'FORBIDDEN_MODEL',
      );
      const traversal = await fakeScript(root, 'traversal');
      await assert.rejects(
        () =>
          new ClipyyyAdapter({ binaryPath: traversal.path }).produce(
            requestFor(root),
          ),
        (error: unknown) =>
          error instanceof ClipEngineError &&
          error.code === 'UNSAFE_OUTPUT_PATH',
      );
      const forbidden = await fakeScript(root, 'forbidden-report');
      await assert.rejects(
        () =>
          new ClipyyyAdapter({ binaryPath: forbidden.path }).produce(
            requestFor(root),
          ),
        (error: unknown) =>
          error instanceof ClipEngineError && error.code === 'FORBIDDEN_MODEL',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports malformed JSON, provider failures and redacts the API key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-clipyyy-'));
    try {
      const bad = await fakeScript(root, 'bad-json');
      await assert.rejects(
        () =>
          new ClipyyyAdapter({ binaryPath: bad.path }).produce(
            requestFor(root),
          ),
        (error: unknown) =>
          error instanceof ClipEngineError && error.code === 'INVALID_OUTPUT',
      );
      const failed = await fakeScript(root, 'failed-status');
      await assert.rejects(
        () =>
          new ClipyyyAdapter({ binaryPath: failed.path }).produce(
            requestFor(root),
          ),
        (error: unknown) =>
          error instanceof ClipEngineError && error.code === 'FAILED',
      );
      const fail = await fakeScript(root, 'fail');
      const secret = 'sk-test-redaction';
      await assert.rejects(
        () =>
          new ClipyyyAdapter({
            binaryPath: fail.path,
            openRouterApiKey: secret,
          }).produce(requestFor(root)),
        (error: unknown) =>
          error instanceof ClipEngineError &&
          error.code === 'FAILED' &&
          error.stderr?.includes('[REDACTED]') === true &&
          !error.stderr.includes(secret),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces timeout and cancellation for the process tree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-clipyyy-'));
    try {
      const slow = await fakeScript(root, 'sleep');
      await assert.rejects(
        () =>
          new ClipyyyAdapter({
            binaryPath: slow.path,
            timeoutMs: 80,
            killGraceMs: 50,
          }).produce(requestFor(root)),
        (error: unknown) =>
          error instanceof ClipEngineError && error.code === 'TIMEOUT',
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 60);
      await assert.rejects(
        () =>
          new ClipyyyAdapter({
            binaryPath: slow.path,
            timeoutMs: 5_000,
            killGraceMs: 50,
          }).produce({ ...requestFor(root), signal: controller.signal }),
        (error: unknown) =>
          error instanceof ClipEngineError && error.code === 'CANCELLED',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects insufficient disk space before starting the binary', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-clipyyy-'));
    try {
      const fake = await fakeScript(root, 'ok');
      const resources = new MediaResourceManager({
        minFreeBytes: 100,
        freeBytes: async () => 0,
      });
      await assert.rejects(
        () =>
          new ClipyyyAdapter({ binaryPath: fake.path, resources }).produce(
            requestFor(root),
          ),
        (error: unknown) =>
          error instanceof ClipEngineError &&
          error.code === 'OUTPUT_LIMIT' &&
          error.detail === 'DISK_SPACE_INSUFFICIENT',
      );
      assert.equal(await stat(fake.debugArgs).catch(() => null), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('removes only stale orphaned job directories before a run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-clipyyy-'));
    try {
      const fake = await fakeScript(root, 'ok');
      const jobs = join(root, 'jobs');
      const jobDirectory = join(jobs, '00000000-0000-4000-8000-000000000001');
      const orphan = join(jobs, '00000000-0000-4000-8000-000000000002');
      const unrelated = join(jobs, 'notes');
      await mkdir(orphan, { recursive: true });
      await mkdir(unrelated, { recursive: true });
      await writeFile(join(orphan, 'old.tmp'), 'old');
      await writeFile(join(unrelated, 'keep.txt'), 'keep');
      const oldSeconds = (Date.now() - 2 * 60 * 60_000) / 1000;
      await utimes(orphan, oldSeconds, oldSeconds);
      await new ClipyyyAdapter({ binaryPath: fake.path }).produce({
        ...requestFor(root),
        jobDirectory,
      });
      await assert.rejects(() => stat(orphan));
      await stat(unrelated);
      await stat(jobDirectory);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
