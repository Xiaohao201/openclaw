# Configure production storage

This offline command prepares the existing OpenClaw consumer to use `agentscope_service.history_messages` and the `agentscope_skills` catalog. It does not migrate data, contact a database, stop services, restart the gateway, or change the chat engine.

Run from the repository after installing its dependencies. Select the environment file loaded by the production service account, not an unrelated development checkout:

```sh
node scripts/configure-production-storage.cjs --target openclaw --file /path/to/production/.env
```

The default is a read-only preview. After all production writers are stopped and the final database catch-up has succeeded, add `--apply`:

```sh
node scripts/configure-production-storage.cjs --target openclaw --file /path/to/production/.env --apply
```

For the default Windows gateway state directory, the file argument can be `"$env:USERPROFILE/.openclaw/.env"` in PowerShell. For a custom `OPENCLAW_STATE_DIR`, use that service's actual state directory. A workspace `.env` is loaded before the state-directory fallback; existing process environment variables also take precedence. Align these four settings in every effective configuration source before starting the service with a fresh environment. This command edits only the explicitly selected file.

The OpenClaw target sets:

```dotenv
LOBSTER_HISTORY_DATABASE=agentscope_service
SKILLS_MYSQL_DATABASE=agentscope_skills
SKILLS_UNIFIED_ENABLED=true
```

It retains an existing `SKILL_ADMIN_ACCOUNT_IDS`, including an empty value. If absent, it uses the existing deployment default. It leaves `MYSQL_DATABASE`, `historyDb`, `writerDb`, credentials, billing settings, and the RabbitMQ queue untouched. The website target (`--target website`) additionally sets `LOBSTER_UNIFIED_SKILLS_BACKEND=openclaw` and `LOBSTER_UNIFIED_SKILLS_QUEUE=MessageProxy`.

The command preserves the original file bytes and appends a dotenv override block. The last assignment wins; do not append contradictory settings afterward. It verifies the resulting values before writing, creates an adjacent `.before-production-storage-<id>.bak` backup, and atomically replaces the resolved file. Release symlinks remain intact. Backup files contain private configuration and must stay outside version control. Re-running the command on the desired configuration performs no write and creates no additional backup. Output shows only the storage settings and backup path, never unrelated configuration values.

The command refuses detected test, demo, debug, or development paths and database/queue settings, and rejects AgentScope service profiles. It does not infer that production writers have stopped from a quiet database, an empty local process list, or elapsed time.

Coordinate activation with both production websites: stop all relevant writers, wait for existing work to finish and queues to drain, stop the consumers, complete the final history catch-up, apply all three configurations, then start the updated services. Keep the production queue on OpenClaw. Do not start an AgentScope consumer on the same queue. Once the new database receives production writes, switching back to the old connection alone is not a valid rollback.

The final history catch-up remains an operator action in the AgentScope migration workspace:

```sh
node scripts/refresh-production-history.mjs
node scripts/refresh-production-history.mjs --apply --writers-stopped
```

Use the second command only after all relevant writers have actually stopped. Skill changes or independently edited destination data must be reviewed if the existing migration checks reject the operation.

Validation from this repository:

```sh
pnpm test test/scripts/configure-production-storage.test.ts
```

## Personal skill saves

Once unified skill reads are configured, chat saves reuse that same MySQL
connection. All authenticated users can save their own personal skills. Chat
cannot edit another user's personal skill or any public skill, including when
the caller is an administrator.

No additional `SKILL_CATALOG_WRITES_ENABLED`, `SKILL_CATALOG_URL`, service secret,
user allowlist or HTTP receipt table is required. Keep the existing startup
command, including `pnpm openclaw gateway run` on Windows. The runtime saves the
skill, immutable version, attachments and audit atomically; it does not perform
schema migrations or fall back to legacy SQL. Read the current skill version
before editing and supply `expectedVersion` to avoid overwriting a newer edit.
