import type {
  RecognitionOperationView,
  RecognitionPriceEstimate,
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

export function recognitionPriceLabel(
  estimate: RecognitionPriceEstimate,
): string {
  if (estimate.status === 'unknown') {
    const reason =
      estimate.reason === 'DURATION_UNAVAILABLE'
        ? 'длительность источника неизвестна'
        : 'ставка неприменима';
    return `Цена не определена: ${reason}; значение не считается нулём.`;
  }
  return `Оценка: ${estimate.currency} ${estimate.amount} · ${estimate.rateUsdPerMinute} ${estimate.currency}/мин (${estimate.checkedAt}; округление вверх до 0.000001 ${estimate.currency})`;
}

export function recognitionProviderExplanation(
  plan: RecognitionScopePlanView,
): string {
  if (plan.provider.available)
    return 'Провайдер Deepgram доступен: автоматический запуск можно выполнить после выбора бюджета.';
  return 'Deepgram не настроен: автоматический платный запуск недоступен. Ручной импорт SRT, VTT или JSON продолжает работать.';
}

export function recognitionAutomaticStartAvailable(
  plan: RecognitionScopePlanView | null,
): boolean {
  return plan?.provider.available === true;
}

export function recognitionMicrosLabel(
  currency: string,
  amountMicros: string | null,
): string {
  if (amountMicros === null) return 'не определено';
  let micros: bigint;
  try {
    micros = BigInt(amountMicros);
  } catch {
    return 'не определено';
  }
  if (micros < 0n) return 'не определено';
  const whole = micros / 1_000_000n;
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0');
  return `${currency} ${whole}.${fraction}`;
}

export function recognitionOperationStateLabel(
  state: RecognitionOperationView['state'],
): string {
  const labels: Record<RecognitionOperationView['state'], string> = {
    prepared: 'подготовлена',
    dispatched: 'отправлена провайдеру',
    uncertain: 'исход не определён',
    succeeded: 'успешно',
    not_charged: 'не списано',
    failed: 'ошибка',
  };
  return labels[state];
}

export function recognitionReconciliationLabel(
  status: RecognitionOperationView['reconciliationStatus'],
): string {
  const labels: Record<
    RecognitionOperationView['reconciliationStatus'],
    string
  > = {
    not_required: 'не требуется',
    pending: 'ожидает сверки',
    completed: 'сверка завершена',
    no_charge: 'списание не подтверждено',
  };
  return labels[status];
}

export function recognitionExpenseLabel(
  expense: RecognitionOperationView['expense'],
): string {
  if (expense.state === 'charged') {
    return `${recognitionMicrosLabel(expense.currency, expense.actualMicros ?? expense.estimateMicros)} · списано`;
  }
  if (expense.state === 'reserved') {
    return `${recognitionMicrosLabel(expense.currency, expense.reserveMicros ?? expense.estimateMicros)} · зарезервировано, списание не подтверждено`;
  }
  if (expense.state === 'released') {
    return `${recognitionMicrosLabel(expense.currency, expense.actualMicros)} · резерв освобождён, списание не подтверждено`;
  }
  return `${expense.currency}: расход не определён; значение не считается нулём.`;
}
