import { existsSync, readdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

const SUPPORTED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const STICKER_TAG_RE = /\[sticker:([a-zA-Z0-9_-]+)\]/gi;

const COMMON_STICKER_HINTS: Record<string, string> = {
  happy: "开心、祝贺、聊得投机或任务顺利完成",
  shy: "害羞、被夸奖或温柔轻笑",
  thinking: "思考、疑惑或开始查资料/排查前",
  ok: "收到、没问题、马上办或点赞认可",
  sweat: "擦汗、无语、接吐槽，或出错/尴尬时缓和气氛",
  comfort: "安慰、辛苦了、暖心安抚或温柔陪伴",
  sorry: "道歉、帮不上忙或出错致歉",
  cheer: "加油、打气或期待鼓励",
};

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
    const lines = names.map((name) => {
      const hint = COMMON_STICKER_HINTS[name];
      return hint ? `- \`[sticker:${name}]\`：${hint}` : `- \`[sticker:${name}]\``;
    });
    return [
      "## 表情包使用说明",
      "在日常闲聊、情绪拐点或简短确认时，可按需在回复最后一行附带最多 1 个表情包标记（克制使用，大约 20%~35% 的回复附带即可，不必每条都发）：",
      ...lines,
      "严肃/长篇技术或代码说明时不要发表情包。",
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
