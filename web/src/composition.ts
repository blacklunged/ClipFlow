import type { CompositionLayout } from '../../src/modules/clips/composition/layout.ts';
import type { RenderCaptionReference } from './api.js';

export type CompositionVariant = {
  id: string;
  name: string;
  layout: CompositionLayout;
  selected: boolean;
  captions: RenderCaptionReference | null;
};

export type CompositionGuide = 'sides' | 'top' | 'bottom';
export type CompositionGuideVisibility = Record<CompositionGuide, boolean>;

export function createCompositionGuideVisibility(): CompositionGuideVisibility {
  return { sides: false, top: false, bottom: false };
}

export function toggleCompositionGuide(
  visibility: CompositionGuideVisibility,
  guide: CompositionGuide,
): CompositionGuideVisibility {
  return { ...visibility, [guide]: !visibility[guide] };
}

function cloneLayout(layout: CompositionLayout): CompositionLayout {
  if (layout.kind === 'cover') return { ...layout };
  return { ...layout, background: { ...layout.background } };
}

export function copyCompositionVariant(
  variant: CompositionVariant,
  id: string,
  name = `${variant.name} — копия`,
): CompositionVariant {
  return {
    id,
    name,
    layout: cloneLayout(variant.layout),
    selected: false,
    captions: variant.captions ? { ...variant.captions } : null,
  };
}

export function updateCompositionLayout(
  variants: readonly CompositionVariant[],
  id: string,
  update: (layout: CompositionLayout) => CompositionLayout,
): CompositionVariant[] {
  return variants.map((variant) =>
    variant.id === id
      ? { ...variant, layout: update(cloneLayout(variant.layout)) }
      : variant,
  );
}

export function updateCompositionVariantName(
  variants: readonly CompositionVariant[],
  id: string,
  name: string,
): CompositionVariant[] {
  return variants.map((variant) =>
    variant.id === id ? { ...variant, name } : variant,
  );
}

export function toggleCompositionVariantSelected(
  variants: readonly CompositionVariant[],
  id: string,
): CompositionVariant[] {
  return variants.map((variant) =>
    variant.id === id ? { ...variant, selected: !variant.selected } : variant,
  );
}

export function nextCompositionVariantId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `composition-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}
