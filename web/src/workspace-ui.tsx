import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api.js';

export const workspaceSections = [
  { path: '/media', label: 'Медиатека', icon: 'media' },
  { path: '/queue', label: 'Очередь', icon: 'queue' },
  { path: '/review', label: 'Проверка', icon: 'review' },
  { path: '/publications', label: 'Публикации', icon: 'publications' },
  { path: '/presets', label: 'Пресеты', icon: 'presets' },
  { path: '/channels', label: 'Каналы', icon: 'channels' },
] as const;

const iconPaths = {
  media: 'M3 5h18v14H3zM3 15l5-4 4 3 3-2 6 5M16 9h.01',
  queue: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  review: 'M9 12l2 2 4-4M7 3h7l4 4v14H6V3zm7 0v5h4',
  publications: 'M22 2L9 15m13-13-7 20-6-7-7-5 20-8z',
  presets: 'M4 6h6m4 0h6M4 12h10m4 0h2M4 18h2m4 0h10M10 4v4m4 2v4m-8 2v4',
  channels: 'M5 8l7-5 7 5M5 16l7 5 7-5M4 10v4m16-4v4M9 9l7 3-7 4z',
  menu: 'M4 6h16M4 12h16M4 18h16',
  logo: 'M5 4l14 8-14 8zM13 4h6v5m0 6v5h-6',
  warning: 'M12 9v4m0 3h.01M12 3l10 18H2z',
  play: 'M8 5l12 7-12 7z',
  done: 'M5 12l4 4L19 6',
  wait: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
} as const;

export function WorkspaceIcon({ name }: { name: keyof typeof iconPaths }) {
  return (
    <svg
      aria-hidden="true"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={iconPaths[name]} />
    </svg>
  );
}

export function WorkspaceHeading({
  title,
  children,
}: {
  title: string;
  children?: React.ReactNode;
}) {
  return (
    <header className="workspace-heading">
      <h1>{title}</h1>
      {children && <div className="workspace-actions">{children}</div>}
    </header>
  );
}

export function WorkspaceFeedback({
  loading,
  error,
  retry,
  empty,
  children,
}: {
  loading?: boolean;
  error?: string;
  retry?: () => void;
  empty?: string;
  children?: React.ReactNode;
}) {
  if (loading)
    return (
      <div
        className="workspace-grid"
        role="status"
        aria-busy="true"
        aria-label="Загрузка"
      >
        {[1, 2, 3].map((item) => (
          <div className="workspace-skeleton" key={item} />
        ))}
      </div>
    );
  if (error)
    return (
      <section className="workspace-panel workspace-error">
        <p role="alert">{error}</p>
        {retry && (
          <button type="button" onClick={retry}>
            Повторить
          </button>
        )}
      </section>
    );
  if (empty)
    return (
      <section className="workspace-panel workspace-empty">
        <WorkspaceIcon name="media" />
        <p>{empty}</p>
        {children}
      </section>
    );
  return null;
}

const fieldLabels: Record<string, string> = {
  title: 'название пресета',
  layout: 'размер и положение кадра',
  background: 'материал фона',
  banner: 'материал баннера',
  insert: 'материал вставки',
  insertAtMs: 'точка мидролла',
  insertKeyColor: 'цвет хромакея мидролла',
  insertRect: 'положение мидролла',
  insertFreezeBlur: 'размытие стоп-кадра мидролла',
  bannerKeyColor: 'цвет хромакея баннера',
  bannerRect: 'положение баннера',
  timing: 'интервал показа баннера',
  renderProfile: 'профиль экспорта',
  maxDurationMs: 'максимальная длительность сцены',
  minDurationMs: 'минимальная длительность сцены',
  sceneCount: 'число сцен',
  captionStyle: 'оформление титров',
  advertising: 'сочетание рекламных слоёв',
  audioMix: 'микс звука',
};

export const insertCaptionBoundaryMessage =
  'Мидролл разрывает титры. Перенесите точку вставки в паузу между репликами.';

export const insertCaptionGapMessage =
  'После указанного времени до конца сцены нет паузы в титрах. Укажите более раннее время.';

export const captionTooWideMessage =
  'Реплика не помещается на экране. Уменьшите шрифт или разрешите перенос на вторую строку.';

export function workspaceError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401)
      return 'Сеанс истёк. Обновите страницу для входа.';
    if (error.status === 404) return 'Запись недоступна.';
    if (error.status === 503)
      return 'Сервис временно недоступен. Повторите запрос.';
    const payload = error.payload as
      | { field?: unknown; conflict?: { boundarySourceMs?: unknown } }
      | undefined;
    if (error.code === 'CAPTION_INSERT_BOUNDARY') {
      const time = payload?.conflict?.boundarySourceMs;
      return typeof time === 'number' && Number.isFinite(time)
        ? `${insertCaptionBoundaryMessage} Текущий стык на исходнике — ${(time / 1000).toLocaleString('ru-RU')} с.`
        : insertCaptionBoundaryMessage;
    }
    if (error.code === 'CAPTION_TOO_WIDE') return captionTooWideMessage;
    if (error.code === 'INSERT_CAPTION_GAP_NOT_FOUND')
      return insertCaptionGapMessage;
    if (typeof payload?.field === 'string') {
      const field = payload.field.split('.').at(-1) ?? '';
      if (fieldLabels[field]) return `Проверьте поле «${fieldLabels[field]}».`;
    }
  }
  return error instanceof Error ? error.message : 'Повторите запрос.';
}

export function workspaceTime(durationMs: number | null | undefined): string {
  if (durationMs == null || !Number.isFinite(durationMs)) return '—';
  const seconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const part = String(seconds % 60).padStart(2, '0');
  if (minutes < 60) return `${minutes}:${part}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${part}`;
}

export function workspaceDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('ru', {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(date);
}

export function useWorkspaceData<T>(
  load: (signal: AbortSignal) => Promise<T>,
  pollMs = 0,
) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [generation, setGeneration] = useState(0);
  const source = useRef(load);
  source.current = load;
  const refresh = useCallback(() => setGeneration((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      try {
        const response = await source.current(controller.signal);
        if (!controller.signal.aborted) {
          setData(response);
          setError('');
        }
      } catch (reason) {
        if (!controller.signal.aborted) setError(workspaceError(reason));
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          if (pollMs) timer = setTimeout(update, pollMs);
        }
      }
    }
    void update();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [generation, pollMs]);

  return { data, error, loading, refresh };
}
