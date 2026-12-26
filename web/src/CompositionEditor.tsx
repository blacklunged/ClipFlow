import { useMemo, useState } from 'react';
import {
  type CompositionLayout,
  CompositionLayoutError,
  createDefaultLayout,
  type LayoutBackground,
  type LayoutKind,
  resolveLayoutWindow,
  validateCompositionLayout,
} from '../../src/modules/clips/composition/layout.ts';
import {
  type CompositionGuide,
  type CompositionGuideVisibility,
  type CompositionVariant,
  copyCompositionVariant,
  createCompositionGuideVisibility,
  nextCompositionVariantId,
  toggleCompositionGuide,
  toggleCompositionVariantSelected,
  updateCompositionLayout,
  updateCompositionVariantName,
} from './composition.js';
import './composition.css';

export type CompositionEditorProps = {
  variants: readonly CompositionVariant[];
  onChange: (variants: CompositionVariant[]) => void;
  disabled: boolean;
  canvasWidth: number;
  canvasHeight: number;
  activeVariantId: string;
  onActivate: (id: string) => void;
};

const PRESETS: { kind: LayoutKind; label: string }[] = [
  { kind: 'cover', label: 'Заполнение кадра' },
  { kind: 'contain', label: 'Целиком в окне' },
  { kind: 'square', label: 'Квадратное окно' },
  { kind: 'circle', label: 'Круглое окно' },
];

function errorText(error: unknown): string {
  if (error instanceof CompositionLayoutError) {
    if (error.field === 'window')
      return 'Окно выходит за границы холста. Уменьшите его или сдвиньте к центру.';
    return `Проверьте значение «${error.field}».`;
  }
  return 'Не удалось проверить компоновку.';
}

function NumberControl(props: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const {
    label,
    value,
    min = 0,
    max = 1,
    step = 0.01,
    disabled,
    onChange,
  } = props;
  return (
    <label className="composition-control">
      <span>{label}</span>
      <input
        aria-label={label}
        type="range"
        min={min}
        max={max}
        step={step}
        value={
          Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min
        }
        disabled={disabled}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
      <output>{Number.isFinite(value) ? value.toFixed(2) : '—'}</output>
    </label>
  );
}

type NumericControlSpec = {
  field:
    | 'focusX'
    | 'focusY'
    | 'zoom'
    | 'centerX'
    | 'centerY'
    | 'widthByWidth'
    | 'heightByHeight'
    | 'sizeByWidth';
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
};

