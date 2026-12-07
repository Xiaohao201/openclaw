import { createHash } from "node:crypto";
import { z } from "zod";
import { validateResourcePath, validateSkillResources } from "./skill-resources.js";
import { readUnifiedSnapshot, type UnifiedSkillSnapshot } from "./skills-unified.js";

const file = z
  .object({
    path: z
      .string()
      .min(1)
      .max(240)
      .regex(/\.(?:[mM][dD]|[tT][xX][tT]|[jJ][sS][oO][nN]|[hH][tT][mM][lL])$/)
      .describe(
        "Relative document path ending in .md, .txt, .json, or .html. Python and other source files belong in scriptUpdates, not resources.",
      ),
    mediaType: z.enum(["text/markdown", "text/plain", "application/json", "text/html"]),
    content: z.string().max(1_048_576),
  })
  .strict();
const script = z
  .object({
    script_name: z
      .string()
      .min(1)
      .max(240)
      .describe("Relative script path, for example scripts/check_and_fill.py."),
    script_content: z
      .string()
      .max(1_048_576)
      .describe("Exact source text to archive. Saving never executes it."),
    language: z
      .string()
      .max(100)
      .nullable()
      .describe("Script language, for example python; use null if unknown."),
  })
  .strict();

/** Ownership and public scope are never model-controlled fields. */
export const catalogSkillInputSchema = z
  .object({
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedVersion: z.number().int().positive().max(2_147_483_647).optional(),
    name: z
      .string()
      .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/u)
      .optional(),
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    content: z.string().min(1).max(262_144).optional(),
    category: z.string().max(64).optional(),
    references: z.string().max(262_144).optional(),
    resources: z
      .array(file)
      .max(64)
      .optional()
      .describe(
        "Replace all document attachments. Only .md/.txt/.json/.html; use scriptUpdates for .py and other script source. Omit to preserve documents.",
      ),
    resourceUpdates: z
      .array(file)
      .max(64)
      .optional()
      .describe(
        "Merge document attachments by path, preserving other files. Only .md/.txt/.json/.html; use scriptUpdates for .py and other script source.",
      ),
    scripts: z
      .array(script)
      .max(64)
      .optional()
      .describe(
        "Replace all archived scripts. Prefer scriptUpdates to add or edit a script without removing existing scripts.",
      ),
    scriptUpdates: z
      .array(script)
      .max(64)
      .optional()
      .describe(
        "Merge archived scripts by script_name, preserving other files. Each item uses script_name, script_content, language. For Python use scripts/check_and_fill.py and language python. Saving does not execute the script.",
      ),
    requiredCapabilities: z
      .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u))
      .max(32)
      .optional(),
  })
  .strict();
export type CatalogSkillInput = z.infer<typeof catalogSkillInputSchema>;

/** Only bounded, application-authored diagnostics may cross the tool boundary. */
export class CatalogSkillInputError extends Error {}

function fieldHint(field: string): string {
  if (field === "resources" || field === "resourceUpdates") {
    return `Invalid ${field}: documents require a safe relative .md/.txt/.json/.html path, matching mediaType and text content. For Python (.py) or other scripts, use scriptUpdates with script_name, script_content and language (for example python). Do not rename source files to .txt to bypass this contract. Check duplicate paths, valid JSON and the 1 MiB per-file / 4 MiB total limits.`;
  }
  if (field === "scripts" || field === "scriptUpdates") {
    return `Invalid ${field}: each script requires script_name (safe relative path), script_content (source text) and language (for example python, or null). Check duplicate paths, NUL bytes and the 1 MiB per-file / 4 MiB total limits. Saving scripts does not execute them.`;
  }
  if (field === "expectedVersion") {
    return "expectedVersion must be the positive integer version returned by skill_get. Read the current skill before editing.";
  }
  return Object.hasOwn(catalogSkillInputSchema.shape, field)
    ? `Invalid ${field}: check this field's type, format and size in the skill_save schema.`
    : "Invalid skill input: use only the declared skill_save fields. Ownership and public scope are not writable through this tool.";
}

