export interface MessageBatcherOptions<T> {
  /** Delay after the last message before flushing (ms). Default: 1500. */
  debounceMs?: number;
  /** Maximum total wait from the first buffered message before forcing a flush (ms). Default: 5000. */
  maxWaitMs?: number;
  /** Maximum number of buffered items before forcing a flush. Default: 8. */
  maxItems?: number;
  /** Clock function (injectable for deterministic tests). */
  now?: () => number;
  /** Called with the accumulated items for a key when flushed. */
  onFlush: (key: string, items: readonly T[]) => void | Promise<void>;
  /** Optional error handler when onFlush throws or rejects. */
  onError?: (key: string, err: unknown) => void;
}

interface BatchBucket<T> {
  items: T[];
  firstAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Per-key debounce batcher that merges burst messages (e.g. text + image or multi-line sends)
 * into a single agent turn without adding latency across unrelated senders or chats.
 */
export class MessageBatcher<T> {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly maxItems: number;
  private readonly now: () => number;
  private readonly onFlush: (key: string, items: readonly T[]) => void | Promise<void>;
  private readonly onError?: (key: string, err: unknown) => void;
  private readonly buckets = new Map<string, BatchBucket<T>>();

  constructor(options: MessageBatcherOptions<T>) {
    this.debounceMs = Math.max(0, options.debounceMs ?? 1500);
    this.maxWaitMs = Math.max(0, options.maxWaitMs ?? 5000);
    this.maxItems = Math.max(1, options.maxItems ?? 8);
    this.now = options.now ?? (() => Date.now());
    this.onFlush = options.onFlush;
    this.onError = options.onError;
  }

  push(key: string, item: T): void {
    if (this.debounceMs <= 0) {
      this.emit(key, [item]);
      return;
    }

    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { items: [], firstAt: now };
      this.buckets.set(key, bucket);
    }
    bucket.items.push(item);

    if (bucket.items.length >= this.maxItems) {
      this.flush(key);
      return;
    }

    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = undefined;
    }

    const remainingMaxWait = Math.max(0, this.maxWaitMs - (now - bucket.firstAt));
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
    if (!bucket) return;
    if (bucket.timer) {
      clearTimeout(bucket.timer);
    }
    this.buckets.delete(key);
    if (bucket.items.length > 0) {
      this.emit(key, bucket.items);
    }
  }

  cancel(key: string): T[] {
    const bucket = this.buckets.get(key);
    if (!bucket) return [];
    if (bucket.timer) {
      clearTimeout(bucket.timer);
    }
    this.buckets.delete(key);
    return bucket.items;
  }

  stop(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) {
        clearTimeout(bucket.timer);
      }
    }
    this.buckets.clear();
  }

  get pendingKeys(): number {
    return this.buckets.size;
  }

  private emit(key: string, items: readonly T[]): void {
    Promise.resolve()
      .then(() => this.onFlush(key, items))
      .catch((err) => {
        if (this.onError) {
          this.onError(key, err);
        } else {
          console.error(`[MessageBatcher] flush failed for ${key}:`, err);
        }
      });
  }
}