export function CompositionEditor({
  variants,
  onChange,
  disabled,
  canvasWidth,
  canvasHeight,
  activeVariantId,
  onActivate,
}: CompositionEditorProps) {
  const [guides, setGuides] = useState<CompositionGuideVisibility>(
    createCompositionGuideVisibility,
  );
  const active = variants.find((variant) => variant.id === activeVariantId);
  const checked = useMemo(() => {
    if (!active) return { error: null, window: null };
    try {
      const layout = validateCompositionLayout(active.layout);
      return {
        error: null,
        window: resolveLayoutWindow(layout, canvasWidth, canvasHeight),
      };
    } catch (error) {
      return { error: errorText(error), window: null };
    }
  }, [active, canvasHeight, canvasWidth]);

  const replaceActive = (
    update: (layout: CompositionLayout) => CompositionLayout,
  ) => {
    if (disabled || !active) return;
    onChange(updateCompositionLayout(variants, active.id, update));
  };

  const setLayoutKind = (kind: LayoutKind) => {
    replaceActive(() => createDefaultLayout(kind));
  };

  const setBackground = (background: LayoutBackground) => {
    replaceActive((layout) =>
      layout.kind === 'cover' ? layout : { ...layout, background },
    );
  };

  const windowStyle = checked.window
    ? {
        left: `${(checked.window.x / canvasWidth) * 100}%`,
        top: `${(checked.window.y / canvasHeight) * 100}%`,
        width: `${(checked.window.width / canvasWidth) * 100}%`,
        height: `${(checked.window.height / canvasHeight) * 100}%`,
      }
    : undefined;
  const numericControls: NumericControlSpec[] = [];
  if (active) {
    const layout = active.layout;
    if (layout.kind !== 'cover') {
      numericControls.push(
        { field: 'centerX', label: 'Центр окна X', value: layout.centerX },
        { field: 'centerY', label: 'Центр окна Y', value: layout.centerY },
      );
      if (layout.kind === 'contain') {
        numericControls.push(
          {
            field: 'widthByWidth',
            label: 'Ширина окна',
            value: layout.widthByWidth,
            min: 0.01,
          },
          {
            field: 'heightByHeight',
            label: 'Высота окна',
            value: layout.heightByHeight,
            min: 0.01,
          },
        );
      } else {
        numericControls.push({
          field: 'sizeByWidth',
          label: 'Размер окна',
          value: layout.sizeByWidth,
          min: 0.01,
        });
      }
    }
    if (layout.kind !== 'contain') {
      numericControls.push(
        { field: 'focusX', label: 'Фокус по X', value: layout.focusX },
        { field: 'focusY', label: 'Фокус по Y', value: layout.focusY },
        {
          field: 'zoom',
          label: 'Масштаб',
          value: layout.zoom,
          min: 1,
          max: 4,
          step: 0.05,
        },
      );
    }
  }

  return (
    <section
      className="composition-editor panel"
      aria-label="Редактор компоновки"
    >
      <div className="composition-heading">
        <h2>Компоновка вариантов</h2>
        <button
          type="button"
          disabled={disabled || !active}
          onClick={() => {
            if (!active) return;
            const copy = copyCompositionVariant(
              active,
              nextCompositionVariantId(),
            );
            onChange([...variants, copy]);
            onActivate(copy.id);
          }}
        >
          Копировать вариант
        </button>
      </div>

      <div className="composition-layout">
        <ul className="composition-variants" aria-label="Варианты компоновки">
          {variants.map((variant) => (
            <li
              className={`composition-variant${variant.id === activeVariantId ? ' is-active' : ''}`}
              key={variant.id}
            >
              <button
                className="composition-variant-focus"
                type="button"
                aria-pressed={variant.id === activeVariantId}
                disabled={disabled}
                onClick={() => onActivate(variant.id)}
              >
                {variant.name || 'Без названия'}
              </button>
              <label className="composition-selection">
                <input
                  type="checkbox"
                  aria-label={`Экспортировать вариант ${variant.name || 'без названия'}`}
                  checked={variant.selected}
                  disabled={disabled}
                  onChange={() =>
                    onChange(
                      toggleCompositionVariantSelected(variants, variant.id),
                    )
                  }
                />
                Экспортировать
              </label>
            </li>
          ))}
          {variants.length === 0 && (
            <li className="meta">Пока нет вариантов компоновки.</li>
          )}
        </ul>

        {active && (
          <div className="composition-controls">
            <label>
              Название варианта
              <input
                value={active.name}
                disabled={disabled}
                onChange={(event) =>
                  onChange(
                    updateCompositionVariantName(
                      variants,
                      active.id,
                      event.currentTarget.value,
                    ),
                  )
                }
              />
            </label>
            <label>
              Пресет
              <select
                value={active.layout.kind}
                disabled={disabled}
                onChange={(event) =>
                  setLayoutKind(event.currentTarget.value as LayoutKind)
                }
              >
                {PRESETS.map((preset) => (
                  <option value={preset.kind} key={preset.kind}>
                    {preset.label}
                  </option>
                ))}
              </select>
            </label>

            <div className="composition-preview-row">
              <div
                className="composition-canvas"
                style={{ aspectRatio: `${canvasWidth} / ${canvasHeight}` }}
                aria-label={`Схема холста ${canvasWidth} на ${canvasHeight}`}
                role="img"
              >
                <div className="composition-canvas-grid" />
                {guides.sides && (
                  <>
                    <i className="composition-guide composition-guide-left" />
                    <i className="composition-guide composition-guide-right" />
                  </>
                )}
                {guides.top && (
                  <i className="composition-guide composition-guide-top" />
                )}
                {guides.bottom && (
                  <i className="composition-guide composition-guide-bottom" />
                )}
                {windowStyle && (
                  <div
                    className={`composition-window composition-window-${active.layout.kind}`}
                    style={windowStyle}
                    aria-hidden="true"
                  >
                    {active.layout.kind !== 'contain' &&
                      active.layout.kind !== 'cover' && (
                        <span
                          className="composition-focus"
                          style={{
                            left: `${active.layout.focusX * 100}%`,
                            top: `${active.layout.focusY * 100}%`,
                          }}
                        />
                      )}
                  </div>
                )}
              </div>
              <fieldset className="composition-guide-controls">
                <legend>Направляющие редактора</legend>
                {(['sides', 'top', 'bottom'] satisfies CompositionGuide[]).map(
                  (guide) => (
                    <label key={guide}>
                      <input
                        type="checkbox"
                        checked={guides[guide]}
                        disabled={disabled}
                        onChange={() =>
                          setGuides((current) =>
                            toggleCompositionGuide(current, guide),
                          )
                        }
                      />
                      {
                        {
                          sides: 'Боковые поля',
                          top: 'Верхнее поле',
                          bottom: 'Нижнее поле',
                        }[guide]
                      }
                    </label>
                  ),
                )}
                <small>
                  Линии видны только в этой схеме и не входят в компоновку
                  экспорта.
                </small>
              </fieldset>
            </div>

            <div className="composition-fields">
              {numericControls.map((control) => (
                <NumberControl
                  key={control.field}
                  {...control}
                  disabled={disabled}
                  onChange={(value) =>
                    replaceActive((layout) =>
                      Object.assign(layout, { [control.field]: value }),
                    )
                  }
                />
              ))}
            </div>

            {active.layout.kind !== 'cover' && (
              <fieldset className="composition-background">
                <legend>Фон окна</legend>
                <label>
                  <input
                    type="radio"
                    name={`composition-background-${active.id}`}
                    checked={active.layout.background.kind === 'blur'}
                    disabled={disabled}
                    onChange={() => setBackground({ kind: 'blur' })}
                  />
                  Размытие
                </label>
                <label>
                  <input
                    type="radio"
                    name={`composition-background-${active.id}`}
                    checked={active.layout.background.kind === 'solid'}
                    disabled={disabled}
                    onChange={() =>
                      setBackground({ kind: 'solid', color: '#202830' })
                    }
                  />
                  Сплошной цвет
                </label>
                {active.layout.background.kind === 'solid' && (
                  <input
                    aria-label="Цвет фона"
                    type="color"
                    value={active.layout.background.color}
                    disabled={disabled}
                    onChange={(event) =>
                      setBackground({
                        kind: 'solid',
                        color: event.currentTarget.value.toUpperCase(),
                      })
                    }
                  />
                )}
              </fieldset>
            )}
            <p
              className={checked.error ? 'error' : 'composition-dimensions'}
              role={checked.error ? 'alert' : undefined}
            >
              {checked.error ??
                `Схема ${canvasWidth} × ${canvasHeight}.${checked.window ? ` Окно: ${checked.window.width} × ${checked.window.height} px, отступ ${checked.window.x}, ${checked.window.y}.` : ''}`}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
