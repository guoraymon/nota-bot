import { describe, expect, test } from "bun:test";
import { extractPersonaAliases } from "./persona";

describe("extractPersonaAliases", () => {
  test("extracts heading, bullet name, and self-reference aliases while ignoring examples", () => {
    const md = [
      "# 角色人设：测试助手",
      "",
      "- **姓名**：测试助手（内部版）",
      "- **称呼**：自称「小测」，偶尔自称「阿测」",
    ].join("\n");

    expect(extractPersonaAliases(md)).toEqual(["测试助手", "小测", "阿测"]);

    const exampleMd = [
      "# 角色人设示例",
      "- 姓名：你的机器人名称",
    ].join("\n");
    expect(extractPersonaAliases(exampleMd)).toEqual(["你的机器人名称"]);

    const placeholderMd = [
      "# 角色人设：示例角色",
      "- 姓名：示例角色",
    ].join("\n");
    expect(extractPersonaAliases(placeholderMd)).toEqual([]);
  });
});
