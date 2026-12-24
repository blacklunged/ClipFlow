import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export interface StagedObject {
  readonly id: string;
  readonly status: 'staged';
  readonly tempPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface StageOptions {
  readonly signal?: AbortSignal;
  readonly expectedSizeBytes?: number;
  readonly expectedSha256?: string;
  readonly maxSizeBytes?: number;
}

export class StageError extends Error {
  constructor(
    readonly code: 'ABORTED' | 'SIZE_MISMATCH' | 'CHECKSUM_MISMATCH',
  ) {
    super(code);
  }
}

/** Writes a readable source into a private, unaccepted object. The caller must commit it separately. */
export async function stageObject(
  chunks: AsyncIterable<Uint8Array>,
  tempDirectory: string,
  options: StageOptions = {},
): Promise<StagedObject> {
  if (
    options.expectedSizeBytes !== undefined &&
    (!Number.isSafeInteger(options.expectedSizeBytes) ||
      options.expectedSizeBytes < 0)
  ) {
    throw new RangeError(
      'expectedSizeBytes must be a nonnegative safe integer',
    );
  }
  if (
    options.expectedSha256 !== undefined &&
    !/^[a-f0-9]{64}$/.test(options.expectedSha256)
  ) {
    throw new RangeError('expectedSha256 must be lowercase SHA-256 hex');
  }
  if (
    options.maxSizeBytes !== undefined &&
    (!Number.isSafeInteger(options.maxSizeBytes) || options.maxSizeBytes < 0)
  ) {
    throw new RangeError('maxSizeBytes must be a nonnegative safe integer');
  }

  await mkdir(tempDirectory, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const tempPath = join(tempDirectory, `${id}.part`);
  const file = await open(tempPath, 'wx', 0o600);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  try {
    for await (const chunk of chunks) {
      if (options.signal?.aborted) throw new StageError('ABORTED');
      if (!(chunk instanceof Uint8Array))
        throw new TypeError('source yielded a non-byte chunk');
      sizeBytes += chunk.byteLength;
      if (!Number.isSafeInteger(sizeBytes))
        throw new RangeError('object is too large');
      if (
        options.maxSizeBytes !== undefined &&
        sizeBytes > options.maxSizeBytes
      )
        throw new StageError('SIZE_MISMATCH');
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    if (options.signal?.aborted) throw new StageError('ABORTED');
    const sha256 = hash.digest('hex');
    if (
      options.expectedSizeBytes !== undefined &&
      sizeBytes !== options.expectedSizeBytes
    ) {
      throw new StageError('SIZE_MISMATCH');
    }
    if (
      options.expectedSha256 !== undefined &&
      sha256 !== options.expectedSha256
    ) {
      throw new StageError('CHECKSUM_MISMATCH');
    }
    await file.sync();
    await file.close();
    return { id, status: 'staged', tempPath, sizeBytes, sha256 };
  } catch (error) {
    await file.close();
    await unlink(tempPath);
    throw error;
  }
}
