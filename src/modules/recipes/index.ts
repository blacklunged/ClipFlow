// Recipe domain for the B04 package: a versioned candidate contract, explicit
// pause policy and a selection cache key. Pure logic without database, queue or
// provider access; a provider adapter lives in the infrastructure layer.
export * from './errors.js';
export * from './pause-policy.js';
export * from './recipes.js';
export * from './candidate.js';
export * from './selection-cache.js';
export * from './fixtures.js';
