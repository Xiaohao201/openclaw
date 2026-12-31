import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { BlobStore } from "./cluster-workspace.js";

// Separate credentials and a private bucket. Never inherit file_share's public endpoint.
export function createPrivateStore(
  options: {
    kind?: "minio" | "oss";
    bucket: string;
    prefix?: string;
    region: string;
    endpoint: string;
  },
  purpose: "cluster" | "archive" = "cluster",
): BlobStore {
  const prefix = purpose === "archive" ? "OPENCLAW_ARCHIVE_" : "OPENCLAW_CLUSTER_";
  const accessKeyId = process.env[prefix + "ACCESS_KEY_ID"];
  const secretAccessKey = process.env[prefix + "ACCESS_KEY_SECRET"];
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Missing private cluster storage credentials");
  }
  const client = new S3Client({
    endpoint: options.endpoint,
    region: options.region,
    forcePathStyle: options.kind === "minio",
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId,
      secretAccessKey,
      sessionToken: process.env[prefix + "SESSION_TOKEN"],
    },
    maxAttempts: 3,
  });
  // Preserve existing object locations for installations without a custom prefix.
  const objectRoot =
    options.kind === "minio" && options.prefix !== undefined
      ? options.prefix
      : purpose === "archive"
        ? "openclaw/archive"
        : "openclaw";
  function params(key: string) {
    if (!/^[a-f0-9]{64}\/[a-f0-9]{64}$/u.test(key)) {
      throw new Error("Invalid cluster object key");
    }
    return {
      Bucket: options.bucket,
      Key: objectRoot + "/v1/" + key,
    };
  }
  const store: BlobStore = {
    isolateWorkspace: options.kind === "minio",
    heads: new Map(),
    ...(options.kind === "minio" && purpose === "archive"
      ? {
          async hasChunk(key: string, size: number) {
            try {
              const found = await client.send(new HeadObjectCommand(params(key)), {
                abortSignal: AbortSignal.timeout(30000),
              });
              if (found.ContentLength !== size) {
                throw new Error("Conflicting MinIO object");
              }
              return true;
            } catch (error) {
              const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata
                ?.httpStatusCode;
              // Without ListBucket a missing key can return 403. Keep the conditional
              // PUT and the mandatory final read-back even when a probe is denied.
              if (status === 403 || status === 404) {
                return false;
              }
              throw error;
            }
          },
        }
      : {}),
    async put(key, data) {
      try {
        await client.send(
          new PutObjectCommand({
            ...params(key),
            ...(options.kind === "minio" ? { IfNoneMatch: "*" } : {}),
            Body: data,
            ContentType: "application/octet-stream",
          }),
          { abortSignal: AbortSignal.timeout(120000) },
        );
      } catch (error) {
        // An interrupted migration or a repeated upload can encounter an existing object.
        if (
          options.kind !== "minio" ||
          (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode !== 412
        ) {
          throw error;
        }
        if (!(await store.get(key, data.length)).equals(data)) {
          throw new Error("Conflicting MinIO object", { cause: error });
        }
      }
    },
    async get(key, size) {
      const response = await client.send(new GetObjectCommand(params(key)), {
        abortSignal: AbortSignal.timeout(120000),
      });
      if (!response.Body || response.ContentLength !== size) {
        if (response.Body && "destroy" in response.Body) {
          response.Body.destroy();
        }
        throw new Error("Unexpected object length");
      }
      return Buffer.from(await response.Body.transformToByteArray());
    },
    close: () => client.destroy(),
  };
  return store;
}
