import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GoogleYouTubeUploadProvider } from './google-youtube-upload-provider.js';
import {
  VideoUploadError,
  type VideoUploadMetadata,
  type VideoUploadSource,
} from '../../modules/publications/video-upload-provider.js';

const metadata: VideoUploadMetadata = {
  title: 'Pilot clip',
  description: 'Approved test version',
  tags: ['pilot', 'shorts'],
  categoryId: '22',
  defaultLanguage: 'ru',
  defaultAudioLanguage: null,
  privacyStatus: 'private',
  publishAtUtc: null,
  selfDeclaredMadeForKids: false,
  containsSyntheticMedia: false,
  notifySubscribers: true,
};

function source(bytes: Uint8Array): VideoUploadSource {
  return {
    sizeBytes: bytes.byteLength,
    mediaType: 'video/mp4',
    async *open() {
      yield bytes;
    },
  };
}

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function jsonError(status: number, reason: string): Response {
  return new Response(JSON.stringify({ error: { errors: [{ reason }] } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('GoogleYouTubeUploadProvider', () => {
  it('starts a resumable session and stores the returned video id', async () => {
    const calls: Call[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (calls.length === 1)
        return new Response(null, {
          status: 200,
          headers: { location: 'https://upload.example/session-1' },
        });
      return new Response(
        JSON.stringify({ id: 'vid-1', status: { uploadStatus: 'uploaded' } }),
        { status: 200 },
      );
    };
    const provider = new GoogleYouTubeUploadProvider({
      fetchImpl,
      uploadEndpoint: 'https://youtube.example/upload/videos',
    });
    const outcome = await provider.insertVideo({
      accessToken: 'token-1',
      metadata,
      source: source(new Uint8Array([1, 2, 3, 4])),
    });
    assert.equal(outcome.kind, 'inserted');
    if (outcome.kind !== 'inserted') return;
    assert.equal(outcome.videoId, 'vid-1');

    assert.equal(calls.length, 2);
    const sessionCall = calls[0];
    assert.ok(sessionCall);
    assert.match(sessionCall.url, /uploadType=resumable/);
    assert.match(sessionCall.url, /part=snippet%2Cstatus/);
    const headers = sessionCall.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer token-1');
    assert.equal(headers['X-Upload-Content-Length'], '4');
    const body = JSON.parse(String(sessionCall.init.body)) as {
      snippet: { title: string };
      status: { selfDeclaredMadeForKids: boolean };
    };
    assert.equal(body.snippet.title, 'Pilot clip');
    assert.equal(body.status.selfDeclaredMadeForKids, false);

    const uploadCall = calls[1];
    assert.ok(uploadCall);
    assert.equal(uploadCall.init.method, 'PUT');
    assert.equal(uploadCall.url, 'https://upload.example/session-1');
    assert.equal(
      (uploadCall.init.headers as Record<string, string>)['Content-Length'],
      '4',
    );
  });

  it('maps quota errors before the session starts', async () => {
    const provider = new GoogleYouTubeUploadProvider({
      fetchImpl: async () => jsonError(403, 'quotaExceeded'),
    });
    await assert.rejects(
      provider.insertVideo({
        accessToken: 'token-1',
        metadata,
        source: source(new Uint8Array([1])),
      }),
      (error: unknown) =>
        error instanceof VideoUploadError &&
        error.code === 'YOUTUBE_QUOTA_EXCEEDED',
    );
  });

  it('resumes an existing session with a Content-Range header', async () => {
    const calls: Call[] = [];
    const provider = new GoogleYouTubeUploadProvider({
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return new Response(JSON.stringify({ id: 'vid-2' }), { status: 200 });
      },
    });
    const outcome = await provider.insertVideo({
      accessToken: 'token-1',
      metadata,
      source: source(new Uint8Array([1, 2, 3, 4])),
      resume: {
        sessionUri: 'https://upload.example/session-2',
        bytesUploaded: 2,
      },
    });
    assert.equal(outcome.kind, 'inserted');
    assert.equal(calls.length, 1);
    const resumeCall = calls[0];
    assert.ok(resumeCall);
    assert.equal(
      (resumeCall.init.headers as Record<string, string>)['Content-Range'],
      'bytes 2-3/4',
    );
  });

  it('parses the observation snapshot from videos.list', async () => {
    const provider = new GoogleYouTubeUploadProvider({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                id: 'vid-1',
                status: {
                  uploadStatus: 'processed',
                  privacyStatus: 'private',
                },
                processingDetails: {
                  processingStatus: 'succeeded',
                  processingProgress: {
                    partsTotal: 1,
                    partsProcessed: 1,
                    timeLeftMs: 0,
                  },
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    const snapshot = await provider.getVideoStatus({
      accessToken: 'token-1',
      videoId: 'vid-1',
    });
    assert.equal(snapshot?.uploadStatus, 'processed');
    assert.equal(snapshot?.processingStatus, 'succeeded');
    assert.equal(snapshot?.privacyStatus, 'private');
    assert.deepEqual(snapshot?.processingProgress, {
      partsTotal: 1,
      partsProcessed: 1,
      timeLeftMs: 0,
    });
  });
});
