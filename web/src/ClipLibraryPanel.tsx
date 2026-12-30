import { type FormEvent, useEffect, useRef, useState } from 'react';
import type { ClipFlowApi, ClipVersionView } from './api.js';
import {
  buildClipReviewInput,
  clipLibraryErrorText,
  clipProvenanceDetails,
  clipProvenanceLabel,
  clipVersionSizeText,
  clipVersionStatusLabel,
  isAbortError,
  sortClipVersionsNewestFirst,
  verifiedReviewPreviewId,
} from './clip-library.js';
import { clipVersionDownloadUrl } from './workspace-publishing-api.js';

interface ClipLibraryPanelProps {
  api: ClipFlowApi;
  workId: string;
  csrfToken: string;
}

interface DisplayedPreview {
  url: string;
  versionId: string;
  sha256: string;
  previewId: string | null;
  mediaType: string;
  frameTimeMs: number | null;
}

function dateText(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ru-RU');
}

function qualityText(version: ClipVersionView): string {
  const observed = version.quality.observed;
  const parts: string[] = [];
  if (typeof observed.durationMs === 'number')
    parts.push(`длительность ${observed.durationMs} мс`);
  if (observed.videoCodec) parts.push(`видео ${observed.videoCodec}`);
  return parts.join(' · ');
}

