-- Apply to the schedule_tasks database through the database owner, before rollout.
-- The service never runs DDL. The workbench needs SELECT on the public columns.
CREATE TABLE IF NOT EXISTS schedule_run_progress (
  uid VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  task_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  run_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  scheduled_ms BIGINT UNSIGNED NOT NULL,
  fired_ms BIGINT UNSIGNED NOT NULL,
  updated_ms BIGINT UNSIGNED NOT NULL,
  steps JSON NOT NULL,
  revision BIGINT UNSIGNED NOT NULL,
  -- Internal fencing fields. closed is NOT a public delivered status.
  writer_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  closed TINYINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (uid, task_id, run_id),
  KEY schedule_run_recent (uid, task_id, fired_ms)
) ENGINE=InnoDB;
