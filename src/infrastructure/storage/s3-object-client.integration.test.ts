import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { S3ObjectClient } from './s3-object-client.js';
import { S3SourceError } from '../../modules/sources/s3-import.js';

const endpoint = process.env.TEST_S3_ENDPOINT;
const accessKeyId = process.env.TEST_S3_ACCESS_KEY;
const secretAccessKey = process.env.TEST_S3_SECRET_KEY;

async function readAll(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of body) parts.push(Buffer.from(part));
  return Buffer.concat(parts);
}

describe('S3 object client', {
  skip: !endpoint || !accessKeyId || !secretAccessKey,
}, () => {
  it('reads versions, detects missing keys and preserves object bytes', async () => {
    if (!endpoint || !accessKeyId || !secretAccessKey)
      throw new Error('S3 settings required');
    const client = new S3ObjectClient({
      endpoint,
      region: process.env.TEST_S3_REGION ?? 'us-east-1',
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      timeoutMs: 15_000,
    });
    const bucket = `clipflow-${randomUUID().replaceAll('-', '')}`;
    await client.createBucket(bucket);
    await client.enableVersioning(bucket);
    const firstBytes = Buffer.from('first S3 version');
    const secondBytes = Buffer.from('second S3 version');
    const first = await client.putObject(
      { bucket, key: 'media/source.mp4' },
      firstBytes,
      'video/mp4',
    );
    assert.ok(first.versionId);
    assert.equal(first.sizeBytes, firstBytes.length);
    const second = await client.putObject(
      { bucket, key: 'media/source.mp4' },
      secondBytes,
      'video/mp4',
    );
    assert.ok(second.versionId);
    assert.notEqual(second.versionId, first.versionId);

    const current = await client.head({ bucket, key: 'media/source.mp4' });
    assert.equal(current.versionId, second.versionId);
    assert.equal(current.sizeBytes, secondBytes.length);
    const old = await client.head({
      bucket,
      key: 'media/source.mp4',
      versionId: first.versionId ?? undefined,
    });
    assert.equal(old.versionId, first.versionId);
    assert.equal(old.sizeBytes, firstBytes.length);
    const opened = await client.open({
      bucket,
      key: 'media/source.mp4',
      versionId: first.versionId ?? undefined,
    });
    assert.deepEqual(await readAll(opened.body), firstBytes);
    const latest = await client.open({ bucket, key: 'media/source.mp4' });
    assert.deepEqual(await readAll(latest.body), secondBytes);

    await assert.rejects(
      () => client.head({ bucket, key: 'media/missing.mp4' }),
      (error: unknown) =>
        error instanceof S3SourceError && error.code === 'NOT_FOUND',
    );
  });
});
