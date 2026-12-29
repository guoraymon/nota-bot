export interface GroupTurnScheduleOptions {
  /** Debounce delay in milliseconds before firing the pending turn. */
  delayMs: number;
  /** Optional maximum wait in milliseconds since the first message in this pending batch. */
  maxWaitMs?: number;
}

export interface GroupTurnSchedulerOptions<TPayload> {
  onFire: (groupKey: string, payload: TPayload, count: number) => Promise<void> | void;
  onError?: (groupKey: string, err: unknown) => void;
  /** Clock override for testing. */
  now?: () => number;
}

interface PendingTurn<TPayload> {
  payload: TPayload;
  count: number;
  firstQueuedAt: number;
  delayMs: number;
  maxWaitMs?: number;
}

interface GroupSlot<TPayload> {
  pending?: PendingTurn<TPayload>;
  timer?: ReturnType<typeof setTimeout>;
  busyDepth: number;
}

/**
 * Per-group debounce & turn serializer.
 * - Coalesces rapid group messages into a single turn keeping the latest payload.
 * - Caps continuous bursts with an optional `maxWaitMs`.
 * - Defers firing while a group is marked busy (`markBusy` or an in-flight `onFire`).
 * - Allows immediate cancellation when a fast-path mention/command arrives.
 */
export class GroupTurnScheduler<TPayload> {
  private readonly onFire: (groupKey: string, payload: TPayload, count: number) => Promise<void> | void;
  private readonly onError?: (groupKey: string, err: unknown) => void;
  private readonly now: () => number;
  private readonly slots = new Map<string, GroupSlot<TPayload>>();
  private stopped = false;

  constructor(options: GroupTurnSchedulerOptions<TPayload>) {
    this.onFire = options.onFire;
    this.onError = options.onError;
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreate(groupKey: string): GroupSlot<TPayload> {
    let slot = this.slots.get(groupKey);
    if (!slot) {
      slot = { busyDepth: 0 };
      this.slots.set(groupKey, slot);
    }
    return slot;
  }

  private clearTimer(slot: GroupSlot<TPayload>): void {
    if (slot.timer !== undefined) {
      clearTimeout(slot.timer);
      slot.timer = undefined;
    }
  }

  private cleanupIfEmpty(groupKey: string, slot: GroupSlot<TPayload>): void {
    if (slot.busyDepth === 0 && !slot.pending && slot.timer === undefined) {
      this.slots.delete(groupKey);
    }
  }

  private armTimer(groupKey: string, slot: GroupSlot<TPayload>): void {
    if (this.stopped || slot.busyDepth > 0 || !slot.pending) return;
    this.clearTimer(slot);

    const { delayMs, maxWaitMs, firstQueuedAt } = slot.pending;
    const waitMs =
      maxWaitMs !== undefined
        ? Math.min(delayMs, Math.max(0, firstQueuedAt + maxWaitMs - this.now()))
        : delayMs;

    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      void this.fire(groupKey);
    }, Math.max(0, waitMs));
  }

  private async fire(groupKey: string): Promise<void> {
    if (this.stopped) return;
    const slot = this.slots.get(groupKey);
    if (!slot || slot.busyDepth > 0 || !slot.pending) return;

    const pending = slot.pending;
    slot.pending = undefined;
    const release = this.markBusy(groupKey);

    try {
      await this.onFire(groupKey, pending.payload, pending.count);
    } catch (err) {
      this.onError?.(groupKey, err);
    } finally {
      release();
    }
  }

  schedule(groupKey: string, payload: TPayload, options: GroupTurnScheduleOptions): void {
    if (this.stopped) return;
    const now = this.now();
    const slot = this.getOrCreate(groupKey);
    const delayMs = Math.max(0, options.delayMs);
    const nextMaxWait = options.maxWaitMs !== undefined ? Math.max(0, options.maxWaitMs) : undefined;

    if (slot.pending) {
      slot.pending.payload = payload;
      slot.pending.count += 1;
      slot.pending.delayMs = delayMs;
      if (nextMaxWait !== undefined) {
        slot.pending.maxWaitMs =
          slot.pending.maxWaitMs !== undefined
            ? Math.min(slot.pending.maxWaitMs, nextMaxWait)
            : nextMaxWait;
      }
    } else {
      slot.pending = {
        payload,
        count: 1,
        firstQueuedAt: now,
        delayMs,
        maxWaitMs: nextMaxWait,
      };
    }

    if (slot.busyDepth > 0) {
      this.clearTimer(slot);
      return;
    }

    this.armTimer(groupKey, slot);
  }

  markBusy(groupKey: string): () => void {
    const slot = this.getOrCreate(groupKey);
    slot.busyDepth += 1;
    this.clearTimer(slot);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      slot.busyDepth = Math.max(0, slot.busyDepth - 1);
      if (slot.busyDepth === 0) {
        if (!this.stopped && slot.pending) {
          this.armTimer(groupKey, slot);
        } else {
          this.cleanupIfEmpty(groupKey, slot);
        }
      }
    };
  }

  cancel(groupKey: string): boolean {
    const slot = this.slots.get(groupKey);
    if (!slot) return false;
    const hadPending = Boolean(slot.pending) || slot.timer !== undefined;
    this.clearTimer(slot);
    slot.pending = undefined;
    this.cleanupIfEmpty(groupKey, slot);
    return hadPending;
  }

  hasPending(groupKey: string): boolean {
    return Boolean(this.slots.get(groupKey)?.pending);
  }

  isBusy(groupKey: string): boolean {
    return (this.slots.get(groupKey)?.busyDepth ?? 0) > 0;
  }

  stop(): void {
    this.stopped = true;
    for (const slot of this.slots.values()) {
      this.clearTimer(slot);
      slot.pending = undefined;
    }
    this.slots.clear();
  }
}
