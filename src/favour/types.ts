export type FavourChannel = "qq" | "dingtalk" | "other";

export interface FavourKey {
  readonly channel: FavourChannel;
  readonly userId: string;
}

export interface FavourLevel {
  readonly min: number;
  readonly max: number;
  readonly name: string;
  readonly attitude: string;
  /** Cold handling: prefer [skip_reply] or minimal cool replies for casual chat; injected every turn. */
  readonly cold: boolean;
}

export interface FavourOptions {
  readonly min: number;
  readonly max: number;
  readonly initial: number;
  readonly maxIncrease: number;
  readonly maxDecrease: number;
  readonly levels: readonly FavourLevel[];
}

export interface FavourRecord {
  readonly channel: FavourChannel;
  readonly userId: string;
  readonly displayName: string;
  readonly score: number;
  readonly lastTurnId?: string;
  readonly lastReason: string;
  readonly updatedAt: number;
}

export type FavourLogSource = "tag" | "admin";

export interface FavourLogEntry {
  readonly id: number;
  readonly channel: FavourChannel;
  readonly userId: string;
  readonly displayName: string;
  readonly beforeScore: number;
  readonly afterScore: number;
  readonly delta: number;
  readonly reason: string;
  readonly source: FavourLogSource;
  readonly createdAt: number;
}

export interface ExtractedFavourDirectives {
  readonly text: string;
  readonly delta?: number;
  readonly reason?: string;
  readonly skipReply: boolean;
  readonly hadFavourTag: boolean;
}

export type FavourApplyResult =
  | {
      readonly ok: true;
      readonly before: FavourRecord;
      readonly after: FavourRecord;
      readonly clampedDelta: number;
    }
  | {
      readonly ok: false;
      readonly reason: "adjusted_this_turn" | "zero_delta";
    };
