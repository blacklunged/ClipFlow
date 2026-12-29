// Stable error codes for the recipe domain. HTTP, queue and worker boundaries
// map them to safe responses instead of leaking internal fields.
export type RecipeErrorCode =
  | 'RECIPE_INVALID_INPUT'
  | 'RECIPE_UNKNOWN_RECIPE'
  | 'RECIPE_UNSUPPORTED_PAUSE_POLICY'
  | 'RECIPE_UNPROVEN_BREAK';

export class RecipeError extends Error {
  constructor(
    readonly code: RecipeErrorCode,
    readonly field?: string,
  ) {
    super(field ? `${code}: ${field}` : code);
    this.name = 'RecipeError';
  }
}

export class RecipeValidationError extends RecipeError {
  constructor(field: string) {
    super('RECIPE_INVALID_INPUT', field);
    this.name = 'RecipeValidationError';
  }
}

export class UnknownRecipeError extends RecipeError {
  constructor(readonly recipeId: string) {
    super('RECIPE_UNKNOWN_RECIPE', recipeId);
    this.name = 'UnknownRecipeError';
  }
}

export class UnsupportedPausePolicyError extends RecipeError {
  constructor(readonly policy: string) {
    super('RECIPE_UNSUPPORTED_PAUSE_POLICY', policy);
    this.name = 'UnsupportedPausePolicyError';
  }
}

// A prose break without a proven sentence or scene boundary must not be trimmed
// silently inside a replica; the operator resolves it instead.
export class UnprovenBreakError extends RecipeError {
  constructor(readonly atMs: number) {
    super('RECIPE_UNPROVEN_BREAK', String(atMs));
    this.name = 'UnprovenBreakError';
  }
}
