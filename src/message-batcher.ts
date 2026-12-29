export interface MessageBatcherOptions<T> {
  /** Delay after the last deferred message before flushing (ms). Default: 1500. */
  debounceMs?: number;
  /** Maximum total wait from the first deferred message before forcing a flush (ms). Default: 5000. */
  maxWaitMs?: number;
  /** Maximum number of buffered items before forcing a flush while idle. Default: 8. */
  maxItems?: number;
  /** Clock function (injectable for deterministic tests). */
  now?: () => number;
  /** Called with the accumulated items for a key when flushed. */
  onFlush: (key: string, items: readonly T[]) => void | Promise<void>;
  /** Optional error handler when onFlush throws or rejects. */
  onError?: (key: string, err: unknown) => void;
}

export interface MessageBatchPushOptions {
  /**
   * When true and the key is idle, wait up to `debounceMs` for follow-up messages
   * (useful for pure images or bare @-mentions). When false (default), flush immediately
   * if idle; if a flush for the same key is already running, items always coalesce until it finishes.
   */
  defer?: boolean;
}

interface BatchBucket<T> {
  items: T[];
  firstAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
}

/**
 * Per-key hybrid batcher:
 * - Idle normal messages (`defer: false`) dispatch immediately (0ms).
 * - Idle deferred messages (`defer: true`, e.g. pure images or bare @-mentions) wait up to `debounceMs`;
 *   a follow-up normal message immediately merges and flushes both together.
 * - While an `onFlush` for the same key is running, subsequent messages coalesce into a single next batch.
 */
export class MessageBatcher<T> {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly maxItems: number;
  private readonly now: () => number;
  private readonly onFlush: (key: string, items: readonly T[]) => void | Promise<void>;
  private readonly onError?: (key: string, err: unknown) => void;
  private readonly buckets = new Map<string, BatchBucket<T>>();
  private stopped = false;

  constructor(options: MessageBatcherOptions<T>) {
    this.debounceMs = Math.max(0, options.debounceMs ?? 1500);
    this.maxWaitMs = Math.max(0, options.maxWaitMs ?? 5000);
    this.maxItems = Math.max(1, options.maxItems ?? 8);
    this.now = options.now ?? (() => Date.now());
    this.onFlush = options.onFlush;
    this.onError = options.onError;
  }

  push(key: string, item: T, options?: MessageBatchPushOptions): void {
    if (this.stopped) return;

    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { items: [], firstAt: now, running: false };
      this.buckets.set(key, bucket);
    } else if (bucket.firstAt === undefined) {
      bucket.firstAt = now;
    }
    bucket.items.push(item);

    if (bucket.running) {
      return;
    }

    if (!options?.defer || this.debounceMs <= 0 || bucket.items.length >= this.maxItems) {
      this.flush(key);
      return;
    }

    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }

    const firstAt = bucket.firstAt ?? now;
    const remainingMaxWait = Math.max(0, this.maxWaitMs - (now - firstAt));
    const delay = Math.min(this.debounceMs, remainingMaxWait);
    if (delay <= 0) {
      this.flush(key);
      return;
    }

    bucket.timer = setTimeout(() => {
      this.flush(key);
    }, delay);
  }

  flush(key: string): void {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.running || bucket.items.length === 0) return;

    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }
    bucket.firstAt = undefined;
    const items = bucket.items.splice(0);
    bucket.running = true;

    Promise.resolve()
      .then(() => this.onFlush(key, items))
      .catch((err) => {
        if (this.onError) {
          this.onError(key, err);
        } else {
          console.error(`[MessageBatcher] flush failed for ${key}:`, err);
        }
      })
      .finally(() => {
        bucket.running = false;
        if (!this.stopped && bucket.items.length > 0) {
          this.flush(key);
        } else if (!bucket.timer && bucket.items.length === 0) {
          this.buckets.delete(key);
        }
      });
  }

  cancel(key: string): T[] {
    const bucket = this.buckets.get(key);
    if (!bucket) return [];
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }
    bucket.firstAt = undefined;
    const discarded = bucket.items.splice(0);
    if (!bucket.running) {
      this.buckets.delete(key);
    }
    return discarded;
  }

  stop(): void {
    this.stopped = true;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
        bucket.timer = undefined;
      }
      bucket.firstAt = undefined;
      bucket.items.length = 0;
      if (!bucket.running) {
        this.buckets.delete(key);
      }
    }
  }

  get pendingKeys(): number {
    let count = 0;
    for (const bucket of this.buckets.values()) {
      if (bucket.items.length > 0) {
        count++;
      }
    }
    return count;
  }
}
