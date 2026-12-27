import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { SOURCE_WINDOW_PROFILE } from '../../../contracts/preview.js';
import { selectThumbnailFrame } from '../../sources/previews/frame-index.js';
import type {
  PreviewSource,
  SourceFrameMedia,
  SourceWindowMedia,
} from '../../sources/previews/preview-media.js';
import { LibraryError, type ClipLibrary } from './library.js';

export class ReviewMedia {
  constructor(
    private readonly db: Sql,
    private readonly library: ClipLibrary,
    private readonly frames: SourceFrameMedia,
    private readonly windows: SourceWindowMedia,
  ) {}

  async generate(
    workId: string,
    actorId: string,
    id: string,
    positionMs: number | null,
    signal: AbortSignal,
  ) {
    const { version, artifact, link } = await this.library.verified(
      workId,
      actorId,
      id,
      signal,
    );
    const { durationMs, hasAudio } = version.quality.observed;
    if (!durationMs) throw new LibraryError('QC_FAILED');
    const probe = link.metadata.probe;
    const source: PreviewSource = {
      id: artifact.id,
      sha256: version.sha256,
      storageKey: artifact.storageKey,
      mediaType: 'video/mp4',
      durationMs,
      hasAudio,
      width: null,
      height: null,
      startTimeMs:
        probe &&
        typeof probe === 'object' &&
        'startTimeMs' in probe &&
        typeof probe.startTimeMs === 'number'
          ? probe.startTimeMs
          : null,
    };
    if (positionMs !== null) {
      if (
        !Number.isSafeInteger(positionMs) ||
        positionMs < 0 ||
        positionMs >= durationMs
      )
        throw new LibraryError('FRAME_OUT_OF_RANGE');
      const index = await this.frames.readFrameIndex(source, signal);
      const frame = selectThumbnailFrame(index, positionMs);
      if (!frame) throw new LibraryError('FRAME_OUT_OF_RANGE');
      const file = await this.frames.extractFrame({
        source,
        frame,
        maxWidth: 8192,
        maxHeight: null,
        signal,
      });
      return { file, version, timestampMs: frame.timestampMs };
    }
    const file = await this.windows.generate({
      source,
      startMs: 0,
      endMs: durationMs,
      profile: SOURCE_WINDOW_PROFILE,
      signal,
    });
    try {
      const [row] = await this.db<{ previewId: string }[]>`
        insert into review_previews (version_id,actor_id,report_id,sha256,preview_id)
        values (${id},${actorId},${version.reportId},${version.sha256},${randomUUID()})
        on conflict (version_id,actor_id) do update set report_id=excluded.report_id
        returning preview_id as "previewId"`;
      return { file, version, previewId: row.previewId };
    } catch (error) {
      await file.cleanup();
      throw error;
    }
  }
}
