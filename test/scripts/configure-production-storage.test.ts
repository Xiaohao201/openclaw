import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "vitest";
const script = fileURLToPath(
  new URL("../../scripts/configure-production-storage.cjs", import.meta.url),
);

function fixture(
  t: TestContext,
  text = 'MYSQL_DATABASE=superworker\nPASSWORD="keep-this-secret"\n',
  name = ".env",
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "storage-config-"));
  t.onTestFinished(() => {
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return { file, dir, text };
}

function run(file: string, ...args: string[]) {
  const child = spawnSync(
    process.execPath,
    [script, "--target", "website", "--file", file, ...args],
    { encoding: "utf8" },
  );
  return { ...child, output: JSON.parse(child.stdout || child.stderr) };
}

test("preview is read-only and does not disclose unrelated configuration", (t) => {
  const { file, dir, text } = fixture(t);
  const result = run(file);
  assert.equal(result.status, 0);
  assert.equal(result.output.applied, false);
  assert.equal(result.output.settings.LOBSTER_HISTORY_DATABASE, "agentscope_service");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.ok(!result.stdout.includes("keep-this-secret"));
});

test("apply preserves original bytes, backs up, and is idempotent", (t) => {
  const original =
    '\ufeff# 保留注释\r\nPASSWORD="first\nsecond"\r\nMYSQL_DATABASE=superworker\r\nLOBSTER_HISTORY_DATABASE=superworker\r\n';
  const { file } = fixture(t, original);
  const result = run(file, "--apply");
  assert.equal(result.status, 0);
  assert.equal(result.output.applied, true);
  assert.equal(fs.readFileSync(result.output.backup, "utf8"), original);
  const written = fs.readFileSync(file, "utf8");
  assert.ok(written.startsWith(original));
  assert.ok(written.endsWith("SKILL_ADMIN_ACCOUNT_IDS=126,1749\r\n"));
  const again = run(file, "--apply");
  assert.equal(again.output.applied, false);
  assert.equal(again.output.changed, false);
  assert.equal(fs.readFileSync(file, "utf8"), written);
});

test("OpenClaw receives four settings and retains its existing business connection", (t) => {
  const { file, text } = fixture(t);
  const child = spawnSync(
    process.execPath,
    [script, "--target", "openclaw", "--file", file, "--apply"],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 0);
  assert.equal(Object.keys(JSON.parse(child.stdout).settings).length, 4);
  assert.ok(fs.readFileSync(file, "utf8").startsWith(text));
  assert.ok(!fs.readFileSync(file, "utf8").includes("LOBSTER_UNIFIED_SKILLS_QUEUE="));
});

for (const [name, content] of [
  [".env.test", "MYSQL_DATABASE=superworker\n"],
  [".env.demo", "MYSQL_DATABASE=superworker\n"],
  [".env", "SKILLS_MYSQL_DATABASE=agentscope_skills_test_20261201\n"],
  [".env", "LOBSTER_UNIFIED_SKILLS_QUEUE=MessageProxy_test\n"],
  [".env", "AS_ENVIRONMENT=production\n"],
  [".env", "NUXT_RABBITMQ_QUEUE=MessageProxy_test\n"],
]) {
  test(`refuses an incompatible environment ${name}: ${content.trim()}`, (t) => {
    const { file, dir, text } = fixture(t, content, name);
    const result = run(file, "--apply");
    assert.equal(result.status, 1);
    assert.equal(result.output.code, "INCOMPATIBLE_ENVIRONMENT");
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal(fs.readdirSync(dir).length, 1);
  });
}

test("a custom administrator list is preserved instead of replacing permissions", (t) => {
  const { file } = fixture(t, "SKILL_ADMIN_ACCOUNT_IDS=999,123\n");
  const result = run(file, "--apply");
  assert.equal(result.status, 0);
  assert.equal(result.output.settings.SKILL_ADMIN_ACCOUNT_IDS, "999,123");
});

test("an empty administrator list stays empty", (t) => {
  const { file } = fixture(t, "SKILL_ADMIN_ACCOUNT_IDS=\n");
  assert.equal(run(file, "--apply").output.settings.SKILL_ADMIN_ACCOUNT_IDS, "");
});

test("invalid administrator configuration is not silently broadened", (t) => {
  const { file, text } = fixture(t, "SKILL_ADMIN_ACCOUNT_IDS=all\n");
  const result = run(file, "--apply");
  assert.equal(result.status, 1);
  assert.equal(result.output.code, "INVALID_ADMIN_CONFIGURATION");
  assert.equal(fs.readFileSync(file, "utf8"), text);
});

test("invalid UTF-8 is rejected before writing", (t) => {
  const { file, dir } = fixture(t);
  fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x21]));
  const result = run(file, "--apply");
  assert.equal(result.status, 1);
  assert.equal(fs.readdirSync(dir).length, 1);
});

test("missing files are not created and errors contain no raw paths", (t) => {
  const { dir } = fixture(t);
  const result = run(path.join(dir, "missing-password-secret.env"), "--apply");
  assert.equal(result.status, 1);
  assert.ok(!result.stderr.includes("password-secret"));
});

test("unknown flags and duplicate flags do not write", (t) => {
  const { file, text } = fixture(t);
  for (const args of [["--force"], ["--target", "openclaw"], ["--apply", "--apply"]]) {
    assert.equal(run(file, ...args).status, 1);
    assert.equal(fs.readFileSync(file, "utf8"), text);
  }
});

test("existing duplicate storage assignments are overridden by the final block", (t) => {
  const { file } = fixture(t, "SKILLS_MYSQL_DATABASE=old\nSKILLS_MYSQL_DATABASE=old2\n");
  assert.equal(run(file, "--apply").status, 0);
  assert.equal(run(file).output.changed, false);
});

test("a file without a trailing newline remains parseable", (t) => {
  const { file, text } = fixture(t, "PASSWORD=leave-alone");
  assert.equal(run(file, "--apply").status, 0);
  assert.ok(fs.readFileSync(file, "utf8").startsWith(text + "\n"));
  assert.equal(run(file).output.changed, false);
});
