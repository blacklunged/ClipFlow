import { validateAmountMicros, validateCurrency } from './money.js';
import { CostValidationError } from './types.js';

const maxScopeLength = 128;
const instantPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function parseInstant(value: unknown, field: string): Date {
  if (typeof value !== 'string') throw new CostValidationError(field);
  const match = instantPattern.exec(value);
  if (!match) throw new CostValidationError(field);

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number((match[7] ?? '').padEnd(3, '0') || '0');
  const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  )
    throw new CostValidationError(field);

  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, millisecond);
  const offsetMinutes =
    (match[9] === '-' ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  const instant = new Date(local.getTime() - offsetMinutes * 60_000);
  if (instant.getUTCFullYear() < 1) throw new CostValidationError(field);
  return instant;
}

export function validateBudgetScope(value: unknown, field = 'scope'): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxScopeLength ||
    value.trim().length === 0 ||
    hasControlCharacters(value)
  )
    throw new CostValidationError(field);
  return value;
}

export function validateBudgetDefinition(input: {
  readonly scope: unknown;
  readonly periodStart: unknown;
  readonly periodEnd: unknown;
  readonly currency: unknown;
  readonly limitMicros: unknown;
}): {
  readonly scope: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly currency: string;
  readonly limitMicros: bigint;
} {
  const scope = validateBudgetScope(input.scope);
  const start = parseInstant(input.periodStart, 'periodStart');
  const end = parseInstant(input.periodEnd, 'periodEnd');
  if (end.getTime() <= start.getTime())
    throw new CostValidationError('periodEnd');
  return {
    scope,
    periodStart: start.toISOString(),
    periodEnd: end.toISOString(),
    currency: validateCurrency(input.currency),
    limitMicros: validateAmountMicros(input.limitMicros, 'limitMicros'),
  };
}
