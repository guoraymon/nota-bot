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
    readonly via: "tool" | "admin";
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