export function ClipLibraryPanel({
  api,
  workId,
  csrfToken,
}: ClipLibraryPanelProps) {
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [versions, setVersions] = useState<ClipVersionView[]>([]);
  const [listBusy, setListBusy] = useState(false);
  const [listError, setListError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<ClipVersionView | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [videoPreview, setVideoPreview] = useState<DisplayedPreview | null>(
    null,
  );
  const [framePosition, setFramePosition] = useState('0');
  const [frameBusy, setFrameBusy] = useState(false);
  const [frameError, setFrameError] = useState('');
  const [framePreview, setFramePreview] = useState<DisplayedPreview | null>(
    null,
  );
  const [reason, setReason] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [reviewNotice, setReviewNotice] = useState('');

  const listRequestIdRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const frameAbortRef = useRef<AbortController | null>(null);
  const selectionEpochRef = useRef(0);
  const videoUrlRef = useRef('');
  const frameUrlRef = useRef('');

  function revokeVideoUrl(): void {
    if (!videoUrlRef.current) return;
    URL.revokeObjectURL(videoUrlRef.current);
    videoUrlRef.current = '';
  }

  function revokeFrameUrl(): void {
    if (!frameUrlRef.current) return;
    URL.revokeObjectURL(frameUrlRef.current);
    frameUrlRef.current = '';
  }

  function clearVideoPreview(): void {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    revokeVideoUrl();
    setVideoPreview(null);
    setPreviewBusy(false);
    setPreviewError('');
  }

  function clearFramePreview(): void {
    frameAbortRef.current?.abort();
    frameAbortRef.current = null;
    revokeFrameUrl();
    setFramePreview(null);
    setFrameBusy(false);
    setFrameError('');
  }

  function clearSelectedVersion(): void {
    selectionEpochRef.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    clearVideoPreview();
    clearFramePreview();
    setSelectedId('');
    setSelected(null);
    setDetailBusy(false);
    setDetailError('');
    setFramePosition('0');
    setReason('');
    setReviewBusy(false);
    setReviewError('');
    setReviewNotice('');
  }

  useEffect(() => {
    return () => {
      listRequestIdRef.current += 1;
      selectionEpochRef.current += 1;
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
      previewAbortRef.current?.abort();
      frameAbortRef.current?.abort();
      revokeVideoUrl();
      revokeFrameUrl();
    };
  }, []);

  async function loadVersions(search?: string): Promise<void> {
    const requestId = listRequestIdRef.current + 1;
    listRequestIdRef.current = requestId;
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    clearSelectedVersion();
    setVersions([]);
    setListBusy(true);
    setListError('');
    try {
      const result = await api.listClipVersions(
        workId,
        search,
        controller.signal,
      );
      if (controller.signal.aborted || requestId !== listRequestIdRef.current)
        return;
      setVersions(sortClipVersionsNewestFirst(result));
    } catch (error) {
      if (
        controller.signal.aborted ||
        requestId !== listRequestIdRef.current ||
        isAbortError(error)
      )
        return;
      setListError(clipLibraryErrorText(error));
    } finally {
      if (
        !controller.signal.aborted &&
        requestId === listRequestIdRef.current
      ) {
        listAbortRef.current = null;
        setListBusy(false);
      }
    }
  }

  useEffect(() => {
    setAppliedQuery('');
    void loadVersions();
  }, [workId]);

  function submitSearch(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const query = searchInput.trim();
    setAppliedQuery(query);
    void loadVersions(query);
  }

  function selectVersion(version: ClipVersionView): void {
    clearSelectedVersion();
    const epoch = selectionEpochRef.current;
    setSelectedId(version.id);
    setSelected(version);
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    setDetailBusy(true);
    setDetailError('');
    void api
      .getClipVersion(workId, version.id, controller.signal)
      .then((fresh) => {
        if (controller.signal.aborted || epoch !== selectionEpochRef.current)
          return;
        setSelectedId(fresh.id);
        setSelected(fresh);
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          epoch !== selectionEpochRef.current ||
          isAbortError(error)
        )
          return;
        setDetailError(clipLibraryErrorText(error));
      })
      .finally(() => {
        if (detailAbortRef.current !== controller) return;
        detailAbortRef.current = null;
        if (epoch === selectionEpochRef.current) setDetailBusy(false);
      });
  }

  async function loadVideoPreview(): Promise<void> {
    if (!selected || previewBusy) return;
    if (selected.quality.passed !== true) {
      setPreviewError(
        'Уменьшенный просмотр недоступен: файл не прошёл техническую проверку.',
      );
      return;
    }
    const version = selected;
    const epoch = selectionEpochRef.current;
    clearVideoPreview();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setPreviewBusy(true);
    try {
      const result = await api.previewClipVersion(workId, version.id, {
        csrfToken,
        expectedSha256: version.sha256,
        signal: controller.signal,
      });
      if (controller.signal.aborted || epoch !== selectionEpochRef.current)
        return;
      const previewId = verifiedReviewPreviewId(version, result);
      if (result.kind !== 'video' || previewId === null)
        throw new Error(
          'Сервер вернул просмотр, не совпадающий с выбранной версией.',
        );
      const url = URL.createObjectURL(result.blob);
      if (controller.signal.aborted || epoch !== selectionEpochRef.current) {
        URL.revokeObjectURL(url);
        return;
      }
      videoUrlRef.current = url;
      setVideoPreview({
        url,
        versionId: result.versionId,
        sha256: result.sha256,
        previewId,
        mediaType: result.mediaType,
        frameTimeMs: null,
      });
    } catch (error) {
      if (
        controller.signal.aborted ||
        epoch !== selectionEpochRef.current ||
        isAbortError(error)
      )
        return;
      setPreviewError(clipLibraryErrorText(error));
    } finally {
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null;
        if (epoch === selectionEpochRef.current) setPreviewBusy(false);
      }
    }
  }

  async function loadFramePreview(): Promise<void> {
    if (!selected || frameBusy) return;
    if (selected.quality.passed !== true) {
      setFrameError('Кадр недоступен: файл не прошёл техническую проверку.');
      return;
    }
    const positionMs = Number(framePosition.trim());
    if (
      !framePosition.trim() ||
      !Number.isSafeInteger(positionMs) ||
      positionMs < 0
    ) {
      setFrameError(
        'Укажите неотрицательную целую позицию кадра в миллисекундах.',
      );
      return;
    }
    const durationMs = selected.quality.observed.durationMs;
    if (durationMs !== null && positionMs >= durationMs) {
      setFrameError(
        `Позиция должна быть меньше длительности версии (${durationMs} мс).`,
      );
      return;
    }
    const version = selected;
    const epoch = selectionEpochRef.current;
    clearFramePreview();
    const controller = new AbortController();
    frameAbortRef.current = controller;
    setFrameBusy(true);
    try {
      const result = await api.previewClipVersion(workId, version.id, {
        csrfToken,
        expectedSha256: version.sha256,
        positionMs,
        signal: controller.signal,
      });
      if (controller.signal.aborted || epoch !== selectionEpochRef.current)
        return;
      if (
        result.kind !== 'frame' ||
        result.versionId !== version.id ||
        result.sha256 !== version.sha256 ||
        result.frameTimeMs === null
      )
        throw new Error(
          'Сервер вернул кадр, не совпадающий с выбранной версией.',
        );
      const url = URL.createObjectURL(result.blob);
      if (controller.signal.aborted || epoch !== selectionEpochRef.current) {
        URL.revokeObjectURL(url);
        return;
      }
      frameUrlRef.current = url;
      setFramePreview({
        url,
        versionId: result.versionId,
        sha256: result.sha256,
        previewId: null,
        mediaType: result.mediaType,
        frameTimeMs: result.frameTimeMs,
      });
    } catch (error) {
      if (
        controller.signal.aborted ||
        epoch !== selectionEpochRef.current ||
        isAbortError(error)
      )
        return;
      setFrameError(clipLibraryErrorText(error));
    } finally {
      if (frameAbortRef.current === controller) {
        frameAbortRef.current = null;
        if (epoch === selectionEpochRef.current) setFrameBusy(false);
      }
    }
  }

  async function submitReview(
    decision: 'approved' | 'rejected',
  ): Promise<void> {
    if (!selected || reviewBusy || selected.review) return;
    const version = selected;
    const epoch = selectionEpochRef.current;
    const built = buildClipReviewInput({
      version,
      decision,
      reason,
      preview: videoPreview,
    });
    if (!built.ok) {
      setReviewError(built.error);
      setReviewNotice('');
      return;
    }
    setReviewBusy(true);
    setReviewError('');
    setReviewNotice('');
    try {
      const created = await api.reviewClipVersion(
        workId,
        version.id,
        built.input,
        csrfToken,
      );
      if (epoch !== selectionEpochRef.current) return;
      setVersions((current) =>
        current.map((item) =>
          item.id === version.id ? { ...item, review: created } : item,
        ),
      );
      setSelected((current) =>
        current?.id === version.id ? { ...current, review: created } : current,
      );
      setReviewNotice(
        created.decision === 'approved'
          ? 'Версия одобрена. Решение сохранено без возможности изменения.'
          : 'Возврат сохранён. Решение нельзя изменить для этой версии.',
      );
    } catch (error) {
      if (epoch !== selectionEpochRef.current) return;
      setReviewError(clipLibraryErrorText(error));
    } finally {
      if (epoch === selectionEpochRef.current) setReviewBusy(false);
    }
  }

  const selectedPreviewId = selected
    ? verifiedReviewPreviewId(selected, videoPreview)
    : null;

  return (
    <section className="panel clips-library-panel">
      <div className="clip-library-heading">
        <div>
          <h2>Библиотека версий</h2>
          <p className="meta">
            Проверка и решение по готовому MP4 без запуска рендера и ASR.
            Сначала показаны новые версии.
          </p>
        </div>
        <button
          type="button"
          disabled={listBusy}
          onClick={() => void loadVersions(appliedQuery)}
        >
          {listBusy ? 'Загрузка…' : 'Обновить'}
        </button>
      </div>

      <form className="clip-library-search" onSubmit={submitSearch}>
        <label htmlFor="clip-library-query">Поиск по библиотеке</label>
        <div className="clip-library-search-row">
          <input
            id="clip-library-query"
            value={searchInput}
            maxLength={200}
            placeholder="Имя файла, автор, источник или редакция"
            onChange={(event) => setSearchInput(event.target.value)}
          />
          <button type="submit" disabled={listBusy}>
            Найти
          </button>
        </div>
      </form>

      {listError && (
        <p className="error" role="alert">
          {listError}
        </p>
      )}
      {listBusy && (
        <p className="status" role="status">
          Загружаем версии…
        </p>
      )}

      {!listBusy && !listError && versions.length === 0 && (
        <p className="notice">
          {appliedQuery
            ? `По запросу «${appliedQuery}» версии не найдены.`
            : 'В библиотеке этой работы ещё нет проверенных версий.'}
        </p>
      )}

      {versions.length > 0 && (
        <div className="clip-library-layout">
          <div className="clip-version-list">
            {versions.map((version) => {
              const active = selectedId === version.id;
              return (
                <article
                  className={`artifact clip-version-card${active ? ' selected' : ''}`}
                  key={version.id}
                >
                  <button
                    type="button"
                    className="clip-version-select"
                    aria-pressed={active}
                    onClick={() => selectVersion(version)}
                  >
                    <span className="clip-version-title">
                      <strong>{version.filename}</strong>
                      <span className="badge">
                        {clipVersionStatusLabel(version)}
                      </span>
                    </span>
                    <span className="meta">
                      Редакция {version.revision} ·{' '}
                      {clipVersionSizeText(version.sizeBytes)}
                    </span>
                    <span className="meta">
                      Происхождение: {clipProvenanceLabel(version)} · QC:{' '}
                      {version.quality.passed ? 'пройдена' : 'не пройдена'}
                    </span>
                    <span className="meta">
                      Собран · {dateText(version.createdAt)}
                    </span>
                  </button>
                </article>
              );
            })}
          </div>

          <div className="clip-version-detail">
            {!selected && (
              <p className="notice">
                Выберите версию слева, чтобы открыть просмотр, QC и решение.
              </p>
            )}
            {selected && (
              <>
                <div className="clip-version-detail-heading">
                  <div>
                    <h3>{selected.filename}</h3>
                    <p className="meta">
                      Версия {selected.id} · редакция {selected.revision}
                    </p>
                  </div>
                  <a
                    className="button-link"
                    href={clipVersionDownloadUrl(selected.id)}
                    download
                  >
                    Скачать MP4
                  </a>
                </div>

                {detailBusy && (
                  <p className="status" role="status">
                    Обновляем данные версии…
                  </p>
                )}
                {detailError && (
                  <p className="error" role="alert">
                    {detailError}
                  </p>
                )}

                <dl className="clip-library-details">
                  {clipProvenanceDetails(selected).map((detail) => (
                    <div key={detail.label}>
                      <dt>{detail.label}</dt>
                      <dd>{detail.value}</dd>
                    </div>
                  ))}
                  <div>
                    <dt>Размер</dt>
                    <dd>{clipVersionSizeText(selected.sizeBytes)}</dd>
                  </div>
                  <div>
                    <dt>Artifact</dt>
                    <dd>{selected.artifactId}</dd>
                  </div>
                  <div>
                    <dt>SHA-256</dt>
                    <dd>
                      <code>{selected.sha256}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>QC</dt>
                    <dd>
                      {selected.quality.passed ? 'Пройдена' : 'Не пройдена'}
                      {qualityText(selected)
                        ? ` · ${qualityText(selected)}`
                        : ''}
                    </dd>
                  </div>
                  <div>
                    <dt>Статус</dt>
                    <dd>Собран · {clipVersionStatusLabel(selected)}</dd>
                  </div>
                </dl>

                {selected.quality.findings.length > 0 && (
                  <ul className="clip-library-findings">
                    {selected.quality.findings.map((finding, index) => (
                      <li key={`${finding.code}-${index}`}>
                        <strong>
                          {finding.severity === 'error'
                            ? 'Ошибка'
                            : 'Предупреждение'}
                          :
                        </strong>{' '}
                        {finding.code} · {finding.message}
                      </li>
                    ))}
                  </ul>
                )}

                <div className="clip-library-preview">
                  <h4>Просмотр</h4>
                  {selected.quality.passed !== true && (
                    <p className="warning">
                      Просмотр недоступен, пока техническая проверка не
                      пройдена.
                    </p>
                  )}
                  <div className="actions">
                    <button
                      type="button"
                      disabled={previewBusy || selected.quality.passed !== true}
                      onClick={() => void loadVideoPreview()}
                    >
                      {previewBusy
                        ? 'Готовим просмотр…'
                        : videoPreview
                          ? 'Обновить уменьшенный MP4'
                          : 'Загрузить уменьшенный MP4'}
                    </button>
                  </div>
                  {previewError && (
                    <p className="error" role="alert">
                      {previewError}
                    </p>
                  )}
                  {videoPreview && (
                    <div className="clip-library-video-preview">
                      {/* biome-ignore lint/a11y/useMediaCaption: This is a review preview of an already exported MP4. */}
                      <video
                        className="clip-library-player"
                        controls
                        src={videoPreview.url}
                      />
                      <p className="meta">
                        Подтверждённый просмотр {videoPreview.previewId} ·
                        версия {videoPreview.versionId.slice(0, 12)}… · SHA{' '}
                        {videoPreview.sha256.slice(0, 12)}…
                      </p>
                    </div>
                  )}

                  <div className="clip-library-frame-controls">
                    <label htmlFor="clip-library-frame-position">
                      Позиция кадра, мс
                    </label>
                    <input
                      id="clip-library-frame-position"
                      type="number"
                      min={0}
                      step={1}
                      value={framePosition}
                      disabled={frameBusy || selected.quality.passed !== true}
                      onChange={(event) => setFramePosition(event.target.value)}
                    />
                    <button
                      type="button"
                      disabled={frameBusy || selected.quality.passed !== true}
                      onClick={() => void loadFramePreview()}
                    >
                      {frameBusy ? 'Извлекаем кадр…' : 'Показать кадр'}
                    </button>
                  </div>
                  {frameError && (
                    <p className="error" role="alert">
                      {frameError}
                    </p>
                  )}
                  {framePreview && (
                    <div className="clip-library-frame-preview">
                      <img
                        className="clip-library-frame"
                        src={framePreview.url}
                        alt={`Кадр версии ${framePreview.versionId}`}
                      />
                      <p className="meta">
                        Фактическая метка: {framePreview.frameTimeMs} мс · SHA{' '}
                        {framePreview.sha256.slice(0, 12)}…
                      </p>
                    </div>
                  )}
                </div>

                <div className="clip-library-review">
                  <h4>Решение редактора</h4>
                  {reviewNotice && (
                    <p className="status" role="status">
                      {reviewNotice}
                    </p>
                  )}
                  {selected.review ? (
                    <div
                      className={`notice clip-review-immutable ${selected.review.decision}`}
                    >
                      <p>
                        <strong>
                          {selected.review.decision === 'approved'
                            ? 'Одобрен'
                            : 'Возвращён'}
                        </strong>{' '}
                        · {selected.review.actorId} ·{' '}
                        {dateText(selected.review.decidedAt)}
                      </p>
                      <p>
                        Причина: {selected.review.reason ?? 'без комментария'}
                      </p>
                      {selected.review.previewId && (
                        <p className="meta">
                          Подтверждённый просмотр: {selected.review.previewId}
                        </p>
                      )}
                      <p className="meta">
                        Решение привязано к версии и SHA-256 и не может быть
                        изменено.
                      </p>
                    </div>
                  ) : (
                    <>
                      {selected.quality.passed !== true && (
                        <p className="warning">
                          Одобрение недоступно: файл не прошёл QC. Вернуть его с
                          замечанием можно.
                        </p>
                      )}
                      <label htmlFor="clip-library-reason">
                        Причина решения (обязательна для возврата)
                      </label>
                      <textarea
                        id="clip-library-reason"
                        className="clip-library-reason"
                        value={reason}
                        maxLength={2000}
                        disabled={reviewBusy}
                        onChange={(event) => setReason(event.target.value)}
                      />
                      <p className="meta">
                        {selectedPreviewId
                          ? 'К решению будет приложен previewId фактически просмотренной версии.'
                          : 'Уменьшенный просмотр этой версии не загружен. Одобрение недоступно до его загрузки; возврат можно сохранить без просмотра.'}
                      </p>
                      <div className="actions">
                        <button
                          type="button"
                          disabled={
                            reviewBusy ||
                            selected.quality.passed !== true ||
                            selectedPreviewId === null
                          }
                          onClick={() => void submitReview('approved')}
                        >
                          {reviewBusy ? 'Сохраняем…' : 'Одобрить версию'}
                        </button>
                        <button
                          type="button"
                          disabled={reviewBusy}
                          onClick={() => void submitReview('rejected')}
                        >
                          Вернуть с причиной
                        </button>
                      </div>
                      {reviewError && (
                        <p className="error" role="alert">
                          {reviewError}
                        </p>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
