export const DEFAULT_SEGMENT_MAX_LENGTH = 300;
export const DEFAULT_SEGMENT_MAX_SEGMENTS = 4;
export const DEFAULT_SEGMENT_MIN_LENGTH = 6;

export interface SegmentReplyOptions {
  readonly maxSegments?: number;
  readonly maxLength?: number;
  readonly minSegmentLength?: number;
}

interface Fragment {
  text: string;
  separator: string;
}

const NOSPLIT_RE = /^\s*<!--\s*nosplit\s*-->\s*/iu;
const BLOCK_MARKDOWN_RE = /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+\.\s|```|~~~|\||>)/u;
const TERMINATORS_RE = /[。！？!?…~～]+/gu;
const URL_RE = /https?:\/\/\S+/gu;
const COMMENT_RE = /<!--[\s\S]*?-->/gu;
const INLINE_CODE_RE = /`[^`]+`/gu;
const LATIN_RE = /[A-Za-z0-9]/u;
const ASCII_TERMINATOR_RE = /^[!?~]+$/u;
const TRAILING_URL_RE = /https?:\/\/\S+$/u;
const TRAILING_PERIOD_RE = /(?:(?<!\.)\.|[。，、；]+)+$/u;

const PAIRS: Readonly<Record<string, string>> = {
  "（": "）",
  "《": "》",
  "【": "】",
  "「": "」",
  "『": "』",
  "“": "”",
  "‘": "’",
  "(": ")",
  "[": "]",
  "{": "}",
};
const CLOSERS = new Set(Object.values(PAIRS));

function hasBlockMarkdown(text: string): boolean {
  return BLOCK_MARKDOWN_RE.test(text);
}

function weight(text: string): number {
  return Array.from(text.replace(/\s+/gu, "")).length;
}

function trimTrailingPeriod(text: string): string {
  const trimmedEnd = text.trimEnd();
  if (!trimmedEnd || TRAILING_URL_RE.test(trimmedEnd)) {
    return trimmedEnd;
  }
  return trimmedEnd.replace(TRAILING_PERIOD_RE, "").trimEnd();
}

function findSentenceBreaks(line: string): number[] {
  const ranges: Array<[number, number]> = [
    ...[...line.matchAll(URL_RE)].map((m): [number, number] => [m.index, m.index + m[0].length - 1]),
    ...[...line.matchAll(COMMENT_RE)].map((m): [number, number] => [m.index - 1, m.index + m[0].length - 1]),
    ...[...line.matchAll(INLINE_CODE_RE)].map((m): [number, number] => [m.index, m.index + m[0].length - 1]),
  ];

  const stack: Array<{ char: string; index: number }> = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    const top = stack[stack.length - 1];
    if (top && ch === PAIRS[top.char]) {
      ranges.push([top.index, i]);
      stack.pop();
    } else if (PAIRS[ch]) {
      stack.push({ char: ch, index: i });
    }
  }

  const positions: number[] = [];
  for (const match of line.matchAll(TERMINATORS_RE)) {
    let end = match.index + match[0].length;
    while (end < line.length && CLOSERS.has(line.charAt(end))) {
      end += 1;
    }
    const isAsciiBetweenLatin =
      ASCII_TERMINATOR_RE.test(match[0]) &&
      LATIN_RE.test(line.charAt(match.index - 1)) &&
      LATIN_RE.test(line.slice(end).trimStart().charAt(0));
    const insideProtected = ranges.some(([open, close]) => open < end && end <= close);
    if (end < line.length && !isAsciiBetweenLatin && !insideProtected) {
      positions.push(end);
    }
  }
  return positions;
}

function sliceAtPositions(text: string, positions: readonly number[]): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const pos of positions) {
    parts.push(text.slice(start, pos));
    start = pos;
  }
  parts.push(text.slice(start));
  return parts;
}

export function segmentChatReply(text: string, options?: SegmentReplyOptions): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  if (NOSPLIT_RE.test(trimmed)) {
    const stripped = trimmed.replace(NOSPLIT_RE, "").trim();
    if (!stripped) {
      return [];
    }
    if (!hasBlockMarkdown(stripped)) {
      const cleaned = trimTrailingPeriod(stripped);
      return [cleaned || stripped];
    }
    return [stripped];
  }

  const maxLength = options?.maxLength ?? DEFAULT_SEGMENT_MAX_LENGTH;
  if (Array.from(trimmed).length > maxLength || hasBlockMarkdown(trimmed)) {
    return [trimmed];
  }

  const lines = trimmed.replace(/\r\n/g, "\n").split("\n");
  const fragments: Fragment[] = [];
  let pendingSeparator = "";

  for (const line of lines) {
    if (!line.trim()) {
      if (fragments.length > 0) {
        pendingSeparator = "\n\n";
      }
      continue;
    }

    const pieces = sliceAtPositions(line, findSentenceBreaks(line));
    let emittedInLine = false;
    for (const piece of pieces) {
      const pieceTrimmed = piece.trim();
      if (!pieceTrimmed) {
        continue;
      }
      fragments.push({
        text: pieceTrimmed,
        separator: emittedInLine ? "" : pendingSeparator,
      });
      emittedInLine = true;
    }
    if (emittedInLine) {
      pendingSeparator = "\n";
    }
  }

  if (fragments.length === 0) {
    return [trimmed];
  }

  const maxSegments = Math.max(1, options?.maxSegments ?? DEFAULT_SEGMENT_MAX_SEGMENTS);
  const minSegmentLength = options?.minSegmentLength ?? DEFAULT_SEGMENT_MIN_LENGTH;

  const kept = fragments.slice(0, maxSegments);
  for (const extra of fragments.slice(maxSegments)) {
    const last = kept[kept.length - 1]!;
    last.text = `${last.text}${extra.separator}${extra.text}`;
  }

  if (kept.length > 1 && weight(kept[kept.length - 1]!.text) < minSegmentLength) {
    const tail = kept.pop()!;
    const prev = kept[kept.length - 1]!;
    prev.text = `${prev.text}${tail.separator}${tail.text}`;
  }

  const result = kept.map((item) => trimTrailingPeriod(item.text)).filter(Boolean);
  return result.length > 0 ? result : [trimmed];
}

export function computeTypingDelayMs(text: string, random: () => number = Math.random): number {
  const chars = weight(text);
  const baseSec = chars === 0 ? 0.7 : Math.min(3.0, Math.max(0.7, chars / 5));
  return Math.round(baseSec * (0.8 + 0.4 * random()) * 1000);
}
