// Stable error codes for the processing catalog domain. HTTP and queue
// boundaries map them to safe responses instead of leaking internal fields.
export type CatalogErrorCode =
  | 'CATALOG_INVALID_INPUT'
  | 'CATALOG_UNKNOWN_PRESET'
  | 'CATALOG_UNSUPPORTED_OPERATION'
  | 'CATALOG_IDEMPOTENCY_CONFLICT';

export class CatalogError extends Error {
  constructor(
    readonly code: CatalogErrorCode,
    readonly field?: string,
  ) {
    super(field ? `${code}: ${field}` : code);
    this.name = 'CatalogError';
  }
}

export class CatalogValidationError extends CatalogError {
  constructor(field: string) {
    super('CATALOG_INVALID_INPUT', field);
    this.name = 'CatalogValidationError';
  }
}

export class UnknownProcessingPresetError extends CatalogError {
  constructor(
    readonly presetId: string,
    readonly version: number | null,
  ) {
    super(
      'CATALOG_UNKNOWN_PRESET',
      version === null ? presetId : `${presetId}@${version}`,
    );
    this.name = 'UnknownProcessingPresetError';
  }
}

export class UnsupportedCatalogOperationError extends CatalogError {
  constructor(field: string) {
    super('CATALOG_UNSUPPORTED_OPERATION', field);
    this.name = 'UnsupportedCatalogOperationError';
  }
}

export class CatalogIdempotencyConflictError extends CatalogError {
  constructor(field: string) {
    super('CATALOG_IDEMPOTENCY_CONFLICT', field);
    this.name = 'CatalogIdempotencyConflictError';
  }
}
