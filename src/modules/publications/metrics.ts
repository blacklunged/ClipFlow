import type { Publication } from './model.js';

export const METRIC_WINDOWS = ['24h', '72h', '7d', '14d'] as const;
export type MetricWindow = (typeof METRIC_WINDOWS)[number];

export const METRIC_HORIZON_MS: Readonly<Record<MetricWindow, number>> = {
  '24h': 24 * 60 * 60_000,
  '72h': 72 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
  '14d': 14 * 24 * 60 * 60_000,
};

export interface MetricValues {
  readonly views: number | null;
  readonly estimatedMinutesWatched: number | null;
  readonly averageViewDurationSeconds: number | null;
  readonly averageViewPercentage: number | null;
  readonly likes: number | null;
  readonly comments: number | null;
  readonly shares: number | null;
}

export interface MetricSnapshot {
  readonly publicationId: string;
  readonly externalVideoId: string;
  readonly window: MetricWindow;
  readonly horizonMs: number;
  readonly dueAtUtc: string;
  readonly capturedAtUtc: string;
  readonly timezone: string;
  readonly source: string;
  readonly metrics: MetricValues;
}

export interface MetricProviderResult {
  readonly status: 'available' | 'unavailable';
  readonly values?: MetricValues;
  readonly reason?: string;
}

export interface MetricSnapshotRepository {
  get(
    publicationId: string,
    window: MetricWindow,
  ): Promise<MetricSnapshot | undefined>;
  insert(snapshot: MetricSnapshot): Promise<boolean>;
}

export interface MetricProvider {
  query(input: {
    readonly accountId: string;
    readonly externalVideoId: string;
    readonly window: MetricWindow;
  }): Promise<MetricProviderResult>;
}

export class MetricSnapshotError extends Error {
  constructor(
    readonly code:
      | 'PUBLICATION_NOT_PUBLISHED'
      | 'METRIC_WINDOW_NOT_DUE'
      | 'METRIC_SNAPSHOT_CONFLICT'
      | 'METRIC_AUTH_REQUIRED',
  ) {
    super(code);
  }
}

function parseUtc(value: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || !value.endsWith('Z'))
    throw new MetricSnapshotError('METRIC_WINDOW_NOT_DUE');
  return timestamp;
}

export function metricHorizon(window: MetricWindow): number {
  const horizon = METRIC_HORIZON_MS[window];
  if (!horizon) throw new RangeError('unknown metric window');
  return horizon;
}

export function dueMetricWindows(
  publication: Publication,
  nowUtc: string,
): readonly MetricWindow[] {
  if (publication.state !== 'published')
    throw new MetricSnapshotError('PUBLICATION_NOT_PUBLISHED');
  if (!publication.publishedAtUtc)
    throw new MetricSnapshotError('PUBLICATION_NOT_PUBLISHED');
  const publishedAt = parseUtc(publication.publishedAtUtc);
  const now = parseUtc(nowUtc);
  return METRIC_WINDOWS.filter(
    (window) => now - publishedAt >= metricHorizon(window),
  );
}

export class MetricSnapshotService {
  constructor(
    private readonly repository: MetricSnapshotRepository,
    private readonly provider: MetricProvider,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async capture(input: {
    readonly publication: Publication;
    readonly window: MetricWindow;
  }): Promise<
    | { readonly status: 'captured'; readonly snapshot: MetricSnapshot }
    | { readonly status: 'reused'; readonly snapshot: MetricSnapshot }
    | { readonly status: 'not_due' }
    | { readonly status: 'unavailable'; readonly reason: string }
    | { readonly status: 'authorization_required' }
  > {
    const { publication, window } = input;
    if (publication.state !== 'published' || !publication.externalVideoId)
      throw new MetricSnapshotError('PUBLICATION_NOT_PUBLISHED');
    const existing = await this.repository.get(publication.id, window);
    if (existing) return { status: 'reused', snapshot: existing };
    if (!publication.publishedAtUtc)
      throw new MetricSnapshotError('PUBLICATION_NOT_PUBLISHED');
    const dueAt =
      Date.parse(publication.publishedAtUtc) + metricHorizon(window);
    if (!Number.isFinite(dueAt))
      throw new MetricSnapshotError('METRIC_WINDOW_NOT_DUE');
    const now = this.now();
    if (now.getTime() < dueAt) return { status: 'not_due' };
    const result = await this.provider.query({
      accountId: publication.accountId,
      externalVideoId: publication.externalVideoId,
      window,
    });
    if (result.status !== 'available') {
      if (result.reason === 'AUTHORIZATION_REQUIRED')
        return { status: 'authorization_required' };
      return {
        status: 'unavailable',
        reason: result.reason ?? 'PROVIDER_UNAVAILABLE',
      };
    }
    if (!result.values) throw new Error('METRIC_VALUES_MISSING');
    const snapshot: MetricSnapshot = Object.freeze({
      publicationId: publication.id,
      externalVideoId: publication.externalVideoId,
      window,
      horizonMs: metricHorizon(window),
      dueAtUtc: new Date(dueAt).toISOString(),
      capturedAtUtc: now.toISOString(),
      timezone: publication.timezone,
      source: 'youtube-analytics',
      metrics: Object.freeze({ ...result.values }),
    });
    const inserted = await this.repository.insert(snapshot);
    if (!inserted) {
      const raced = await this.repository.get(publication.id, window);
      if (!raced) throw new MetricSnapshotError('METRIC_SNAPSHOT_CONFLICT');
      return { status: 'reused', snapshot: raced };
    }
    return { status: 'captured', snapshot };
  }
}