/** Validate the full request before database/network access, including edits with omitted fields. */
export function parseCatalogSkillInput(value: unknown): CatalogSkillInput {
  const parsed = catalogSkillInputSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    throw new CatalogSkillInputError(fieldHint(typeof field === "string" ? field : ""));
  }
  const input = parsed.data;
  const updating = input.expectedVersion !== undefined;
  if (input.id !== undefined && !updating) {
    throw new CatalogSkillInputError(
      "Editing by id requires expectedVersion from skill_get; do not create another skill to retry an update.",
    );
  }
  if (updating && input.id === undefined && input.name === undefined) {
    throw new CatalogSkillInputError(
      "An update requires id (preferred) or name together with expectedVersion from skill_get.",
    );
  }
  if (!updating && (!input.name || !input.description?.trim() || !input.content?.trim())) {
    throw new CatalogSkillInputError(
      "Creating a skill requires name, non-empty description and content. To edit an existing skill, provide id and expectedVersion.",
    );
  }
  for (const [replace, update] of [
    ["resources", "resourceUpdates"],
    ["scripts", "scriptUpdates"],
  ] as const) {
    if (input[replace] !== undefined && input[update] !== undefined) {
      throw new CatalogSkillInputError(
        `Use either ${replace} or ${update}, not both. Prefer ${update} to preserve existing files.`,
      );
    }
  }
  const resourceField = input.resourceUpdates !== undefined ? "resourceUpdates" : "resources";
  try {
    validateSkillResources(input[resourceField] ?? []);
  } catch {
    throw new CatalogSkillInputError(fieldHint(resourceField));
  }
  const scriptField = input.scriptUpdates !== undefined ? "scriptUpdates" : "scripts";
  const names = new Set<string>();
  let bytes = 0;
  for (const item of input[scriptField] ?? []) {
    try {
      validateResourcePath(item.script_name);
    } catch {
      throw new CatalogSkillInputError(fieldHint(scriptField));
    }
    const name = item.script_name.toLowerCase();
    const size = Buffer.byteLength(item.script_content);
    bytes += size;
    if (
      names.has(name) ||
      item.script_content.includes("\0") ||
      size > 1_048_576 ||
      bytes > 4_194_304
    ) {
      throw new CatalogSkillInputError(fieldHint(scriptField));
    }
    names.add(name);
  }
  if (Buffer.byteLength(JSON.stringify(input)) > 12_582_912) {
    throw new CatalogSkillInputError(
      "Skill input exceeds the 12 MiB request limit. Read the current version and use incremental resourceUpdates/scriptUpdates.",
    );
  }
  return input;
}

function mergeFiles<T>(previous: T[], updates: T[] | undefined, key: (value: T) => string): T[] {
  if (!updates) {
    return previous;
  }
  const seen = new Set<string>();
  const result = new Map(previous.map((value) => [key(value), value]));
  for (const value of updates) {
    const name = key(value);
    if (seen.has(name.toLowerCase())) {
      throw new Error("Duplicate attachment");
    }
    seen.add(name.toLowerCase());
    result.set(name, value);
  }
  return [...result.values()];
}

/** Keep the website snapshot field order, limits and exact text bytes. */
export function buildCatalogSnapshot(
  input: CatalogSkillInput,
  previous?: UnifiedSkillSnapshot,
): UnifiedSkillSnapshot {
  if (previous && input.name !== undefined && input.name !== previous.slug) {
    throw new Error("Immutable slug");
  }
  const name = (input.title ?? previous?.name ?? input.name ?? "").trim();
  const description = input.description ?? previous?.description ?? "";
  const references = input.references ?? previous?.references ?? "";
  const content = input.content ?? previous?.content ?? "";
  const caps = input.requiredCapabilities ?? previous?.requiredCapabilities ?? [];
  if (
    !name ||
    name.length > 200 ||
    name.includes("\r") ||
    name.includes("\n") ||
    name.includes("\0") ||
    description.length > 2000 ||
    description.includes("\0") ||
    references.includes("\0") ||
    Buffer.byteLength(references) > 262144 ||
    !content.trim() ||
    content.includes("\0") ||
    Buffer.byteLength(content) > 262144 ||
    input.category?.includes("\0") ||
    new Set(caps).size !== caps.length
  ) {
    throw new Error("Invalid skill text");
  }
  const resources = validateSkillResources(
    mergeFiles(
      input.resources ?? previous?.resources ?? [],
      input.resourceUpdates,
      (value) => value.path,
    ),
  );
  const scripts = mergeFiles(
    input.scripts ?? previous?.scripts ?? [],
    input.scriptUpdates,
    (value) => value.script_name,
  ).toSorted((a, b) =>
    a.script_name < b.script_name ? -1 : a.script_name > b.script_name ? 1 : 0,
  );
  const snapshot = {
    schema: 1 as const,
    name,
    slug: previous?.slug ?? input.name ?? "",
    description,
    content,
    resources,
    scripts,
    references,
    requiredCapabilities: caps.toSorted(),
  };
  const raw = JSON.stringify(snapshot);
  return readUnifiedSnapshot(raw, createHash("sha256").update(raw).digest("hex"));
}
