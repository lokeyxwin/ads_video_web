CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL UNIQUE,
  color_from TEXT NOT NULL,
  color_to TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE tag_groups (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  single INTEGER NOT NULL CHECK (single IN (0, 1)),
  sort_order INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, name),
  UNIQUE (id, project_id)
) STRICT;

CREATE TABLE tags (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, name),
  FOREIGN KEY (group_id, project_id) REFERENCES tag_groups(id, project_id)
) STRICT;

CREATE TABLE material_tags (
  material_id TEXT NOT NULL REFERENCES materials(id),
  tag_id TEXT NOT NULL REFERENCES tags(id),
  PRIMARY KEY (material_id, tag_id)
) STRICT;

CREATE INDEX material_tags_by_tag ON material_tags(tag_id, material_id);
CREATE INDEX materials_project_uploaded ON materials(project_id, uploaded_at);

CREATE TABLE material_links (
  material_a TEXT NOT NULL REFERENCES materials(id),
  material_b TEXT NOT NULL REFERENCES materials(id),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (material_a < material_b),
  PRIMARY KEY (material_a, material_b)
) STRICT;

CREATE INDEX material_links_reverse ON material_links(material_b, material_a);
ALTER TABLE upload_jobs ADD COLUMN selection TEXT NOT NULL DEFAULT '{}';
