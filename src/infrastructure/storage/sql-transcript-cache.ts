import type { Sql, TransactionSql } from 'postgres';
import type { TranscriptTimeRange } from '../../modules/transcription/cache-coverage.js';
import type { NormalizedClipyyyChunk } from '../../modules/transcription/clipyyy-normalization.js';

export interface StoredTranscriptChunk {
  chunk: NormalizedClipyyyChunk;
  audioSha256: string;
}

export class SqlTranscriptCache {
  constructor(private readonly db: Sql) {}

  async list(workId: string, key: string, range: TranscriptTimeRange) {
    const rows = await this.db<
      { payload: NormalizedClipyyyChunk; audio_sha256: string }[]
    >`
      SELECT payload, audio_sha256 FROM transcript_cache_chunks
      WHERE work_id = ${workId} AND cache_key = ${key}
        AND start_ms < ${range.endMs} AND end_ms > ${range.startMs}
      ORDER BY start_ms, end_ms`;
    return rows.map(({ payload, audio_sha256 }) => ({
      chunk: payload,
      audioSha256: audio_sha256,
    }));
  }

  async insert(
    tx: TransactionSql,
    workId: string,
    key: string,
    entry: StoredTranscriptChunk,
  ): Promise<void> {
    const { chunk, audioSha256 } = entry;
    await tx`
      INSERT INTO transcript_cache_chunks
        (work_id, cache_key, start_ms, end_ms, audio_sha256, payload)
      VALUES (${workId}, ${key}, ${chunk.coverage.startMs}, ${chunk.coverage.endMs},
              ${audioSha256}, ${tx.json({ ...chunk })})
      ON CONFLICT (work_id, cache_key, start_ms, end_ms) DO NOTHING`;
  }
}
