CREATE TABLE IF NOT EXISTS openclaw_workers (
  group_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  worker_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  shard_count SMALLINT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  PRIMARY KEY (group_key, worker_id),
  KEY worker_expiry (group_key, expires_at)
) ENGINE=InnoDB;
