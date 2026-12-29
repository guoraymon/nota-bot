const PAUSE_PHRASE_RE =
  /(?:别说话|闭嘴|别插嘴|别回了|安静点|先别说话|不要插话)/;

export interface GroupConversationGateOptions {
  /** Names/aliases that explicitly address the bot in group chat (case-insensitive substring). */
  triggerNames?: readonly string[];
  /** Active follow-up (hot chat) window duration in milliseconds. Default: 60_000 (60s). */
  windowMs?: number;
  /** Max consecutive unmentioned follow-ups allowed before cooling down. Default: 4. */
  maxConsecutiveFollowups?: number;
  /** Cooldown after an ambient reply or reaching maxConsecutiveFollowups. Default: 60_000 (60s). */
  ambientCooldownMs?: number;
  /** Pause duration in milliseconds after a pause phrase. Default: 30 * 60_000 (30m). */
  pauseDurationMs?: number;
  /** Clock override for testing. */
  now?: () => number;
}

export interface GroupMessageSignal {
  readonly senderId: string;
  readonly text: string;
  readonly isMediaOnly: boolean;
  readonly isReplyToOther: boolean;
  readonly hasMentionOthers: boolean;
  readonly hasMentionEveryone: boolean;
  readonly isCommand: boolean;
}

export type GroupTriggerDecision =
  | { readonly action: "trigger_name"; readonly matchedName: string; readonly reason: string }
  | { readonly action: "trigger_followup"; readonly reason: string }
  | { readonly action: "trigger_ambient"; readonly reason: string }
  | { readonly action: "pause"; readonly reason: string }
  | { readonly action: "skip"; readonly reason: string };

interface ActiveWindow {
  expiresAt: number;
  consecutiveFollowups: number;
}

interface GroupGateState {
  active?: ActiveWindow;
  ambientCooldownUntil?: number;
  pausedUntil?: number;
}

export function isPausePhrase(text: string): boolean {
  return PAUSE_PHRASE_RE.test(text);
}

/**
 * Case-insensitive substring match against normalized trigger names (length >= 2).
 */
export function matchesTriggerName(
  text: string,
  triggerNames: readonly string[]
): string | undefined {
  const haystack = text.toLowerCase();
  if (!haystack.trim()) return undefined;
  for (const rawName of triggerNames) {
    const trimmed = rawName.trim();
    if (trimmed.length < 2) continue;
    if (haystack.includes(trimmed.toLowerCase())) {
      return trimmed;
    }
  }
  return undefined;
}

/**
 * Deterministic group chat trigger & hot/cold conversation window controller.
 * - Explicitly naming the bot (without @-mentioning or replying to others) triggers immediately.
 * - Messages that @-mention or reply to other members are always filtered out (in both hot and cold chat).
 * - Within the hot-chat window after a bot reply, unmentioned text triggers `trigger_followup`.
 * - Outside the hot-chat window (when not in cooldown), open text triggers `trigger_ambient`.
 */
export class GroupConversationGate {
  private readonly triggerNames: readonly string[];
  private readonly windowMs: number;
  private readonly maxConsecutiveFollowups: number;
  private readonly ambientCooldownMs: number;
  private readonly pauseDurationMs: number;
  private readonly now: () => number;
  private readonly states = new Map<string, GroupGateState>();

