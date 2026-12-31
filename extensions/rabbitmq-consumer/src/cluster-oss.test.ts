import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPrivateStore } from "./cluster-oss.runtime.js";
const { send, destroy } = vi.hoisted(() => ({ send: vi.fn(), destroy: vi.fn() }));
vi.mock("@aws-sdk/client-s3", () => {
  class Request {
    constructor(readonly input: unknown) {}
  }
  return {
    HeadObjectCommand: Request,
    GetObjectCommand: Request,
    PutObjectCommand: Request,
    S3Client: class {
      send = send;
      destroy = destroy;
    },
  };
});
const options = {
  endpoint: "https://oss-cn-test.aliyuncs.com",
  bucket: "example-private",
  region: "cn-test",
};
const key = "a".repeat(64) + "/" + "b".repeat(64);
beforeEach(() => {
  vi.stubEnv("OPENCLAW_CLUSTER_ACCESS_KEY_ID", "test-access");
  vi.stubEnv("OPENCLAW_CLUSTER_ACCESS_KEY_SECRET", "test-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it("never falls back to public artifact credentials", () => {
  vi.stubEnv("OPENCLAW_CLUSTER_ACCESS_KEY_ID", "");
  expect(() => createPrivateStore(options)).toThrow(/credentials/);
});
it("probes archive chunks without listing the bucket or trusting a length mismatch", async () => {
  vi.stubEnv("OPENCLAW_ARCHIVE_ACCESS_KEY_ID", "test-archive");
  vi.stubEnv("OPENCLAW_ARCHIVE_ACCESS_KEY_SECRET", "test-archive-secret");
  const archive = createPrivateStore(
    { ...options, kind: "minio", prefix: "oc-archive" },
    "archive",
  );
  send.mockResolvedValueOnce({ ContentLength: 3 });
  await expect(archive.hasChunk!(key, 3)).resolves.toBe(true);
  expect(send.mock.calls[0][0].input).toEqual({
    Bucket: options.bucket,
    Key: "oc-archive/v1/" + key,
  });
  send.mockResolvedValueOnce({ ContentLength: 4 });
  await expect(archive.hasChunk!(key, 3)).rejects.toThrow("Conflicting MinIO object");
  for (const httpStatusCode of [403, 404]) {
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode } });
    await expect(archive.hasChunk!(key, 3)).resolves.toBe(false);
  }
  send.mockRejectedValueOnce(new Error("offline"));
  await expect(archive.hasChunk!(key, 3)).rejects.toThrow("offline");
  archive.close?.();
});
it("keeps runtime and archival keys under separate top-level folders of one bucket", async () => {
  vi.stubEnv("OPENCLAW_ARCHIVE_ACCESS_KEY_ID", "test-archive");
  vi.stubEnv("OPENCLAW_ARCHIVE_ACCESS_KEY_SECRET", "test-archive-secret");
  const runtime = createPrivateStore({ ...options, kind: "minio", prefix: "oc-prod" });
  const archive = createPrivateStore(
    { ...options, kind: "minio", prefix: "oc-archive" },
    "archive",
  );
  await runtime.put(key, Buffer.from("runtime"));
  await archive.put(key, Buffer.from("archive"));
  expect(send.mock.calls.map(([command]) => command.input.Key)).toEqual([
    "oc-prod/v1/" + key,
    "oc-archive/v1/" + key,
  ]);
  expect(send.mock.calls.every(([command]) => command.input.Bucket === options.bucket)).toBe(true);
  runtime.close?.();
  archive.close?.();
});
it("uses scoped keys and bounded responses without public-read permission", async () => {
  const store = createPrivateStore(options);
  await expect(store.get("../other", 3)).rejects.toThrow();
  await store.put(key, Buffer.from("one"));
  expect(send.mock.calls[0][0].input).toEqual({
    Bucket: options.bucket,
    Key: "openclaw/v1/" + key,
    ContentType: "application/octet-stream",
    Body: Buffer.from("one"),
  });
  const body = { destroy: vi.fn(), transformToByteArray: vi.fn(async () => Buffer.from("one")) };
  send.mockResolvedValue({ ContentLength: 3, Body: body });
  await expect(store.get(key, 4)).rejects.toThrow(/length/);
  expect(body.destroy).toHaveBeenCalledOnce();
  expect(body.transformToByteArray).not.toHaveBeenCalled();
  expect(await store.get(key, 3)).toEqual(Buffer.from("one"));
  store.close?.();
  expect(destroy).toHaveBeenCalledOnce();
});
