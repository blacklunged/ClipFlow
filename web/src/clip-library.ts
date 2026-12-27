import {
  ApiError,
  formatBytes,
  type ClipReviewInput,
  type ClipVersionPreviewView,
  type ClipVersionView,
} from './api.ts';

export type ClipVersionStatus =
  'checking' | 'invalid' | 'waiting_review' | 'approved' | 'changes_requested';

export interface ClipProvenanceDetail {
  label: string;
  value: string;
}

export type BuiltClipReviewInput =
  { ok: true; input: ClipReviewInput } | { ok: false; error: string };

export function clipVersionStatus(version: ClipVersionView): ClipVersionStatus {
  if (version.review?.decision === 'approved') return 'approved';
  if (version.review?.decision === 'rejected') return 'changes_requested';
  if (version.quality?.passed === true) return 'waiting_review';
  return version.quality ? 'invalid' : 'checking';
}

export function clipVersionStatusLabel(version: ClipVersionView): string {
  switch (clipVersionStatus(version)) {
    case 'approved':
      return 'Одобрен';
    case 'changes_requested':
      return 'Возвращён';
    case 'waiting_review':
      return 'Ожидает решения';
    case 'invalid':
      return 'Проверка не пройдена';
    case 'checking':
      return 'Проверка';
  }
}

export function clipVersionSizeText(sizeBytes: number): string {
  const exact = Number.isFinite(sizeBytes)
    ? Math.max(0, Math.trunc(sizeBytes)).toLocaleString('ru-RU')
    : '0';
  return `${formatBytes(sizeBytes)} · ${exact} Б`;
}

export function clipProvenanceLabel(version: ClipVersionView): string {
  switch (version.provenance.kind) {
    case 'external':
      return 'Внешний монтаж';
    case 'render':
      return 'Автоматический рендер';
    case 'clipyyy':
      return 'clipyyy';
    default:
      return version.provenance.kind;
  }
}

function primitiveText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'да' : 'нет';
  return null;
}

export function clipProvenanceDetails(
  version: ClipVersionView,
): ClipProvenanceDetail[] {
  const details: ClipProvenanceDetail[] = [
    { label: 'Тип', value: clipProvenanceLabel(version) },
  ];
  const provenance = version.provenance;
  const author = primitiveText(provenance.author);
  const source = primitiveText(provenance.source);
  const changes = primitiveText(provenance.changes);
  if (author) details.push({ label: 'Автор', value: author });
  if (source) details.push({ label: 'Источник', value: source });
  if (changes) details.push({ label: 'Изменения', value: changes });

  const engine = provenance.engine;
  if (engine && typeof engine === 'object' && !Array.isArray(engine)) {
    const record = engine as Record<string, unknown>;
    const name = primitiveText(record.name);
    const versionText = primitiveText(record.version);
    const revision = primitiveText(record.revision);
    const value = [name, versionText, revision ? `ревизия ${revision}` : null]
      .filter(Boolean)
      .join(' · ');
    if (value) details.push({ label: 'Движок', value });
  }
  const runId = primitiveText(provenance.runId);
  const requestedModel = primitiveText(provenance.requestedModel);
  const model = primitiveText(provenance.model);
  const provider = primitiveText(provenance.provider);
  if (runId) details.push({ label: 'Run', value: runId });
  if (requestedModel)
    details.push({ label: 'Запрошенная модель', value: requestedModel });
  if (model) details.push({ label: 'Модель', value: model });
  if (provider) details.push({ label: 'Провайдер', value: provider });
  return details;
}

export function sortClipVersionsNewestFirst(
  versions: readonly ClipVersionView[],
): ClipVersionView[] {
  return [...versions].sort((left, right) => {
    const leftTime = Date.parse(left.createdAt);
    const rightTime = Date.parse(right.createdAt);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) {
      const byTime = rightTime - leftTime;
      if (byTime !== 0) return byTime;
    }
    return right.id.localeCompare(left.id);
  });
}

export function verifiedReviewPreviewId(
  version: Pick<ClipVersionView, 'id' | 'sha256'>,
  preview: Pick<
    ClipVersionPreviewView,
    'versionId' | 'sha256' | 'previewId'
  > | null,
): string | null {
  if (
    !preview?.previewId ||
    preview.versionId !== version.id ||
    preview.sha256 !== version.sha256
  )
    return null;
  return preview.previewId;
}

export function buildClipReviewInput({
  version,
  decision,
  reason,
  preview,
}: {
  version: Pick<ClipVersionView, 'id' | 'sha256' | 'quality'>;
  decision: 'approved' | 'rejected';
  reason: string;
  preview: Pick<
    ClipVersionPreviewView,
    'versionId' | 'sha256' | 'previewId'
  > | null;
}): BuiltClipReviewInput {
  if (decision === 'approved' && version.quality.passed !== true)
    return {
      ok: false,
      error: 'Одобрение недоступно: файл не прошёл техническую проверку.',
    };
  const previewId = verifiedReviewPreviewId(version, preview);
  if (decision === 'approved' && previewId === null)
    return {
      ok: false,
      error:
        'Сначала загрузите подтверждённый уменьшенный просмотр этой версии.',
    };
  const normalizedReason = reason.trim() ? reason : null;
  if (decision === 'rejected' && normalizedReason === null)
    return { ok: false, error: 'Для возврата укажите непустую причину.' };
  return {
    ok: true,
    input: {
      decision,
      ...(normalizedReason === null ? {} : { reason: normalizedReason }),
      ...(previewId === null ? {} : { previewId }),
    },
  };
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function clipLibraryErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return error instanceof Error && error.message
      ? error.message
      : 'Не удалось выполнить действие с библиотекой.';
  }
  switch (error.code) {
    case 'QC_FAILED':
      return 'Файл не прошёл техническую проверку: просмотр и одобрение недоступны.';
    case 'REVIEW_CONFLICT':
      return 'Решение по этой версии уже сохранено и не может быть изменено.';
    case 'REVIEW_PREVIEW_NOT_FOUND':
      return 'Сервер не подтвердил просмотр этой версии. Обновите уменьшенный просмотр и повторите.';
    case 'INVALID_REVIEW':
      return 'Проверьте решение и причину возврата.';
    case 'INVALID_QUERY':
      return 'Поисковый запрос слишком длинный или содержит недопустимые символы.';
    case 'CLIP_NOT_FOUND':
      return 'Версия не найдена или недоступна для этого оператора.';
    case 'FRAME_OUT_OF_RANGE':
      return 'Выбранная позиция находится вне диапазона версии.';
    case 'PREVIEW_UNAVAILABLE':
    case 'CLIP_UNAVAILABLE':
      return 'Сервер не смог подготовить просмотр. Повторите попытку позже.';
    case 'INVALID_PREVIEW_RESPONSE':
      return error.message;
    default: {
      const code = error.code ? `, ${error.code}` : '';
      return `Ошибка сервера (HTTP ${error.status}${code}): ${error.message}`;
    }
  }
}
