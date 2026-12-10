import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readLegacyMaterials } from './legacy-materials.mjs';

export function transaction(db, task) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = task();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function materialInsert(db) {
  const insert = db.prepare(`
    INSERT INTO materials (id, code, project_id, kind, folder, title, original_name, size,
      mime_type, storage_path, uploaded_by, uploaded_at)
    VALUES ($id, $code, $projectId, $kind, $folder, $title, $originalName, $size,
      $mimeType, $storagePath, $uploadedBy, $uploadedAt)
  `);
  return (record) => insert.run(record);
}

export async function openMaterialsDb(dataDir, migrateCatalog) {
  const db = new DatabaseSync(join(dataDir, 'materials.sqlite'));
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 4) throw new Error('素材数据库由更新的服务版本创建');
    if (version === 0) {
      const schema = await readFile(new URL('./migrations/001-materials.sql', import.meta.url), 'utf8');
      transaction(db, () => {
        db.exec(schema);
        db.exec('PRAGMA user_version = 1');
      });
    }
    if (version < 2) {
      const { records, counters } = await readLegacyMaterials(dataDir);
      const insert = materialInsert(db);
      const count = db.prepare('INSERT INTO material_counters VALUES (?, ?, ?)');
      transaction(db, () => {
        for (const record of records) insert(record);
        for (const [projectId, values] of counters) {
          for (const [kind, number] of Object.entries(values)) count.run(projectId, kind, number);
        }
        db.exec('PRAGMA user_version = 2');
      });
    }
    if (version < 3) {
      const schema = await readFile(new URL('./migrations/002-projects-tags.sql', import.meta.url), 'utf8');
      const seed = await migrateCatalog();
      transaction(db, () => {
        db.exec(schema);
        seed(db);
        db.exec('PRAGMA user_version = 3');
      });
    }
    if (version < 4) {
      const schema = await readFile(new URL('./migrations/003-transfer-source-ip.sql', import.meta.url), 'utf8');
      transaction(db, () => {
        db.exec(schema);
        db.exec('PRAGMA user_version = 4');
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
