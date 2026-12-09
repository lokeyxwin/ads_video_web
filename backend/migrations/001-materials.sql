CREATE TABLE materials (
  id TEXT PRIMARY KEY NOT NULL,
  code TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('raw', 'cut', 'cover')),
  folder TEXT NOT NULL,
  title TEXT NOT NULL,
  original_name TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  mime_type TEXT NOT NULL,
  storage_path TEXT NOT NULL UNIQUE,
  uploaded_by TEXT NOT NULL,
  uploaded_at TEXT NOT NULL
) STRICT;

CREATE INDEX materials_project_kind_date ON materials (project_id, kind, uploaded_at DESC);

CREATE TABLE material_counters (
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('raw', 'cut', 'cover')),
  last_number INTEGER NOT NULL CHECK (last_number >= 0),
  PRIMARY KEY (project_id, kind)
) STRICT;

CREATE TABLE downloads (
  id INTEGER PRIMARY KEY,
  material_id TEXT NOT NULL REFERENCES materials (id),
  downloaded_by TEXT NOT NULL,
  downloaded_at TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0)
) STRICT;

CREATE INDEX downloads_material ON downloads (material_id, downloaded_at);

CREATE TABLE upload_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  batch_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('raw', 'cut', 'cover')),
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'ready', 'uploading', 'completed', 'failed')),
  queued_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  expires_at INTEGER,
  material_id TEXT UNIQUE REFERENCES materials (id),
  error_code TEXT,
  error_message TEXT
) STRICT;

CREATE INDEX upload_jobs_batch ON upload_jobs (batch_id, uploaded_by);
CREATE INDEX upload_jobs_status ON upload_jobs (status);
