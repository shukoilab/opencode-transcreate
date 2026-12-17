/**
 * @purpose Per-key FIFO async mutex and leak-free timeout wrapper.
 * @rationale Serializes rapid/steered prompt executions within the same `sessionID` while evicting idle map entries immediately to prevent memory leaks.
 * @invariants Lock queues execute strictly FIFO; map entries are removed as soon as their tail settles; timeout timers are cleared on both success and failure.
 */

/**
 * @purpose Keyed FIFO async lock manager with zero idle memory retention.
 */
export class SessionLockManager {
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * @purpose Run `fn` exclusively for `key`, preserving arrival order.
   * @param key Lock key (typically `sessionID`).
   * @param fn Async operation to execute under the lock.
   * @returns Resolves or rejects with `fn`'s outcome.
   * @invariants Previous failure never blocks subsequent waiters; map key is deleted when `next` is the active tail.
   */
  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let releaseTail: () => void = () => {};
    const currentTail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    this.tails.set(key, currentTail);

    await previous.catch(() => {});
    try {
      return await fn();
    } finally {
      releaseTail();
      if (this.tails.get(key) === currentTail) {
        this.tails.delete(key);
      }
    }
  }

  /**
   * @purpose Return the count of currently locked keys (used for diagnostics and tests).
   */
  get activeCount(): number {
    return this.tails.size;
  }
}

/**
 * @purpose Race a promise against a hard deadline and optional `AbortSignal` without leaking timers, listeners, or unhandled rejections.
 * @param promise Underlying operation.
 * @param timeoutMs Deadline in milliseconds.
 * @param label Short operation label for the timeout/abort error message.
 * @param signal Optional external cancellation signal.
 * @returns Resolved value of `promise`.
 * @throws Error if deadline expires or `signal` aborts before `promise` settles.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal
): Promise<T> {
  // Attach a no-op rejection handler on the original promise so a late rejection after timeout/abort is never unhandled.
  promise.catch(() => {});

  if (signal?.aborted) {
    throw new Error(`${label} aborted`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const racePromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    if (signal) {
      onAbort = () => {
        reject(new Error(`${label} aborted`));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([promise, racePromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
