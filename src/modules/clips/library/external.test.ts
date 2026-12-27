import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AcceptedObject } from '../../sources/accepted-object.js';
import type { ArtifactWithLink } from '../../sources/work-artifacts.js';
import type {
  Mp4QualityChecker,
  Mp4QualityReport,
} from '../quality/mp4-quality.js';
import { inspectExternal, verifyClipBytes } from './external.js';

const bytes = Buffer.from('0000ftypisom0000external mp4 fixture');
const digest = createHash('sha256').update(bytes).digest('hex');
const probe = {
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationMs: 1000,
  startTimeMs: 0,
  sizeBytes: bytes.length,
  bitRate: 1,
  streams: [
    {
      index: 0,
      kind: 'video' as const,
      codec: 'h264',
      startTimeMs: 0,
      durationMs: 1000,
      width: 1080,
      height: 1920,
      frameRate: 30,
      averageFrameRate: 30,
      variableFrameRate: false,
      sampleAspectRatio: '1:1',
      displayAspectRatio: '9:16',
      rotationDegrees: 0,
      channels: null,
      sampleRate: null,
      attachedPicture: false,
    },
    {
      index: 1,
      kind: 'audio' as const,
      codec: 'aac',
      startTimeMs: 0,
      durationMs: 1000,
      width: null,
      height: null,
      frameRate: null,
      averageFrameRate: null,
      variableFrameRate: false,
      sampleAspectRatio: null,
      displayAspectRatio: null,
      rotationDegrees: null,
      channels: 2,
      sampleRate: 48000,
      attachedPicture: false,
    },
  ],
};
const passingReport: Mp4QualityReport = {
  passed: true,
  observed: {
    formatName: 'mp4',
    durationMs: 1000,
    videoDurationMs: 1000,
    audioDurationMs: 1000,
    hasVideo: true,
    hasAudio: true,
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioSilent: false,
  },
  findings: [],
};

function checker(report = passingReport): Mp4QualityChecker {
  return { inspect: async () => report } as unknown as Mp4QualityChecker;
}

describe('external clip verification', () => {
  it('verifies bytes and runs final MP4 quality checks', async () => {
    let invoked = false;
    const root = await mkdtemp(join(tmpdir(), 'clipflow-external-'));
    try {
      const storageKey = join(root, 'clip.mp4');
      await writeFile(storageKey, bytes);
      const artifact: AcceptedObject = {
        id: 'ok',
        storageKey,
        sizeBytes: bytes.length,
        sha256: digest,
      };
      await verifyClipBytes(artifact);
      const media = {
        artifact,
        link: {
          id: 'link',
          workId: 'work',
          artifactId: 'ok',
          role: 'video',
          origin: 'upload',
          originRef: null,
          filename: 'clip.mp4',
          actorId: 'actor',
          metadata: { probe },
          createdAt: new Date(0).toISOString(),
        },
      } satisfies ArtifactWithLink;
      const quality = passingReport;
      const testedChecker = {
        inspect: async () => {
          invoked = true;
          return quality;
        },
      } as unknown as Mp4QualityChecker;
      const result = await inspectExternal(media, testedChecker);
      assert.equal(result.passed, true);
      assert.equal(invoked, true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns a failed report for a bad external profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-external-'));
    try {
      const storageKey = join(root, 'clip.mp4');
      await writeFile(storageKey, bytes);
      const artifact: AcceptedObject = {
        id: 'bad',
        storageKey,
        sizeBytes: bytes.length,
        sha256: digest,
      };
      const media: ArtifactWithLink = {
        artifact,
        link: {
          id: 'link',
          workId: 'work',
          artifactId: 'bad',
          role: 'video',
          origin: 'upload',
          originRef: null,
          filename: 'clip.mp4',
          actorId: 'actor',
          metadata: {
            probe: {
              ...probe,
              streams: probe.streams.map((stream) =>
                stream.kind === 'video' ? { ...stream, height: 1080 } : stream,
              ),
            },
          },
          createdAt: new Date(0).toISOString(),
        },
      };
      const badDecodeReport: Mp4QualityReport = {
        ...passingReport,
        passed: false,
        findings: [
          {
            code: 'FULL_DECODE_FAILED',
            severity: 'error',
            message: 'private path detail',
          },
        ],
      };
      const result = await inspectExternal(media, checker(badDecodeReport));
      assert.equal(result.passed, false);
      assert.ok(result.findings.some((item) => item.message.includes('9:16')));
      assert.ok(!JSON.stringify(result).includes('private path detail'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects byte substitution without exposing the storage path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'clipflow-external-'));
    try {
      const storageKey = join(root, 'clip.mp4');
      await writeFile(storageKey, bytes);
      const artifact: AcceptedObject = {
        id: 'tampered',
        storageKey,
        sizeBytes: bytes.length,
        sha256: '0'.repeat(64),
      };
      const media: ArtifactWithLink = {
        artifact,
        link: {
          id: 'link',
          workId: 'work',
          artifactId: 'tampered',
          role: 'video',
          origin: 'upload',
          originRef: null,
          filename: 'clip.mp4',
          actorId: 'actor',
          metadata: { probe },
          createdAt: new Date(0).toISOString(),
        },
      };
      await assert.rejects(verifyClipBytes(artifact), {
        name: 'ClipBytesError',
      });
      const missing = { ...artifact, storageKey: join(root, 'missing.mp4') };
      await assert.rejects(verifyClipBytes(missing), {
        name: 'ClipBytesError',
      });
      await assert.rejects(inspectExternal(media, checker()), {
        name: 'ClipBytesError',
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
