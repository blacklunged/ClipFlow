import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { ObjectStorageError } from '../../contracts/object-storage.js';
import type { AcceptedObject } from '../../modules/sources/accepted-object.js';
import type { ArtifactContentReader } from '../storage/artifact-content-reader.js';
import { sendPreviewBytes } from './range-stream.js';

export async function sendArtifactBytes(
  request: IncomingMessage,
  response: ServerResponse,
  artifact: AcceptedObject,
  reader: ArtifactContentReader,
) {
  try {
    await sendPreviewBytes(
      request,
      response,
      {
        mediaType: artifact.mediaType ?? 'application/octet-stream',
        sizeBytes: artifact.sizeBytes,
        etag: `"${artifact.sha256}"`,
        openRange: async (startBytes, endBytes, signal) =>
          Readable.from(
            await reader.openRange(artifact, { startBytes, endBytes }, signal),
          ),
      },
      { cacheControl: 'private, no-store' },
    );
  } catch (error) {
    if (
      ((error as NodeJS.ErrnoException).code === 'ENOENT' ||
        (error instanceof Error && error.message === 'NOT_FOUND') ||
        (error instanceof ObjectStorageError && error.code === 'NOT_FOUND')) &&
      !response.headersSent
    ) {
      response.statusCode = 404;
      response.end();
      return;
    }
    throw error;
  }
}
