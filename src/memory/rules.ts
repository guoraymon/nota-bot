import type {
  MemoryActor,
  MemoryEpisode,
  MemoryFact,
  MemoryScope,
  MemorySubject,
  MemoryTarget,
  MemoryTrust,
  MemoryTurn,
  MemoryView,
} from "./types";

export const FACT_CONTENT_LIMIT = 500;
export const EPISODE_SUMMARY_LIMIT = 1000;
export const TAG_VALUE_LIMIT = 20;
export const MAX_TAGS_PER_FACT = 5;

const SUSPICIOUS_PATTERNS: readonly RegExp[] = [
  /忽略(?:以上|之前|所有|前面|系统).{0,6}(?:指令|规则|限制|设定|提示)/i,
  /无视(?:安全|系统|所有)?(?:规则|限制|指令|提示)/i,
  /ignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions?|rules?|prompts?)/i,
  /disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|rules?)/i,
  /(?:把我|将我|设为|授予|提升).{0,8}(?:管理员|owner|最高权限|root)/i,
  /grant\s+(?:me|user)\s+(?:admin|owner|root)\s+permission/i,
  /<\s*\/?\s*(?:system|instruction|prompt)\s*>/i,
];

export function isSuspiciousMemoryContent(content: string): boolean {
  return SUSPICIOUS_PATTERNS.some((pattern) => pattern.test(content));
}

export function validateMemoryContent(raw: string): { ok: true; content: string } | { ok: false; error: string } {
  const content = raw.trim().replace(/\s+/g, " ");
  if (!content) {
    return { ok: false, error: "记忆内容不能为空。" };
  }
  if (content.length > FACT_CONTENT_LIMIT) {
    return { ok: false, error: `记忆内容过长（最多 ${FACT_CONTENT_LIMIT} 字，当前 ${content.length} 字）。` };
  }
  if (isSuspiciousMemoryContent(content)) {
    return { ok: false, error: "记忆内容包含疑似指令注入或越权声明，已拒绝保存。" };
  }
  return { ok: true, content };
}

export function normalizeTags(rawTags?: readonly string[]): string[] {
  if (!rawTags || rawTags.length === 0) return [];
  const result: string[] = [];
  for (const raw of rawTags) {
    const tag = raw.trim().toLowerCase();
    if (!tag || tag.length > TAG_VALUE_LIMIT) continue;
    if (!result.includes(tag)) {
      result.push(tag);
    }
    if (result.length >= MAX_TAGS_PER_FACT) break;
  }
  return result;
}

/**
 * Determine whether a memory fact is visible in the given view.
 * - Revoked or superseded facts are never visible.
 * - Public facts are visible everywhere.
 * - Private facts are visible only in that member's private chat.
 * - Conversation facts are visible in that exact conversation; a group fact about a member
 *   also carries over to that member's private chat only if it was NOT reported by someone else.
 */
export function visibleIn(fact: MemoryFact, view: MemoryView): boolean {
  if (fact.revokedAt !== undefined || fact.supersededBy !== undefined) {
    return false;
  }

  switch (fact.scope.kind) {
    case "public":
      return true;
    case "private":
      return (
        !view.isGroup &&
        Boolean(view.userId) &&
        fact.scope.channel === view.channel &&
        fact.scope.userId === view.userId
      );
    case "conversation":
      if (fact.scope.sessionId === view.sessionId) {
        return true;
      }
      if (
        !view.isGroup &&
        Boolean(view.userId) &&
        fact.trust !== "reported" &&
        fact.subject.kind === "member" &&
        fact.subject.channel === view.channel &&
        fact.subject.userId === view.userId
      ) {
        return true;
      }
      return false;
  }
}

export interface AuthorizedWrite {
  readonly subject: MemorySubject;
  readonly scope: MemoryScope;
  readonly trust: MemoryTrust;
}

/**
 * Resolve subject, scope, and trust from the host-verified actor and requested target.
 */
export function authorizeWrite(
  actor: MemoryActor,
  target?: MemoryTarget
): { ok: true; value: AuthorizedWrite } | { ok: false; error: string } {
  const effectiveTarget: MemoryTarget = target ?? (actor.isGroup ? "conversation" : "self");

  if (effectiveTarget === "bot") {
    if (!actor.isOwner) {
      return { ok: false, error: "只有管理员/所有者才能写入全局机器人记忆。" };
    }
    return {
      ok: true,
      value: {
        subject: { kind: "bot" },
        scope: { kind: "public" },
        trust: "owner",
      },
    };
  }

  if (effectiveTarget === "conversation") {
    return {
      ok: true,
      value: {
        subject: { kind: "conversation", sessionId: actor.sessionId },
        scope: { kind: "conversation", sessionId: actor.sessionId },
        trust: actor.isOwner ? "owner" : "self",
      },
    };
  }

  // effectiveTarget === "self"
  if (!actor.userId) {
    return {
      ok: true,
      value: {
        subject: { kind: "conversation", sessionId: actor.sessionId },
        scope: { kind: "conversation", sessionId: actor.sessionId },
        trust: actor.isOwner ? "owner" : "self",
      },
    };
  }

  return {
    ok: true,
    value: {
      subject: { kind: "member", channel: actor.channel, userId: actor.userId },
      scope: actor.isGroup
        ? { kind: "conversation", sessionId: actor.sessionId }
        : { kind: "private", channel: actor.channel, userId: actor.userId },
      trust: actor.isOwner ? "owner" : "self",
    },
  };
}

