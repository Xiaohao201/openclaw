import { createHash } from "node:crypto";
import { z } from "zod";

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

/** The service owns snapshot/path validation; no identity or public-scope fields are accepted. */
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

const receiptSchema = z.object({
  ok: z.literal(true),
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  version: z.number().int().positive().max(2_147_483_647),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  scope: z.literal("personal"),
  published: z.literal(true),
  enabled: z.boolean(),
  replayed: z.boolean(),
  action: z.enum(["created", "updated"]),
  resourceCount: z.number().int().min(0).max(64),
  scriptCount: z.number().int().min(0).max(64),
});
const errors = {
  SKILL_WRITE_REQUIRES_CATALOG:
    "Unified skill writes are not configured. Enable the catalog client; do not retry the legacy SQL writer.",
  SKILL_INVALID:
    "Invalid skill input. Read the current skill and provide the required fields and version.",
  SKILL_EDIT_CONFLICT:
    "The skill already exists or its version changed. Read it again before updating.",
  SKILL_REQUEST_CONFLICT: "This request identifier was already used for another change.",
  SKILL_NOT_AVAILABLE: "The skill is unavailable or you cannot manage it.",
  SKILL_IDENTITY_UNAVAILABLE:
    "Sign into the website skill library to establish the account mapping.",
  SKILL_SELECTION_AMBIGUOUS: "More than one skill matches this name. Use its exact ID.",
  SKILL_VERSION_INVALID: "The catalog version or receipt failed validation.",
  SKILL_WRITE_DISABLED: "Chat skill writes are not enabled for this account.",
  SKILL_SERVICE_UNAUTHORIZED: "The catalog service credential requires operator attention.",
  SKILL_CATALOG_DISABLED: "The unified catalog is not enabled on the website.",
  SKILL_STORAGE_NOT_READY: "The catalog receipt migration has not been applied.",
  SKILL_SAVE_REJECTED: "The catalog rejected this request. Check its deployment configuration.",
  SKILL_SAVE_UNCONFIRMED:
    "The save outcome is unknown and may already have committed. Retry the identical request or check the catalog before creating another copy.",
} as const;
type ErrorCode = keyof typeof errors;
export type CatalogSaveResult =
  | z.infer<typeof receiptSchema>
  | {
      ok: false;
      code: ErrorCode;
      retryable: boolean;
      message: string;
    };
const failure = (code: ErrorCode): CatalogSaveResult => ({
  ok: false,
  code,
  retryable: code === "SKILL_SAVE_UNCONFIRMED",
  message: errors[code],
});

function settings(env: NodeJS.ProcessEnv): { url: string; secret: string } | null {
  if (env.SKILLS_UNIFIED_ENABLED !== "true" || env.SKILL_CATALOG_WRITES_ENABLED !== "true") {
    return null;
  }
  try {
    const url = new URL(env.SKILL_CATALOG_URL ?? "");
    const secret = env.SKILL_CATALOG_SERVICE_SECRET ?? "";
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/api/internal/skill-catalog-save" ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      ) ||
      Buffer.byteLength(secret) < 32 ||
      /[\r\n]/u.test(secret)
    ) {
      return null;
    }
    return { url: url.href, secret };
  } catch {
    return null;
  }
}

function canonical(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) {
      return item.map(normalize);
    }
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item)
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, nested]) => [key, normalize(nested)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

async function readReceipt(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Empty catalog response");
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      bytes += chunk.value.byteLength;
      if (bytes > 16_384) {
        throw new Error("Oversized catalog response");
      }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function saveCatalogSkill(
  request: { userId: string; invocationId: string; input: unknown; signal?: AbortSignal },
  deps: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {},
): Promise<CatalogSaveResult> {
  const config = settings(deps.env ?? process.env);
  if (!config) {
    return failure("SKILL_WRITE_REQUIRES_CATALOG");
  }
  const parsed = catalogSkillInputSchema.safeParse(request.input);
  if (
    !parsed.success ||
    !/^[1-9]\d{0,15}$/u.test(request.userId) ||
    !Number.isSafeInteger(Number(request.userId)) ||
    !request.invocationId
  ) {
    return failure("SKILL_INVALID");
  }
  const input = parsed.data;
  const updating = input.expectedVersion !== undefined;
  if (
    (input.id !== undefined && !updating) ||
    (updating && input.id === undefined && input.name === undefined) ||
    (!updating && (!input.name || !input.description?.trim() || !input.content?.trim())) ||
    (input.resources !== undefined && input.resourceUpdates !== undefined) ||
    (input.scripts !== undefined && input.scriptUpdates !== undefined)
  ) {
    return failure("SKILL_INVALID");
  }
  const requestId = createHash("sha256")
    .update(canonical(["openclaw-skill-save-v1", request.userId, request.invocationId, input]))
    .digest("hex");
  const body = JSON.stringify({ userId: request.userId, requestId, input });
  if (Buffer.byteLength(body) > 12_582_912) {
    return failure("SKILL_INVALID");
  }
  const fetcher = deps.fetch ?? fetch;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (request.signal?.aborted) {
      break;
    }
    try {
      const timeout = AbortSignal.timeout(20_000);
      const response = await fetcher(config.url, {
        method: "POST",
        redirect: "error",
        body,
        headers: { "content-type": "application/json", "x-skill-catalog-service": config.secret },
        signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
      });
      const raw = await readReceipt(response);
      if (response.status !== 200) {
        const error = z.object({ data: z.object({ code: z.string() }) }).safeParse(raw);
        if (
          error.success &&
          Object.hasOwn(errors, error.data.data.code) &&
          error.data.data.code !== "SKILL_SAVE_UNCONFIRMED"
        ) {
          return failure(error.data.data.code as ErrorCode);
        }
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          return failure("SKILL_SAVE_REJECTED");
        }
        continue;
      }
      const receipt = receiptSchema.safeParse(raw);
      if (
        receipt.success &&
        (input.id === undefined || receipt.data.id === input.id) &&
        (input.expectedVersion === undefined || receipt.data.version > input.expectedVersion)
      ) {
        return receipt.data;
      }
    } catch {
      // A response can be lost after commit; retry only the identical envelope.
    }
  }
  return failure("SKILL_SAVE_UNCONFIRMED");
}
