import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type EpisodeSceneEngine,
  EpisodeSelectionError,
} from '../../modules/pipeline/background-episode-selection.js';
import { getRecipe } from '../../modules/recipes/recipes.js';
import {
  type ClipCandidate,
  ECONOMY_CLIP_MODEL,
  PRIMARY_CLIP_MODEL,
} from '../../modules/sources/clip-production.js';
import { runBoundedProcess } from '../process/bounded-process.js';
import { getDefaultMediaResourceManager } from '../process/media-resources.js';
import { markTemporaryPathActive } from '../process/temporary-artifacts.js';

const providerFailureCodes: Readonly<Record<number, string>> = {
  80: 'EPISODE_PROVIDER_ACCESS_DENIED',
  81: 'EPISODE_PROVIDER_PAYMENT_REQUIRED',
  82: 'EPISODE_PROVIDER_RATE_LIMITED',
  83: 'EPISODE_PROVIDER_HTTP_ERROR',
  84: 'EPISODE_PROVIDER_CONNECTION_FAILED',
  85: 'EPISODE_PROVIDER_INVALID_RESULT',
};

export class ClipyyyEpisodeSelector implements EpisodeSceneEngine {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly jobsRoot: string,
    private readonly timeoutMs: number,
  ) {}

  async select(
    input: Parameters<EpisodeSceneEngine['select']>[0],
    signal: AbortSignal,
  ): Promise<ClipCandidate[]> {
    const token = this.env.OPENROUTER_API_KEY;
    if (!token) throw new EpisodeSelectionError('EPISODE_MODEL_UNAVAILABLE');
    const root = resolve(this.jobsRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = await mkdtemp(join(root, 'episode-select-'));
    const release = markTemporaryPathActive(directory);
    try {
      const home = join(directory, 'clipyyy-home');
      await mkdir(home, { mode: 0o700 });
      const manifest = join(directory, 'input.json');
      await writeFile(
        manifest,
        JSON.stringify({
          ...input,
          ...(input.recipeId
            ? { recipePrompt: getRecipe(input.recipeId).prompt }
            : {}),
          sourcePath: resolve(input.sourcePath),
          faceModel: resolve(
            this.env.CLIPFLOW_MODEL_CACHE_DIR ?? './.clipflow/models',
            'blaze_face_short_range.tflite',
          ),
          model:
            input.selectionOptions?.model === 'deepseek'
              ? ECONOMY_CLIP_MODEL
              : PRIMARY_CLIP_MODEL,
        }),
        { mode: 0o600 },
      );
      const result = await runBoundedProcess(
        resolve(
          this.env.CLIPFLOW_SCENE_PYTHON ??
            this.env.CLIPFLOW_ASR_PYTHON ??
            '/opt/clipyyy/.venv/bin/python',
        ),
        ['-I', resolve('deploy/clipyyy/select-scenes.py'), manifest],
        {
          cwd: directory,
          env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            LANG: 'C.UTF-8',
            HOME: home,
            CLIPYYY_HOME: home,
            TMPDIR: directory,
            OPENROUTER_API_KEY: token,
          },
          signal,
          timeoutMs: this.timeoutMs,
          mediaResources: getDefaultMediaResourceManager(),
          resourcePath: directory,
          maxStdoutBytes: 2 * 1024 * 1024,
          maxStderrBytes: 128 * 1024,
        },
      );
      if (result.code === 78 || result.code === 79)
        throw new EpisodeSelectionError('EPISODE_MODEL_UNAVAILABLE');
      if (result.code !== 0)
        throw new EpisodeSelectionError(
          (result.code === null
            ? undefined
            : providerFailureCodes[result.code]) ?? 'EPISODE_ENGINE_FAILED',
        );
      const candidates: unknown = JSON.parse(result.stdout.toString('utf8'));
      if (
        !Array.isArray(candidates) ||
        candidates.length > input.count ||
        candidates.some(
          (item) => !item || typeof item !== 'object' || Array.isArray(item),
        )
      )
        throw new EpisodeSelectionError('EPISODE_ENGINE_INVALID_RESULT');
      // HighlightService validates every timecode, caption and crop box before accepting a scene.
      return candidates as ClipCandidate[];
    } finally {
      release();
      await rm(directory, { recursive: true, force: true });
    }
  }
}
