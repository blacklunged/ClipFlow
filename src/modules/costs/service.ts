import { randomUUID } from 'node:crypto';
import {
  createCostReleaseFingerprint,
  createCostRequestFingerprint,
  normalizeJsonObject,
} from './fingerprint.js';
import { validateBudgetDefinition } from './budget.js';
import { validateAmountMicros, validateCurrency } from './money.js';
import {
  type BudgetListFilter,
  type BudgetRecordResult,
  type BudgetUsage,
  type CostEntry,
  type CostKind,
  type CostListFilter,
  type CostRecordResult,
  type CostReleaseResult,
  type CostRepository,
  type CostSettlementResult,
  type CostUsage,
  CostValidationError,
  type CreateBudgetInput,
  type NewCostEntry,
  type RecordCostInput,
  type ReleaseCostInput,
} from './types.js';

const maxIdentifierLength = 128;
const maxReleaseReasonLength = 512;

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function identifier(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxIdentifierLength ||
    hasControlCharacters(value)
  )
    throw new CostValidationError(field);
  return value;
}

function optionalIdentifier(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return identifier(value, field);
}

function releaseReason(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > maxReleaseReasonLength
  )
    throw new CostValidationError('reason');
  return value;
}

function validateKind(value: unknown, field = 'kind'): CostKind {
  if (value !== 'estimate' && value !== 'reserve' && value !== 'actual')
    throw new CostValidationError(field);
  return value;
}

export class CostService {
  constructor(
    private readonly repository: CostRepository,
    private readonly newId: () => string = () => `cost-${randomUUID()}`,
    private readonly newBudgetId: () => string = () => `budget-${randomUUID()}`,
  ) {}

  createBudget(input: CreateBudgetInput): Promise<BudgetRecordResult> {
    const definition = validateBudgetDefinition(input);
    return this.repository.createBudget({
      id: identifier(this.newBudgetId(), 'id'),
      ...definition,
    });
  }

  findBudgetById(
    id: string,
  ): Promise<BudgetRecordResult['budget'] | undefined> {
    return this.repository.findBudgetById(identifier(id, 'id'));
  }

  listBudgets(
    filter: BudgetListFilter = {},
  ): Promise<BudgetRecordResult['budget'][]> {
    return this.repository.listBudgets({
      ...(filter.scope === undefined
        ? {}
        : { scope: identifier(filter.scope, 'scope') }),
      ...(filter.currency === undefined
        ? {}
        : { currency: validateCurrency(filter.currency) }),
    });
  }

  budgetUsage(id: string): Promise<BudgetUsage | undefined> {
    return this.repository.getBudgetUsage(identifier(id, 'id'));
  }

  recordEstimate(input: RecordCostInput): Promise<CostRecordResult> {
    return this.repository.record(this.prepareRecord(input, 'estimate'));
  }

  reserve(input: RecordCostInput): Promise<CostRecordResult> {
    return this.repository.record(this.prepareRecord(input, 'reserve'));
  }

  recordActual(input: RecordCostInput): Promise<CostRecordResult> {
    return this.repository.record(this.prepareRecord(input, 'actual'));
  }

  settle(input: RecordCostInput): Promise<CostSettlementResult> {
    const expectedBudgetId = optionalIdentifier(input.budgetId, 'budgetId');
    const actual = this.prepareRecord({ ...input, budgetId: null }, 'actual');
    return this.repository.settleReserve({
      reserveOperationId: actual.operationId,
      actual,
      expectedBudgetId,
    });
  }

  release(input: ReleaseCostInput): Promise<CostReleaseResult> {
    const operationId = identifier(input.operationId, 'operationId');
    const actorId = identifier(input.actorId, 'actorId');
    const reason = releaseReason(input.reason);
    const evidence = normalizeJsonObject(input.evidence ?? {}, 'evidence');
    const metadata = normalizeJsonObject(input.metadata ?? {}, 'metadata');
    return this.repository.releaseReserve({
      operationId,
      actorId,
      reason,
      evidence,
      metadata,
      releaseFingerprint: createCostReleaseFingerprint({
        operationId,
        actorId,
        reason,
        evidence,
        metadata,
      }),
    });
  }

  findById(id: string): Promise<CostEntry | undefined> {
    return this.repository.findById(identifier(id, 'id'));
  }

  findByOperation(
    operationId: string,
    kind: CostKind,
  ): Promise<CostEntry | undefined> {
    return this.repository.findByOperation(
      identifier(operationId, 'operationId'),
      validateKind(kind),
    );
  }

  list(filter: CostListFilter = {}): Promise<CostEntry[]> {
    return this.repository.list({
      ...(filter.operationId === undefined
        ? {}
        : { operationId: identifier(filter.operationId, 'operationId') }),
      ...(filter.currency === undefined
        ? {}
        : { currency: validateCurrency(filter.currency) }),
      ...(filter.workId === undefined
        ? {}
        : { workId: identifier(filter.workId, 'workId') }),
      ...(filter.pipelineAttemptId === undefined
        ? {}
        : {
            pipelineAttemptId: identifier(
              filter.pipelineAttemptId,
              'pipelineAttemptId',
            ),
          }),
      ...(filter.kind === undefined ? {} : { kind: validateKind(filter.kind) }),
    });
  }

  usage(currency: string): Promise<CostUsage> {
    return this.repository.getUsage(validateCurrency(currency));
  }

  withCurrencyLock<T>(
    currency: string,
    work: (service: CostService) => Promise<T>,
  ): Promise<T> {
    return this.repository.withCurrencyLock(
      validateCurrency(currency),
      (repository) =>
        work(new CostService(repository, this.newId, this.newBudgetId)),
    );
  }

  private prepareRecord(input: RecordCostInput, kind: CostKind): NewCostEntry {
    const id = identifier(this.newId(), 'id');
    const operationId = identifier(input.operationId, 'operationId');
    const actorId = identifier(input.actorId, 'actorId');
    const workId = optionalIdentifier(input.workId, 'workId');
    const pipelineAttemptId = optionalIdentifier(
      input.pipelineAttemptId,
      'pipelineAttemptId',
    );
    const currency = validateCurrency(input.currency);
    const amountMicros = validateAmountMicros(input.amountMicros);
    if (
      kind !== 'reserve' &&
      input.budgetId !== undefined &&
      input.budgetId !== null
    )
      throw new CostValidationError('budgetId');
    const budgetId =
      kind === 'reserve'
        ? optionalIdentifier(input.budgetId, 'budgetId')
        : null;
    const evidence = normalizeJsonObject(input.evidence ?? {}, 'evidence');
    const metadata = normalizeJsonObject(input.metadata ?? {}, 'metadata');
    return {
      id,
      operationId,
      kind,
      workId,
      pipelineAttemptId,
      actorId,
      currency,
      amountMicros,
      budgetId,
      evidence,
      metadata,
      requestFingerprint: createCostRequestFingerprint({
        operationId,
        kind,
        workId,
        pipelineAttemptId,
        actorId,
        currency,
        amountMicros,
        budgetId,
        evidence,
        metadata,
      }),
    };
  }
}
