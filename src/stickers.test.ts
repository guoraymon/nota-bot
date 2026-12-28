import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StickerLibrary } from "./stickers";

describe("StickerLibrary", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nota-bot-stickers-test-"));
    writeFileSync(join(dir, "happy.png"), "fake-png");
    writeFileSync(join(dir, "shy.webp"), "fake-webp");
    writeFileSync(join(dir, "notes.txt"), "ignored");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("discovers image files and builds prompt instruction", () => {
    const lib = new StickerLibrary(dir);
    expect(lib.names).toEqual(["happy", "shy"]);
    expect(lib.getPromptInstruction()).toContain("[sticker:happy]");
    expect(lib.getPromptInstruction()).toContain("[sticker:shy]");
  });

  test("extracts first valid sticker tag and strips tags from text", () => {
    const lib = new StickerLibrary(dir);
    const res = lib.extract("收到啦，马上去看～\n\n[sticker:happy] [sticker:unknown]");
    expect(res.text).toBe("收到啦，马上去看～");
    expect(res.stickerName).toBe("happy");
    expect(res.stickerPath).toBe(join(dir, "happy.png"));
  });
});