  constructor(options: GroupConversationGateOptions = {}) {
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const raw of options.triggerNames ?? []) {
      const trimmed = raw.trim();
      if (trimmed.length < 2) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        normalized.push(trimmed);
      }
    }
    this.triggerNames = normalized;
    this.windowMs = Math.max(0, options.windowMs ?? 60_000);
    this.maxConsecutiveFollowups = Math.max(0, options.maxConsecutiveFollowups ?? 4);
    this.ambientCooldownMs = Math.max(0, options.ambientCooldownMs ?? 60_000);
    this.pauseDurationMs = Math.max(0, options.pauseDurationMs ?? 30 * 60_000);
    this.now = options.now ?? (() => Date.now());
  }

  private getOrCreate(groupKey: string): GroupGateState {
    let state = this.states.get(groupKey);
    if (!state) {
      state = {};
      this.states.set(groupKey, state);
    }
    return state;
  }

  private pruneExpired(state: GroupGateState, now: number): void {
    if (state.active && now > state.active.expiresAt) {
      state.active = undefined;
    }
    if (state.ambientCooldownUntil !== undefined && now >= state.ambientCooldownUntil) {
      state.ambientCooldownUntil = undefined;
    }
    if (state.pausedUntil !== undefined && now >= state.pausedUntil) {
      state.pausedUntil = undefined;
    }
  }

  evaluateUnmentioned(groupKey: string, signal: GroupMessageSignal): GroupTriggerDecision {
    const now = this.now();
    const state = this.getOrCreate(groupKey);
    this.pruneExpired(state, now);

    const isActiveWindow = Boolean(state.active);
    const canMatchName =
      !signal.hasMentionOthers &&
      !signal.hasMentionEveryone &&
      !signal.isReplyToOther &&
      !signal.isCommand;
    const matchedName = canMatchName
      ? matchesTriggerName(signal.text, this.triggerNames)
      : undefined;

    if (
      !signal.hasMentionOthers &&
      !signal.isReplyToOther &&
      isPausePhrase(signal.text) &&
      (matchedName || isActiveWindow)
    ) {
      state.pausedUntil = now + this.pauseDurationMs;
      state.active = undefined;
      return { action: "pause", reason: "pause_phrase" };
    }

    if (signal.isCommand) {
      return { action: "skip", reason: "command_requires_mention" };
    }

    if (signal.hasMentionEveryone) {
      return { action: "skip", reason: "mention_everyone" };
    }

    if (signal.hasMentionOthers) {
      return { action: "skip", reason: "mention_others" };
    }

    if (signal.isReplyToOther) {
      return { action: "skip", reason: "reply_to_other" };
    }

    if (matchedName) {
      state.pausedUntil = undefined;
      return {
        action: "trigger_name",
        matchedName,
        reason: `matched_name:${matchedName}`,
      };
    }

    if (signal.isMediaOnly) {
      return { action: "skip", reason: "media_only" };
    }

    if (state.pausedUntil !== undefined && now < state.pausedUntil) {
      return { action: "skip", reason: "paused" };
    }

    if (state.active) {
      if (state.active.consecutiveFollowups >= this.maxConsecutiveFollowups) {
        state.active = undefined;
        state.ambientCooldownUntil = Math.max(
          state.ambientCooldownUntil ?? 0,
          now + this.ambientCooldownMs
        );
        return { action: "skip", reason: "max_consecutive_followups" };
      }
      return { action: "trigger_followup", reason: "active_window" };
    }

    if (state.ambientCooldownUntil !== undefined && now < state.ambientCooldownUntil) {
      return { action: "skip", reason: "ambient_cooldown" };
    }

    return { action: "trigger_ambient", reason: "ambient_window" };
  }

  activate(groupKey: string, isFollowup = false): void {
    const now = this.now();
    const state = this.getOrCreate(groupKey);
    if (!isFollowup) {
      state.pausedUntil = undefined;
      state.active = {
        expiresAt: now + this.windowMs,
        consecutiveFollowups: 0,
      };
      return;
    }
    state.active = {
      expiresAt: now + this.windowMs,
      consecutiveFollowups: (state.active?.consecutiveFollowups ?? 0) + 1,
    };
  }

  /**
   * Record a delivered ambient (cold-chat) reply: start ambient cooldown and open the hot-chat window.
   */
  recordAmbient(groupKey: string): void {
    const now = this.now();
    const state = this.getOrCreate(groupKey);
    state.pausedUntil = undefined;
    state.ambientCooldownUntil = now + this.ambientCooldownMs;
    state.active = {
      expiresAt: now + this.windowMs,
      consecutiveFollowups: 0,
    };
  }

  /**
   * Extend the active window expiry without incrementing consecutiveFollowups.
   */
  touch(groupKey: string): void {
    const now = this.now();
    const state = this.states.get(groupKey);
    if (!state?.active) return;
    state.active.expiresAt = now + this.windowMs;
  }

  clear(groupKey: string): void {
    const state = this.states.get(groupKey);
    if (!state) return;
    state.active = undefined;
  }

  reset(groupKey: string): void {
    this.states.delete(groupKey);
  }
}
