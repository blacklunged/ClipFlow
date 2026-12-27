export interface SingleFlightOutcome<T> {
  readonly value: T;
  readonly shared: boolean;
}

export interface SingleFlightRunOptions {
  readonly signal?: AbortSignal;
}

interface PendingFlight<T> {
  readonly promise: Promise<T>;
  readonly controller: AbortController;
  waiters: number;
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException('The operation was aborted', 'AbortError');
}

/** Coalesces identical in-process work without retaining completed results. */
export class SingleFlight {
  private readonly pending = new Map<string, PendingFlight<unknown>>();

  get size(): number {
    return this.pending.size;
  }

  async run<T>(
    key: string,
    operation: (signal: AbortSignal) => Promise<T> | T,
    options: SingleFlightRunOptions = {},
  ): Promise<SingleFlightOutcome<T>> {
    const waiterSignal = options.signal;
    if (waiterSignal?.aborted) throw abortReason(waiterSignal);

    let flight = this.pending.get(key) as PendingFlight<T> | undefined;
    const shared = flight !== undefined;
    if (!flight) {
      const controller = new AbortController();
      const promise = Promise.resolve().then(() =>
        operation(controller.signal),
      );
      flight = { promise, controller, waiters: 0 };
      this.pending.set(key, flight);
      void promise
        .finally(() => {
          if (this.pending.get(key) === flight) this.pending.delete(key);
        })
        .catch(() => undefined);
    }

    const activeFlight = flight;
    activeFlight.waiters += 1;
    let active = true;
    let onAbort: (() => void) | undefined;
    const releaseWaiter = () => {
      if (!active) return;
      active = false;
      if (onAbort) waiterSignal?.removeEventListener('abort', onAbort);
      activeFlight.waiters -= 1;
    };

    try {
      if (!waiterSignal) {
        const value = await activeFlight.promise;
        return { value, shared };
      }
      const value = await new Promise<T>((resolve, reject) => {
        onAbort = () => {
          if (!active) return;
          releaseWaiter();
          if (activeFlight.waiters === 0) {
            if (this.pending.get(key) === activeFlight)
              this.pending.delete(key);
            activeFlight.controller.abort(waiterSignal.reason);
          }
          reject(abortReason(waiterSignal));
        };
        waiterSignal.addEventListener('abort', onAbort, { once: true });
        activeFlight.promise.then(
          (result) => {
            if (active) resolve(result);
          },
          (error: unknown) => {
            if (active) reject(error);
          },
        );
      });
      return { value, shared };
    } finally {
      releaseWaiter();
    }
  }
}
