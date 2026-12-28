import { type FormEvent, useRef, useState } from 'react';
import {
  ApiError,
  type ClipFlowApi,
  type WorkArtifactView,
  type WorkView,
} from './api.js';
import {
  AD_MODES,
  type AdMode,
  MONTAGE_PRESETS,
  type MontageAd,
} from './montage-presets.js';
import { MontageRun } from './montage-run.js';

interface Props {
  api: ClipFlowApi;
  csrfToken: string;
  showWork: (work: WorkView) => void;
  formatError: (error: unknown) => string;
}

export function MontagePresetForm({
  api,
  csrfToken,
  showWork,
  formatError,
}: Props) {
  const [presetId, setPresetId] = useState(MONTAGE_PRESETS[0]?.id ?? '');
  const [source, setSource] = useState<File | null>(null);
  const [background, setBackground] = useState<File | null>(null);
  const [backgroundKind, setBackgroundKind] = useState<'image' | 'video'>(
    'image',
  );
  const [adMode, setAdMode] = useState<AdMode>('none');
  const [adFile, setAdFile] = useState<File | null>(null);
  const [keyColor, setKeyColor] = useState('#00ff00');
  const [insertSeconds, setInsertSeconds] = useState('');
  const [subtitleFile, setSubtitleFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [work, setWork] = useState<WorkView>();
  const [result, setResult] = useState<WorkArtifactView>();
  const attempt = useRef<MontageRun | null>(null);
  const preset = MONTAGE_PRESETS.find(({ id }) => id === presetId);
  const adOption = AD_MODES[adMode];

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      busy ||
      !preset ||
      !source ||
      !background ||
      (adMode !== 'none' && !adFile)
    )
      return;
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      const current = attempt.current ?? new MontageRun();
      attempt.current = current;
      setProgress('Подготовка работы…');
      const target =
        current.work ?? (await api.createWork(source.name, csrfToken));
      current.work = target;
      setWork(target);

      async function upload(slot: string, file: File, role: 'image' | 'video') {
        setProgress(`Загрузка «${file.name}»…`);
        return current.upload(
          api,
          target.id,
          csrfToken,
          slot,
          file,
          role,
          (percent) => setProgress(`Загрузка «${file.name}» · ${percent}%`),
        );
      }

      const sourceMedia = await upload('source', source, 'video');
      const backgroundMedia = await upload(
        'background',
        background,
        backgroundKind,
      );
      let ad: MontageAd = { kind: 'none' };
      if (adMode !== 'none' && adFile && 'role' in adOption) {
        const media = await upload(adMode, adFile, adOption.role);
        if (adMode === 'png') ad = { kind: 'png', media };
        else if (adMode === 'video')
          ad = { kind: 'video', media, keyColor: keyColor.slice(1) };
        else
          ad = {
            kind: 'insert',
            media,
            positionMs: Math.round(Number(insertSeconds) * 1000),
          };
      }

      const inputs = { source: sourceMedia, background: backgroundMedia, ad };
      const input = preset.buildRender(inputs);
      setProgress(
        subtitleFile ? 'Импорт титров…' : 'Подготовка автоматических титров…',
      );
      input.captions = await current.captions(
        api,
        target.id,
        csrfToken,
        sourceMedia,
        subtitleFile,
      );
      if (input.captions) input.captionStyle = preset.captionStyle;
      setProgress('Экспорт вертикального MP4…');
      setResult(await current.render(api, target.id, csrfToken, input));
      setProgress(
        input.captions
          ? 'MP4 готов.'
          : 'MP4 готов. Титры отсутствуют: речь не обнаружена.',
      );
    } catch (failure) {
      setProgress('');
      setError(
        failure instanceof ApiError &&
          failure.code === 'CAPTION_INSERT_BOUNDARY'
          ? 'Вставка разрывает реплику. Перенесите её на паузу в речи или поправьте таймкоды в SRT.'
          : formatError(failure),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="panel montage-panel"
      onSubmit={(event) => void submit(event)}
    >
      <h2>Пресет монтажа</h2>
      <fieldset disabled={busy}>
        {MONTAGE_PRESETS.length > 1 ? (
          <>
            <label htmlFor="montage-preset">Пресет</label>
            <select
              id="montage-preset"
              value={presetId}
              onChange={(event) => setPresetId(event.target.value)}
            >
              {MONTAGE_PRESETS.map(({ id, title }) => (
                <option key={id} value={id}>
                  {title}
                </option>
              ))}
            </select>
          </>
        ) : (
          <p>
            <strong>{preset?.title}</strong> · весь исходник в круглом окне 9:16
          </p>
        )}
        <label htmlFor="montage-source">Исходное видео</label>
        <input
          id="montage-source"
          type="file"
          accept="video/*"
          required
          onChange={(event) => {
            setSource(event.target.files?.[0] ?? null);
            attempt.current = null;
            setWork(undefined);
            setResult(undefined);
            setProgress('');
            setError('');
          }}
        />

        <label htmlFor="montage-background-kind">Фон</label>
        <select
          id="montage-background-kind"
          value={backgroundKind}
          onChange={(event) => {
            setBackgroundKind(
              event.target.value === 'video' ? 'video' : 'image',
            );
            setBackground(null);
          }}
        >
          <option value="image">Изображение</option>
          <option value="video">Видео с повтором, без звука</option>
        </select>
        <input
          key={backgroundKind}
          id="montage-background"
          aria-label="Файл фона"
          type="file"
          accept={backgroundKind === 'video' ? 'video/*' : 'image/*'}
          required
          onChange={(event) => setBackground(event.target.files?.[0] ?? null)}
        />

        <label htmlFor="montage-ad-mode">Реклама</label>
        <select
          id="montage-ad-mode"
          value={adMode}
          onChange={(event) => {
            const value = event.target.value;
            if (
              value === 'none' ||
              value === 'png' ||
              value === 'video' ||
              value === 'insert'
            ) {
              setAdMode(value);
              setAdFile(null);
            }
          }}
        >
          {Object.entries(AD_MODES).map(([id, option]) => (
            <option key={id} value={id}>
              {option.label}
            </option>
          ))}
        </select>
        {'accept' in adOption && (
          <input
            key={adMode}
            id="montage-ad"
            aria-label="Файл рекламы"
            type="file"
            accept={adOption.accept}
            required
            onChange={(event) => setAdFile(event.target.files?.[0] ?? null)}
          />
        )}
        {adMode === 'video' && (
          <>
            <label htmlFor="montage-key-color">Цвет фона видеобаннера</label>
            <input
              id="montage-key-color"
              type="color"
              value={keyColor}
              onChange={(event) => setKeyColor(event.target.value)}
            />
            <p className="meta">
              Видеобаннер занимает весь вертикальный холст и повторяется без
              звука.
            </p>
          </>
        )}
        {adMode === 'insert' && (
          <>
            <label htmlFor="montage-insert-time">
              Время вставки в исходнике, с
            </label>
            <input
              id="montage-insert-time"
              type="number"
              step="0.001"
              min="0.001"
              value={insertSeconds}
              required
              onChange={(event) => setInsertSeconds(event.target.value)}
            />
            <p className="meta">
              Укажите паузу в речи. После рекламы ролик продолжится с той же
              секунды.
            </p>
          </>
        )}

        <label htmlFor="montage-subtitles">Субтитры из SRT</label>
        <input
          id="montage-subtitles"
          type="file"
          accept=".srt"
          onChange={(event) => setSubtitleFile(event.target.files?.[0] ?? null)}
        />
        <p className="meta">
          Без файла ClipFlow распознает русскую речь и вшивает титры
          автоматически.
        </p>
        <button
          type="submit"
          disabled={!source || !background || (adMode !== 'none' && !adFile)}
        >
          Собрать MP4
        </button>
      </fieldset>
      {progress && <p role="status">{progress}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {work && (
        <div className="actions">
          {result && (
            <a href={api.artifactContentUrl(result.artifact.id, true)}>
              Скачать MP4
            </a>
          )}
          <button type="button" disabled={busy} onClick={() => showWork(work)}>
            Открыть работу в редакторе
          </button>
        </div>
      )}
    </form>
  );
}
