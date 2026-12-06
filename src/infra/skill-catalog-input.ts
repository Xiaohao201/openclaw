import { createHash } from "node:crypto";
import { z } from "zod";
import { validateSkillResources } from "./skill-resources.js";
import { readUnifiedSnapshot, type UnifiedSkillSnapshot } from "./skills-unified.js";

const file = z
  .object({
    path: z.string().min(1).max(240),
    mediaType: z.enum(["text/markdown", "text/plain", "application/json", "text/html"]),
    content: z.string().max(1_048_576),
  })
  .strict();
const script = z
  .object({
    script_name: z.string().min(1).max(240),
    script_content: z.string().max(1_048_576),
    language: z.string().max(100).nullable(),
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
    resources: z.array(file).max(64).optional(),
    resourceUpdates: z.array(file).max(64).optional(),
    scripts: z.array(script).max(64).optional(),
    scriptUpdates: z.array(script).max(64).optional(),
    requiredCapabilities: z
      .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u))
      .max(32)
      .optional(),
  })
  .strict();
export type CatalogSkillInput = z.infer<typeof catalogSkillInputSchema>;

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