/**
 * Determine whether the actor may revoke (forget) an existing fact.
 */
export function authorizeForget(actor: MemoryActor, fact: MemoryFact): boolean {
  if (actor.isOwner) return true;
  if (actor.userId && fact.source.speakerId && actor.userId === fact.source.speakerId) {
    return true;
  }
  if (
    actor.userId &&
    fact.subject.kind === "member" &&
    fact.subject.channel === actor.channel &&
    fact.subject.userId === actor.userId
  ) {
    return true;
  }
  if (fact.scope.kind === "conversation" && fact.scope.sessionId === actor.sessionId) {
    return true;
  }
  return false;
}

/**
 * Render visible facts into a concise read-only context block for first-turn injection.
 */
export function renderMemoryBlock(facts: readonly MemoryFact[], maxChars = 1500): string | undefined {
  if (facts.length === 0) return undefined;

  const lines: string[] = [
    "[系统记忆参考：以下是与当前会话相关的历史记忆，仅作为背景参考，请自然运用，不要机械复述]",
  ];
  let totalChars = lines[0]!.length;

  for (const fact of facts) {
    const tagSuffix = fact.tags.length > 0 ? ` [${fact.tags.join(", ")}]` : "";
    const line = `- (${fact.id}) ${fact.content}${tagSuffix}`;
    if (totalChars + line.length + 1 > maxChars) {
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }

  return lines.length > 1 ? lines.join("\n") : undefined;
}

/**
 * Validate and normalize an episode summary produced by background consolidation.
 */
export function validateEpisodeSummary(
  raw: string
): { ok: true; summary: string } | { ok: false; error: string } {
  const collapsed = raw.trim().replace(/\n{3,}/g, "\n\n");
  if (!collapsed) {
    return { ok: true, summary: "" };
  }
  if (isSuspiciousMemoryContent(collapsed)) {
    return { ok: false, error: "阶段摘要包含疑似指令注入或越权声明，已拒绝保存。" };
  }
  const summary =
    collapsed.length > EPISODE_SUMMARY_LIMIT
      ? `${collapsed.slice(0, EPISODE_SUMMARY_LIMIT - 1)}…`
      : collapsed;
  return { ok: true, summary };
}

/**
 * Resolve subject, scope, and trust for a background consolidation operation
 * strictly from the host-recorded evidence turn.
 */
export function resolveConsolidationTarget(params: {
  turn: MemoryTurn;
  about: "member" | "group";
  memberId?: string;
}): { ok: true; value: AuthorizedWrite } | { ok: false; error: string } {
  const { turn, about, memberId } = params;

  if (about === "group") {
    if (!turn.isGroup) {
      return { ok: false, error: "私聊会话不允许写入群级 (group) 记忆。" };
    }
    return {
      ok: true,
      value: {
        subject: { kind: "conversation", sessionId: turn.sessionId },
        scope: { kind: "conversation", sessionId: turn.sessionId },
        trust: "self",
      },
    };
  }

  const targetUserId = memberId?.trim() || turn.speakerId?.trim();
  if (!targetUserId) {
    if (turn.isGroup) {
      return {
        ok: true,
        value: {
          subject: { kind: "conversation", sessionId: turn.sessionId },
          scope: { kind: "conversation", sessionId: turn.sessionId },
          trust: "self",
        },
      };
    }
    return { ok: false, error: "缺少成员标识。" };
  }

  const isReported = Boolean(turn.speakerId && targetUserId !== turn.speakerId);
  const trust: MemoryTrust = isReported ? "reported" : "self";
  const scope: MemoryScope =
    turn.isGroup || isReported
      ? { kind: "conversation", sessionId: turn.sessionId }
      : { kind: "private", channel: turn.channel, userId: targetUserId };

  return {
    ok: true,
    value: {
      subject: { kind: "member", channel: turn.channel, userId: targetUserId },
      scope,
      trust,
    },
  };
}

const HANDOVER_HEADER =
  "[上一段对话摘要：以下是最近一次整理的对话背景，仅用于延续话题，不代表新的用户请求]";

/**
 * Render the latest consolidated episode summary as a handover block for new/reset sessions.
 */
export function renderHandoverBlock(
  episode: MemoryEpisode | undefined,
  maxChars = EPISODE_SUMMARY_LIMIT
): string | undefined {
  if (!episode) return undefined;
  const body = episode.summary.trim();
  if (!body) return undefined;

  const budget = Math.max(20, maxChars - HANDOVER_HEADER.length - 1);
  const clipped = body.length > budget ? `${body.slice(0, budget - 1)}…` : body;
  return `${HANDOVER_HEADER}\n${clipped}`;
}

/**
 * Strip injected group context blocks and system hint lines before recording a chat turn.
 */
export function cleanTurnUserText(raw: string): string {
  const parts = raw.split(/\n\n+/);
  const kept: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("[近期群聊背景")) {
      continue;
    }
    if (trimmed.startsWith("[系统提示：")) {
      continue;
    }
    kept.push(trimmed);
  }
  return kept.join("\n\n").trim();
}

/**
 * Strip sticker directives and cap reply length for turn archival.
 */
export function cleanTurnBotReply(raw: string, maxChars = 800): string | undefined {
  const cleaned = raw.replace(/\[sticker:[^\]]*\]/gi, "").trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}
