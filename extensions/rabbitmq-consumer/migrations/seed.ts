import fs from "node:fs/promises";
import mysql from "mysql2/promise";
import { z } from "zod";
import { seedConversation } from "../src/cluster-seed.js";
import { clusterSettings, openClusterStore } from "../src/cluster.js";

// This is intentionally offline. It never starts a Gateway or connects to RabbitMQ.
const filename = process.argv[2];
if (!filename) {
  throw new Error("Expected a migration JSON path");
}
const plan = z
  .strictObject({ cluster: z.unknown(), conversation: z.unknown() })
  .parse(JSON.parse(await fs.readFile(filename, "utf8")));
const settings = clusterSettings(plan.cluster);
if (!settings) {
  throw new Error("Provide the target cluster configuration");
}
const required = z.string().min(1);
const config = {
  host: required.parse(process.env.MYSQL_HOST),
  port: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .parse(process.env.MYSQL_PORT ?? 3306),
  database: required.parse(process.env.MYSQL_DATABASE),
  user: required.parse(process.env.MYSQL_USER),
  password: required.parse(process.env.MYSQL_PASSWORD),
};
const store = await openClusterStore(settings);
const pool = mysql.createPool({ ...config, connectionLimit: 1 });
try {
  await seedConversation(
    { pool, table: "history_messages" },
    store,
    settings.namespace,
    plan.conversation,
  );
  console.log("Conversation imported.");
} finally {
  store.close?.();
  await pool.end();
}
