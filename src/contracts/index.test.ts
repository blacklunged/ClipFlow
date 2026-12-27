import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  ContractError,
  parseArtifact,
  parseEditSpec,
  parseHighlight,
  parsePipelineStep,
  parseTranscript,
} from './index.js';

const sha256 = '0'.repeat(64);
const examples = {
  artifact: {
    schemaVersion: 1,
    kind: 'artifact',
    id: 'artifact-1',
    mediaType: 'video/mp4',
    sizeBytes: 1,
    sha256,
  },
  transcript: {
    schemaVersion: 1,
    kind: 'transcript',
    id: 'transcript-1',
    revision: 1,
    audioArtifactId: 'artifact-1',
    timeBase: 'source',
    segments: [{ startMs: 120000, endMs: 121000, text: 'Привет' }],
  },
  editSpec: {
    schemaVersion: 1,
    kind: 'editSpec',
    id: 'edit-1',
    highlightRef: { id: 'highlight-1', revision: 1 },
    sourceArtifactId: 'artifact-1',
    outputDurationMs: 45000,
    profileRef: 'vertical-1080-v1',
    inputFiles: [{ id: 'artifact-1', sha256, sizeBytes: 1 }],
    timeMap: [
      {
        inputFileId: 'artifact-1',
        sourceStartMs: 0,
        sourceEndMs: 45000,
        outputStartMs: 0,
        outputEndMs: 45000,
      },
    ],
    effects: [],
  },
  pipelineStep: {
    schemaVersion: 1,
    kind: 'pipelineStep',
    id: 'step-1',
    workId: 'work-1',
    operation: 'render',
    mode: 'manual',
    status: 'waiting',
    inputRefs: [{ id: 'edit-1', revision: 1 }],
  },
};

const load = (name: string): unknown =>
  JSON.parse(readFileSync(`docs/contracts/examples/${name}.json`, 'utf8'));

describe('contract examples', () => {
  it('accepts minimal examples', () => {
    parseArtifact(examples.artifact);
    parseHighlight(load('scene'));
    parseTranscript(examples.transcript);
    parseEditSpec(examples.editSpec);
    parsePipelineStep(examples.pipelineStep);
  });

  it('accepts boundary examples', () => {
    parseArtifact({ ...examples.artifact, sizeBytes: 0 });
    parseHighlight(load('scene-boundary'));
    parseTranscript({ ...examples.transcript, segments: [] });
    parseEditSpec({
      ...examples.editSpec,
      outputDurationMs: 1,
      timeMap: [
        { ...examples.editSpec.timeMap[0], sourceEndMs: 1, outputEndMs: 1 },
      ],
    });
    parsePipelineStep({ ...examples.pipelineStep, inputRefs: [] });
  });

  it('accepts the optional composition layout in an imported EditSpec', () => {
    const layout = { kind: 'cover', focusX: 0.25, focusY: 0.5, zoom: 2 };
    const spec = { ...examples.editSpec, layout };
    const parsed = parseEditSpec(spec);
    assert.deepEqual(parsed.layout, layout);
    assert.notEqual(parsed.layout, layout);
    assert.throws(
      () => parseEditSpec({ ...spec, layout: { ...layout, focusX: 1.1 } }),
      (error: unknown) =>
        error instanceof ContractError &&
        error.field === 'editSpec.layout.focusX',
    );
  });

  it('rejects invalid examples', () => {
    assert.throws(
      () => parseArtifact({ ...examples.artifact, sha256: 'bad' }),
      ContractError,
    );
    assert.throws(() => parseHighlight(load('scene-invalid')), ContractError);
    assert.throws(
      () =>
        parseTranscript({
          ...examples.transcript,
          segments: [{ startMs: 1.5, endMs: 2, text: 'x' }],
        }),
      ContractError,
    );
    assert.throws(
      () => parseEditSpec({ ...examples.editSpec, outputDurationMs: 1.5 }),
      ContractError,
    );
    assert.throws(
      () =>
        parsePipelineStep({
          ...examples.pipelineStep,
          inputRefs: [{ id: 'x', revision: 0 }],
        }),
      ContractError,
    );
  });

  it('rejects unknown versions for every format', () => {
    const cases: [unknown, (value: unknown) => unknown][] = [
      [examples.artifact, parseArtifact],
      [load('scene'), parseHighlight],
      [examples.transcript, parseTranscript],
      [examples.editSpec, parseEditSpec],
      [examples.pipelineStep, parsePipelineStep],
    ];
    for (const [value, parse] of cases) {
      assert.throws(
        () =>
          parse({ ...(value as Record<string, unknown>), schemaVersion: 2 }),
        (error: unknown) =>
          error instanceof ContractError &&
          error.code === 'UNSUPPORTED_SCHEMA_VERSION',
      );
    }
  });
});
