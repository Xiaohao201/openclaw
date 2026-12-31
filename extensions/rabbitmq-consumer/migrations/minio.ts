import { runMigration } from "./minio-cli.js";

try {
  await runMigration(process.argv.slice(2));
} catch (error) {
  // Parsing errors can contain conversation excerpts. Never print them or raw SDK responses.
  const code = (error as NodeJS.ErrnoException)?.code;
  const detail =
    error instanceof Error && error.name === "Error" && !code
      ? error.message
      : (code ?? (error instanceof Error ? error.name : "unknown error"));
  console.error("MinIO migration failed:", detail);
  process.exitCode = 1;
}
