import { createReadStream } from 'node:fs';
import { basename, extname } from 'node:path';
import { Readable } from 'node:stream';
import {
  isValidObjectKey,
  type ObjectRef,
  type ObjectStorage,
  ObjectStorageError,
  validateObjectRef,
} from '../../contracts/object-storage.js';
import type {
  PreviewBlobStorage,
  StoredPreviewBlob,
} from '../../modules/sources/previews/preview-media.js';

const marker = 's3-preview:';
const mediaTypes: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.cfvfr': 'application/vnd.clipflow.vfr-index',
};

function decode(key: string) {
  return validateObjectRef(
    JSON.parse(
      Buffer.from(key.slice(marker.length), 'base64url').toString('utf8'),
    ) as ObjectRef,
  );
}

// Each stored cache key pins the object version, digest and length for range reads.
export class ObjectPreviewBlobStore implements PreviewBlobStorage {
  constructor(
    private readonly store: ObjectStorage,
    private readonly prefix: string,
    private readonly legacy: PreviewBlobStorage,
  ) {}

  async write(key: string, bytes: Uint8Array): Promise<StoredPreviewBlob> {
    return this.upload(key, Readable.from([bytes]), bytes.byteLength);
  }

  async writeFile(key: string, path: string): Promise<StoredPreviewBlob> {
    return this.upload(key, createReadStream(path));
  }

  private async upload(
    key: string,
    body: AsyncIterable<Uint8Array>,
    sizeBytes?: number,
  ) {
    const remoteKey = `${this.prefix}/previews/${key}`;
    if (!isValidObjectKey(remoteKey))
      throw new ObjectStorageError('INVALID_REQUEST', 'preview key');
    const ref = await this.store.put({
      id: basename(key),
      key: remoteKey,
      mediaType: mediaTypes[extname(key)] ?? 'application/octet-stream',
      sizeBytes,
      body,
    });
    return {
      storageKey:
        marker + Buffer.from(JSON.stringify(ref)).toString('base64url'),
      sizeBytes: ref.sizeBytes,
      sha256: ref.sha256,
    };
  }

  async read(key: string): Promise<Buffer> {
    if (!key.startsWith(marker)) return this.legacy.read(key);
    const ref = decode(key);
    if (!ref.sizeBytes) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    for await (const chunk of this.store.openRange(ref, {
      startBytes: 0,
      endBytes: ref.sizeBytes - 1,
    }))
      chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks, ref.sizeBytes);
  }

  async openRange(
    key: string,
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Promise<Readable> {
    if (!key.startsWith(marker))
      return this.legacy.openRange(key, start, end, signal);
    const ref = decode(key);
    return Readable.from(
      this.store.openRange(ref, { startBytes: start, endBytes: end }, signal),
    );
  }

  async remove(key: string): Promise<void> {
    if (!key.startsWith(marker)) return this.legacy.remove(key);
    await this.store.remove(decode(key)).catch((error: unknown) => {
      if (!(error instanceof ObjectStorageError && error.code === 'NOT_FOUND'))
        throw error;
    });
  }
}
