import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChangelogTool, readChangelog } from "./changelog";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nota-changelog-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("readChangelog", () => {
  test("returns fallback message when file is missing or empty", () => {
    const dir = makeTempDir();
    expect(readChangelog(join(dir, "missing.md"))).toBe("当前还没有可查阅的更新日志。");

    const emptyPath = join(dir, "empty.md");
    writeFileSync(emptyPath, "   \r\n\t\n", "utf8");
    expect(readChangelog(emptyPath)).toBe("当前还没有可查阅的更新日志。");
  });

  test("reads full content and normalizes CRLF line endings", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "CHANGELOG.md");
    writeFileSync(filePath, "# 更新日志\r\n\r\n## 2026-12-29\r\n- 新功能 A\r\n", "utf8");

    expect(readChangelog(filePath)).toBe("# 更新日志\n\n## 2026-12-29\n- 新功能 A");
  });

  test("slices latest N sections while preserving preamble and adds footer", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "CHANGELOG.md");
    writeFileSync(
      filePath,
      [
        "# 功能更新日志",
        "",
        "说明文字。",
        "",
        "## 2026-12-29",
        "- 功能 3",
        "",
        "## 2026-12-28",
        "- 功能 2",
        "",
        "## 2026-12-25",
        "- 功能 1",
      ].join("\n"),
      "utf8"
    );

    const sliced = readChangelog(filePath, 2);
    expect(sliced).toContain("# 功能更新日志\n\n说明文字。");
    expect(sliced).toContain("## 2026-12-29\n- 功能 3");
    expect(sliced).toContain("## 2026-12-28\n- 功能 2");
    expect(sliced).not.toContain("## 2026-12-25");
    expect(sliced).toContain("（以上为最近 2 期更新，共 3 期；如需查看更早更新可不传 limit 或调大 limit）");

    const all = readChangelog(filePath, 3);
    expect(all).toContain("## 2026-12-25\n- 功能 1");
    expect(all).not.toContain("以上为最近");
  });

  test("reads the repository CHANGELOG.md by default", () => {
    const content = readChangelog();
    expect(content).toContain("2026-12-29");
  });
});

describe("createChangelogTool", () => {
  test("exposes read-only chat-scoped get_changelog tool and reloads live edits", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "CHANGELOG.md");
    writeFileSync(filePath, "# 更新日志\n\n## 2026-12-29\n- 初始功能\n", "utf8");

    const tool = createChangelogTool({ filePath });
    expect(tool.name).toBe("get_changelog");
    expect(tool.scopes).toEqual(["chat"]);
    expect(tool.annotations?.readOnlyHint).toBe(true);

    expect(await tool.handler({})).toContain("初始功能");

    writeFileSync(filePath, "# 更新日志\n\n## 2026-12-30\n- 新增功能\n", "utf8");
    const updated = await tool.handler({});
    expect(updated).toContain("2026-12-30");
    expect(updated).toContain("新增功能");
    expect(updated).not.toContain("初始功能");
  });
});
