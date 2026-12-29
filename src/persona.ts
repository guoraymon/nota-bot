import { resolve } from "node:path";

const DEFAULT_PERSONA_DIR = "personas";

export interface LoadedPersona {
  name: string;
  filePath: string;
  aliases: string[];
}

function cleanAliasCandidate(raw: string): string {
  const withoutStars = raw.replace(/\*\*/g, "").trim();
  const firstClause = withoutStars.split(/[,，。；;（(]/)[0] ?? "";
  return firstClause.replace(/^["'「『]+|["'」』]+$/g, "").trim();
}

/**
 * Extract persona trigger aliases from markdown metadata (heading, 姓名 bullet, 自称「...」).
 */
export function extractPersonaAliases(markdown: string): string[] {
  const candidates: string[] = [];

  const headingMatch = markdown.match(/^#\s*角色人设\s*[：:]\s*(.+)$/m);
  if (headingMatch?.[1]) {
    candidates.push(headingMatch[1]);
  }

  const nameMatch = markdown.match(/^-\s*(?:\*\*)?姓名(?:\*\*)?\s*[：:]\s*(.+)$/m);
  if (nameMatch?.[1]) {
    candidates.push(nameMatch[1]);
  }

  for (const match of markdown.matchAll(/自称\s*[「『"']([^」』"'\r\n]+)[」』"']/g)) {
    if (match[1]) {
      candidates.push(match[1]);
    }
  }

  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const cleaned = cleanAliasCandidate(raw);
    if (cleaned.length < 2 || cleaned.length > 16 || cleaned.includes("示例")) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  return result;
}

/**
 * Resolve a persona by name (e.g. "feng-xiaolian" -> "personas/feng-xiaolian.md")
 * or by explicit file path, and verify that the file exists.
 */
export async function resolvePersona(nameOrPath: string): Promise<LoadedPersona> {
  const looksLikePath = nameOrPath.includes("/") || nameOrPath.includes("\\") || nameOrPath.endsWith(".md");
  const filePath = looksLikePath
    ? resolve(nameOrPath)
    : resolve(DEFAULT_PERSONA_DIR, `${nameOrPath}.md`);

  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    throw new Error(`Persona file not found: ${filePath}`);
  }

  const content = await file.text();
  return {
    name: nameOrPath,
    filePath,
    aliases: extractPersonaAliases(content),
  };
}
