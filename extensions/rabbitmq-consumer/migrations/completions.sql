CREATE TABLE IF NOT EXISTS openclaw_completions (
  namespace VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  history_id BIGINT UNSIGNED NOT NULL,
  topic TEXT CHARACTER SET utf8mb4 NOT NULL,
  next_attempt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (namespace, history_id),
  KEY pending (namespace, next_attempt)
) ENGINE=InnoDB;
