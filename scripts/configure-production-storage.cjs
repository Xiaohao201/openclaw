#!/usr/bin/env node
// Explicit, offline configuration editing. Does not migrate data or restart services.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function fail(code) {
  const error = new Error(code);
  error.safeCode = code;
  throw error;
}

function argumentsFor(args) {
  const result = { apply: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (seen.has(key)) {
      fail("INVALID_ARGUMENTS");
    }
    seen.add(key);
    if (key === "--apply") {
      result.apply = true;
    } else if (key === "--target" || key === "--file") {
      const value = args[++i];
      if (!value || value.startsWith("--")) {
        fail("INVALID_ARGUMENTS");
      }
      result[key === "--target" ? "target" : "file"] = value;
    } else {
      fail("INVALID_ARGUMENTS");
    }
  }
  if (!["website", "openclaw"].includes(result.target) || !result.file) {
    fail("INVALID_ARGUMENTS");
  }
  return result;
}

function configure({ target, file, apply = false }) {
  if (!["website", "openclaw"].includes(target)) {
    fail("INVALID_ARGUMENTS");
  }
  const { parse } = require("dotenv");
  const location = fs.realpathSync(file);
  const stat = fs.statSync(location);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
    fail("INVALID_ENV_FILE");
  }
  const original = fs.readFileSync(location);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original);
  const env = parse(text);
  const nonProduction = /(?:^|[_.-])(test|demo|debug|dev)(?:[_.-]|$)/i;
  const isNonProductionPath = (value) =>
    path
      .resolve(value)
      .split(/[\\/]/)
      .some((part) => nonProduction.test(part));
  if (
    isNonProductionPath(file) ||
    isNonProductionPath(location) ||
    Object.keys(env).some((key) => key.startsWith("AS_")) ||
    Object.entries(env).some(
      ([key, value]) => /(?:DATABASE|QUEUE)$/.test(key) && nonProduction.test(value),
    )
  ) {
    fail("INCOMPATIBLE_ENVIRONMENT");
  }

  // Retain an explicitly configured administrator list, including an empty one.
  const admins = env.SKILL_ADMIN_ACCOUNT_IDS ?? "126,1749";
  if (admins && !/^\d+(?:\s*,\s*\d+)*$/.test(admins)) {
    fail("INVALID_ADMIN_CONFIGURATION");
  }
  const settings = {
    LOBSTER_HISTORY_DATABASE: "agentscope_service",
    SKILLS_MYSQL_DATABASE: "agentscope_skills",
    SKILLS_UNIFIED_ENABLED: "true",
    ...(target === "website"
      ? {
          LOBSTER_UNIFIED_SKILLS_BACKEND: "openclaw",
          LOBSTER_UNIFIED_SKILLS_QUEUE: "MessageProxy",
        }
      : {}),
    SKILL_ADMIN_ACCOUNT_IDS: admins,
  };
  const changed = Object.entries(settings).some(([key, value]) => env[key] !== value);
  const result = { target, changed, applied: false, settings };
  if (!changed) {
    return result;
  }

  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const suffix =
    (text.endsWith("\n") || text.length === 0 ? "" : newline) +
    "# Production storage override; the last dotenv assignment takes precedence." +
    newline +
    Object.entries(settings)
      .map(([key, value]) => `${key}=${value}`)
      .join(newline) +
    newline;
  // Append instead of parsing/reformatting existing secrets, comments or multiline values.
  const prepared = Buffer.concat([original, Buffer.from(suffix, "utf8")]);
  const verified = parse(prepared);
  if (Object.entries({ ...env, ...settings }).some(([key, value]) => verified[key] !== value)) {
    fail("ENV_VERIFICATION_FAILED");
  }
  if (!apply) {
    return result;
  }

  const nonce = randomUUID();
  const backup = location + ".before-production-storage-" + nonce + ".bak";
  const temporary = location + ".production-storage-" + nonce + ".tmp";
  // Resolve symlinks first so a release's .env link remains intact.
  fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
  try {
    fs.writeFileSync(temporary, prepared, { flag: "wx", mode: 0o600 });
    if (!fs.readFileSync(location).equals(original)) {
      fail("ENV_CHANGED_DURING_PREPARATION");
    }
    if (process.platform !== "win32") {
      fs.chownSync(temporary, stat.uid, stat.gid);
    }
    fs.chmodSync(temporary, stat.mode & 0o777);
    fs.renameSync(temporary, location);
    return { ...result, applied: true, backup };
  } finally {
    if (fs.existsSync(temporary)) {
      fs.unlinkSync(temporary);
    }
  }
}

if (require.main === module) {
  try {
    const result = configure(argumentsFor(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(result) + "\n");
  } catch (error) {
    process.stderr.write(
      JSON.stringify({ failed: true, code: error.safeCode || "CONFIGURATION_FAILED" }) + "\n",
    );
    process.exitCode = 1;
  }
}

module.exports = { argumentsFor, configure };
