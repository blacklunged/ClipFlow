import type {
  RecognitionOperationView,
  RecognitionScopeMode,
  RecognitionScopePlanView,
  RecognitionTrackView,
} from './api.js';
import { formatTimecodeMs } from './highlights.ts';

export function recognitionScopeLabel(mode: RecognitionScopeMode): string {
  return mode === 'full' ? 'Весь выпуск' : 'Выделение';
}

export function recognitionDurationLabel(durationMs: number | null): string {
  return durationMs === null
    ? 'длительность неизвестна'
    : formatTimecodeMs(durationMs);
}

export function recognitionTrackLabel(track: RecognitionTrackView): string {
  return track.label;
}

export function recognitionProviderExplanation(
  plan: RecognitionScopePlanView,
): string {
  if (!plan.provider.available && plan.coverage?.cacheHit)
    return 'Whisper small · русский язык. Доступна сохранённая расшифровка.';
  return plan.provider.available
    ? 'clipyyy · Whisper small · русский язык. Результат будет подготовлен в фоновой операции.'
    : `Автоматическое распознавание недоступно${plan.provider.reason ? ` (${plan.provider.reason})` : ''}. Ручной импорт SRT, VTT или JSON доступен.`;
}

export function recognitionAutomaticStartAvailable(
  plan: RecognitionScopePlanView | null,
): boolean {
  return (
    plan?.coverage !== null &&
    (plan?.provider.available === true || plan?.coverage?.cacheHit === true)
  );
}

export function recognitionOperationStateLabel(
  status: RecognitionOperationView['status'],
): string {
  const labels: Record<RecognitionOperationView['status'], string> = {
    pending: 'ожидает постановки в очередь',
    queued: 'в очереди',
    running: 'распознаётся',
    waiting_manual: 'ожидает ручного результата',
    waiting_review: 'ожидает проверки',
    succeeded: 'завершено',
    failed: 'ошибка',
    skipped: 'пропущено',
    cancelled: 'отменено',
  };
  return labels[status];
}

export function recognitionResultStateLabel(
  resultState: RecognitionOperationView['resultState'],
): string {
  if (resultState === 'empty') return 'Речь не обнаружена: результат пустой.';
  if (resultState === 'partial')
    return 'Частичное распознавание: проверьте покрытие.';
  if (resultState === 'complete') return 'Получена полная расшифровка.';
  return 'Результат ещё не сформирован.';
}

export function recognitionCanCancel(
  status: RecognitionOperationView['status'],
): boolean {
  return ['pending', 'queued', 'running'].includes(status);
}
