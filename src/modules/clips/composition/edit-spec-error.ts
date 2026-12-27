export class EditSpecValidationError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_EDIT_SPEC: ${field}`);
  }
}
