import { existsSync, readdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

const SUPPORTED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const STICKER_TAG_RE = /\[sticker:([a-zA-Z0-9_-]+)\]/gi;

export interface ExtractedStickerResult {
  text: string;
  stickerPath?: string;
  stickerName?: string;
}

export class StickerLibrary {
  private readonly dir: string;
  private readonly map = new Map<string, string>();

  constructor(dir = "./stickers") {
    this.dir = resolve(dir);
    this.reload();
  }

  reload(): void {
    this.map.clear();
    if (!existsSync(this.dir)) {
      return;
    }
    try {
      for (const entry of readdirSync(this.dir)) {
        const ext = extname(entry).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) continue;
        const name = basename(entry, ext).toLowerCase();
        if (!name) continue;
        this.map.set(name, join(this.dir, entry));
      }
    } catch {
      // ignore unreadable directory
    }
  }

  get names(): string[] {
    return [...this.map.keys()].sort();
  }

  get size(): number {
    return this.map.size;
  }

  getPromptInstruction(): string | undefined {
    const names = this.names;
    if (names.length === 0) return undefined;
    return [
      "## 表情包使用说明",
      `你可以在日常闲聊回复的最后一行按需附带一个表情包标记（最多 1 个，不必每条都发）：${names.map((n) => `\`[sticker:${n}]\``).join("、")}。`,
      "正经查代码或严肃回答时不要发表情包。",
    ].join("\n");
  }

  extract(reply: string): ExtractedStickerResult {
    let stickerName: string | undefined;
    let stickerPath: string | undefined;

    const cleaned = reply
      .replace(STICKER_TAG_RE, (_match, rawName: string) => {
        const key = rawName.trim().toLowerCase();
        if (!stickerPath && this.map.has(key)) {
          stickerName = key;
          stickerPath = this.map.get(key);
        }
        return "";
      })
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    return {
      text: cleaned,
      stickerPath,
      stickerName,
    };
  }
}
