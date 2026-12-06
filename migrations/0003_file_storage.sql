CREATE TABLE IF NOT EXISTS file_storage_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0)
);

INSERT OR IGNORE INTO file_storage_usage (id, used_bytes) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS stored_files (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status TEXT NOT NULL CHECK (status IN ('uploading', 'ready')),
  upload_id TEXT,
  parts_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS stored_files_status_created_at
  ON stored_files (status, created_at DESC);
