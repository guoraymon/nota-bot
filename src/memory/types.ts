export type MemoryChannel = "qq" | "dingtalk" | "other";

export type MemorySubject =
  | { readonly kind: "bot" }
  | { readonly kind: "member"; readonly channel: MemoryChannel; readonly userId: string }
  | { readonly kind: "conversation"; readonly sessionId: string };

export type MemoryScope =
  | { readonly kind: "private"; readonly channel: MemoryChannel; readonly userId: string }
  | { readonly kind: "conversation"; readonly sessionId: string }
  | { readonly kind: "public" };

export type MemoryTrust = "owner" | "self" | "reported";

export type MemoryTarget = "self" | "conversation" | "bot";

export interface MemoryFact {
  readonly id: string;
  readonly subject: MemorySubject;
  readonly scope: MemoryScope;
  readonly content: string;
  readonly tags: readonly string[];
  readonly source: {
    readonly via: "tool" | "admin" | "dream";
    readonly sessionId: string;
    readonly speakerId?: string;
  };
  readonly trust: MemoryTrust;
  readonly createdAt: number;
  readonly lastUsedAt?: number;
  readonly useCount: number;
  readonly revokedAt?: number;
  readonly supersededBy?: string;
}

/** Host-verified actor for the current turn. */
export interface MemoryActor {
  readonly channel: MemoryChannel;
  readonly sessionId: string;
  readonly isGroup: boolean;
  readonly userId?: string;
  readonly isOwner?: boolean;
}

/** Host-verified visibility context for reading/searching memory. */
export interface MemoryView {
  readonly channel: MemoryChannel;
  readonly sessionId: string;
  readonly isGroup: boolean;
  /** Present in private (c2c) chats to allow viewing that member's private facts. */
  readonly userId?: string;
}

export interface MemoryTurnMention {
  readonly id: string;
  readonly name: string;
}

export type MemoryTurnKind = "chat" | "ambient";

export interface MemoryTurn {
  readonly id: number;
  readonly sessionId: string;
  readonly channel: MemoryChannel;
  readonly isGroup: boolean;
  readonly kind: MemoryTurnKind;
  readonly speakerId?: string;
  readonly speakerName?: string;
  readonly mentions?: readonly MemoryTurnMention[];
  readonly userText: string;
  readonly botReply?: string;
  readonly createdAt: number;
}

export interface MemoryEpisode {
  readonly id: string;
  readonly sessionId: string;
  readonly channel: MemoryChannel;
  readonly isGroup: boolean;
  readonly fromTurnId: number;
  readonly toTurnId: number;
  readonly summary: string;
  readonly createdAt: number;
}

export type MemoryDreamRunStatus = "running" | "succeeded" | "failed";

export interface MemoryDreamRun {
  readonly id: string;
  readonly sessionId: string;
  readonly status: MemoryDreamRunStatus;
  readonly fromTurnId: number;
  readonly toTurnId: number;
  readonly appliedCount: number;
  readonly skippedCount: number;
  readonly skippedReasons: readonly string[];
  readonly summary?: string;
  readonly error?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export type ConsolidationOpKind = "add" | "update" | "supersede";

export interface ConsolidationOperation {
  readonly op: ConsolidationOpKind;
  readonly factId?: string;
  readonly about: "member" | "group";
  readonly memberId?: string;
  readonly content: string;
  readonly tags?: readonly string[];
  readonly evidenceTurnId: number;
}

export interface ConsolidationApplyResult {
  readonly appliedCount: number;
  readonly skippedCount: number;
  readonly skippedReasons: string[];
  readonly createdIds: string[];
  readonly updatedIds: string[];
  readonly supersededIds: string[];
  readonly episode?: MemoryEpisode;
}

export interface PendingTurnSession {
  readonly sessionId: string;
  readonly channel: MemoryChannel;
  readonly isGroup: boolean;
  readonly watermark: number;
  readonly pendingCount: number;
  readonly pendingChars: number;
  readonly lastTurnAt: number;
}
