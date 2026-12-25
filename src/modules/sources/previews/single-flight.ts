export interface SingleFlightOutcome<T> {
  readonly value: T;
  readonly shared: boolean;
}

/** Coalesces identical in-process work without retaining completed results. */
export class SingleFlight {
  private readonly pending = new Map<string, Promise<unknown>>();

  get size(): number {
    return this.pending.size;
  }

  async run<T>(
    key: string,
    operation: () => Promise<T> | T,
  ): Promise<SingleFlightOutcome<T>> {
    const existing = this.pending.get(key);
    if (existing) {
      return { value: (await existing) as T, shared: true };
    }
    const promise = Promise.resolve().then(operation);
    this.pending.set(key, promise);
    try {
      return { value: await promise, shared: false };
    } finally {
      if (this.pending.get(key) === promise) this.pending.delete(key);
    }
  }
}
