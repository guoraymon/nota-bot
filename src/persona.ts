import { resolve } from "node:path";

const DEFAULT_PERSONA_DIR = "personas";

export interface LoadedPersona {
  name: string;
  filePath: string;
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

  return {
    name: nameOrPath,
    filePath,
  };
}
