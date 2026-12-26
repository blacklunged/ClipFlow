import { CostValidationError } from './types.js';

export const COST_AMOUNT_SCALE = 6;
export const MICROS_PER_CURRENCY_UNIT = 1_000_000n;
export const MAX_COST_AMOUNT_MICROS = 9_223_372_036_854_775_807n;

export interface Money {
  readonly currency: string;
  readonly amountMicros: bigint;
}

const currencyPattern = /^[A-Z]{3}$/;
const decimalMoneyPattern = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/;

export function validateCurrency(value: unknown, field = 'currency'): string {
  if (typeof value !== 'string' || !currencyPattern.test(value))
    throw new CostValidationError(field);
  return value;
}

export function validateAmountMicros(
  value: unknown,
  field = 'amountMicros',
): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_COST_AMOUNT_MICROS)
    throw new CostValidationError(field);
  return value;
}

export function parseDecimalMoney(amount: string, currency: string): Money {
  const normalizedCurrency = validateCurrency(currency);
  if (typeof amount !== 'string' || amount.length > 20)
    throw new CostValidationError('amount');
  const match = decimalMoneyPattern.exec(amount);
  if (!match) throw new CostValidationError('amount');
  const whole = BigInt(match[1] as string);
  const fractional = (match[2] ?? '').padEnd(COST_AMOUNT_SCALE, '0');
  const amountMicros =
    whole * MICROS_PER_CURRENCY_UNIT + BigInt(fractional || '0');
  if (amountMicros > MAX_COST_AMOUNT_MICROS)
    throw new CostValidationError('amount');
  return { currency: normalizedCurrency, amountMicros };
}

export function formatDecimalMoney(money: Money): string {
  validateCurrency(money.currency);
  const amountMicros = validateAmountMicros(money.amountMicros);
  const whole = amountMicros / MICROS_PER_CURRENCY_UNIT;
  const remainder = amountMicros % MICROS_PER_CURRENCY_UNIT;
  if (remainder === 0n) return whole.toString();
  return `${whole.toString()}.${remainder
    .toString()
    .padStart(COST_AMOUNT_SCALE, '0')
    .replace(/0+$/, '')}`;
}
