import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { describeUpload, incompleteUpload, receiveFile, sendDownload, storedFilePath } from './file-storage.mjs';
import { HttpError } from './http-error.mjs';
import { readOptional } from './legacy-materials.mjs';
import { materialInsert, openMaterialsDb, publicMaterialColumns, transaction } from './material-db.mjs';
import { createUploadQueue, validateUploadScheduling } from './upload-queue.mjs';

const initialProjects = new URL('./projects.json', import.meta.url);
const beijingOffset = 8 * 60 * 60 * 1000;

export const materialCategories = new Map([
  ['raw-materials', { kind: 'raw', numberMarker: '', imagesOnly: false }],
  ['cuts', { kind: 'cut', numberMarker: 'P', imagesOnly: false }],
  ['covers', { kind: 'cover', numberMarker: 'C', imagesOnly: true }],
]);
const categoriesByKind = new Map([...materialCategories.values()].map((category) => [category.kind, category]));

function beijingDate(timestamp) {
  return new Date(timestamp + beijingOffset).toISOString().slice(0, 10);
}

function publicRecord({ storagePath, ...record }) {
  return record;
}

export function createMaterials({ dataDir, maxBytes, now, uploadScheduling }) {
  const scheduling = validateUploadScheduling(uploadScheduling);
  const projectsFile = join(dataDir, 'projects.json');
  const journalFile = join(dataDir, '.sqlite-upload.json');
  const tempDir = join(dataDir, 'storage', 'tmp');
  let ready;
  let registration = Promise.resolve();

  async function recoverPending(db) {
    const pending = JSON.parse(await readOptional(journalFile, 'utf8') ?? 'null');
    if (!pending) return;
    const destination = storedFilePath(dataDir, pending.storagePath);
    if (!db.prepare('SELECT id FROM materials WHERE id = ? AND storage_path = ?')
      .get(pending.id, pending.storagePath)) {
      await rm(destination, { force: true });
    }
    await rm(journalFile, { force: true });
  }

  async function initialize() {
    await mkdir(tempDir, { recursive: true });
    try {
      await copyFile(initialProjects, projectsFile, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const db = await openMaterialsDb(dataDir);
    try {
      await recoverPending(db);
      for (const entry of await readdir(tempDir)) {
        if (/^[0-9a-f-]{36}\.part$/.test(entry)) await rm(join(tempDir, entry), { force: true });
      }
      await rm(`${journalFile}.next`, { force: true });
      return { db, jobs: createUploadQueue(db, now, scheduling) };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function ensureReady() {
    ready ??= initialize().catch((error) => {
      ready = undefined;
      throw error;
    });
    return ready;
  }

  async function close() {
    if (ready) (await ready).db.close();
  }

  async function getProjects() {
    await ensureReady();
    const projects = JSON.parse(await readFile(projectsFile, 'utf8'));
    if (!Array.isArray(projects)) throw new Error('项目配置必须是数组');
    const ids = new Set();
    const prefixes = new Set();
    return projects.map((project) => {
      const { id, name, prefix, color } = project ?? {};
      if (typeof id !== 'string' || !/^prj_[a-z0-9_-]+$/i.test(id) || ids.has(id) ||
          typeof name !== 'string' || !name.trim() ||
          typeof prefix !== 'string' || !/^[A-Z]{2,4}$/.test(prefix) || prefixes.has(prefix) ||
          !Array.isArray(color) || color.length !== 2 ||
          !color.every((value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value))) {
        throw new Error('项目配置无效');
      }
      ids.add(id);
      prefixes.add(prefix);
      return { id, name, prefix, color };
    });
  }

  async function requireProject(id) {
    const project = (await getProjects()).find((item) => item.id === id);
    if (!project) throw new HttpError(404, 'PROJECT_NOT_FOUND', '项目不存在');
    return project;
  }

  async function list(projectId, kind) {
    await requireProject(projectId);
    const { db } = await ensureReady();
    return db.prepare(`
      SELECT ${publicMaterialColumns} FROM materials WHERE project_id = ? AND kind = ?
      ORDER BY uploaded_at DESC, rowid DESC
    `).all(projectId, kind);
  }

  async function stats(projectId, kind, months) {
    const month = months[0] ?? beijingDate(now()).slice(0, 7);
    if (months.length > 1 || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      throw new HttpError(400, 'MONTH_INVALID', '月份格式无效，请使用 YYYY-MM');
    }
    await requireProject(projectId);
    const { db } = await ensureReady();
    const { total } = db.prepare('SELECT count(*) AS total FROM materials WHERE project_id = ? AND kind = ?')
      .get(projectId, kind);
    const days = db.prepare(`
      SELECT date(uploaded_at, '+8 hours') AS date, count(*) AS count FROM materials
      WHERE project_id = ? AND kind = ? AND date(uploaded_at, '+8 hours') LIKE ?
      GROUP BY date ORDER BY date
    `).all(projectId, kind, `${month}-%`);
    return { total, month, days };
  }

  async function download(response, kind, id, userId) {
    const { db } = await ensureReady();
    const record = db.prepare(`
      SELECT ${publicMaterialColumns}, storage_path AS storagePath FROM materials WHERE id = ? AND kind = ?
    `).get(id, kind);
    if (!record) throw new HttpError(404, 'MATERIAL_NOT_FOUND', '素材不存在');
    await sendDownload(response, dataDir, record);
    db.prepare('INSERT INTO downloads (material_id, downloaded_by, downloaded_at, size) VALUES (?, ?, ?, ?)')
      .run(id, userId, new Date(now()).toISOString(), record.size);
  }

  async function createBatch(projectId, category, entries, userId) {
    await requireProject(projectId);
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > 100) {
      throw new HttpError(400, 'UPLOAD_BATCH_INVALID', '一次请选择 1 到 100 个文件');
    }
    const files = entries.map((entry) => {
      const { filename, size, mimeType } = entry ?? {};
      if (typeof filename !== 'string' || !Number.isSafeInteger(size) || size < 0 || typeof mimeType !== 'string') {
        throw new HttpError(400, 'UPLOAD_BATCH_INVALID', '上传文件信息无效');
      }
      const headers = { 'content-type': mimeType, 'content-length': String(size) };
      try {
        return describeUpload({ headers }, filename, maxBytes, category.imagesOnly);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return { originalName: filename.slice(0, 255), size, mimeType: mimeType.slice(0, 255), error };
      }
    });
    return (await ensureReady()).jobs.enqueue(projectId, category.kind, files, userId);
  }

  async function batch(batchId, userId) {
    return (await ensureReady()).jobs.batch(batchId, userId);
  }

  async function register(store, project, category, file, tempPath, jobId, userId, disconnected) {
    const { db, jobs } = store;
    await recoverPending(db);
    if (disconnected()) throw incompleteUpload();
    const uploadedAt = new Date(now()).toISOString();
    const storagePath = `storage/${uploadedAt.slice(0, 4)}/${uploadedAt.slice(5, 7)}/${jobId}${file.extension}`;
    const destination = storedFilePath(dataDir, storagePath);
    const id = `mat_${jobId}`;
    await mkdir(dirname(destination), { recursive: true });
    const journalNext = `${journalFile}.next`;
    try {
      await writeFile(journalNext, JSON.stringify({ id, storagePath }), { mode: 0o600, flush: true });
      await rename(journalNext, journalFile);
    } finally {
      await rm(journalNext, { force: true });
    }
    let record;
    try {
      await rename(tempPath, destination);
      record = transaction(db, () => {
        const { kind, numberMarker } = category;
        const { last_number: number } = db.prepare(`
          INSERT INTO material_counters (project_id, kind, last_number) VALUES (?, ?, 1)
          ON CONFLICT (project_id, kind) DO UPDATE SET last_number = last_number + 1 RETURNING last_number
        `).get(project.id, kind);
        const item = {
          id,
          code: `${project.prefix}-${numberMarker}${String(number).padStart(4, '0')}`,
          projectId: project.id,
          kind,
          folder: '默认目录',
          title: file.title,
          originalName: file.originalName,
          size: file.size,
          mimeType: file.mimeType,
          storagePath,
          uploadedBy: userId,
          uploadedAt,
        };
        materialInsert(db)(item);
        jobs.complete(jobId, id);
        return item;
      });
    } catch (error) {
      await recoverPending(db);
      throw error;
    }
    try {
      await rm(journalFile, { force: true });
    } catch (error) {
      console.error('清理已提交的素材事务失败', error.code ?? error.name);
    }
    return publicRecord(record);
  }

  async function transfer(request, response, store, project, category, file, jobId, userId) {
    const tempPath = join(tempDir, `${jobId}.part`);
    try {
      await receiveFile(request, tempPath, file.size);
      const work = () => register(store, project, category, file, tempPath, jobId, userId, () => response.destroyed);
      registration = registration.then(work, work);
      return await registration;
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  async function upload(request, response, projectId, category, filenames, userId) {
    const project = await requireProject(projectId);
    const file = describeUpload(request, filenames.length === 1 ? filenames[0] : '', maxBytes, category.imagesOnly);
    const store = await ensureReady();
    const [job] = store.jobs.enqueue(projectId, category.kind, [file], userId).jobs;
    try {
      await store.jobs.waitForTurn(job.id, userId, () => response.destroyed);
      return await transfer(request, response, store, project, category, file, job.id, userId);
    } catch (error) {
      store.jobs.fail(job.id, error);
      throw error;
    }
  }

  async function uploadJob(request, response, jobId, userId) {
    const store = await ensureReady();
    const job = store.jobs.claim(jobId, userId);
    try {
      const project = await requireProject(job.projectId);
      const category = categoriesByKind.get(job.kind);
      const file = describeUpload(request, job.filename, maxBytes, category.imagesOnly);
      if (file.size !== job.size || file.mimeType !== job.mimeType) {
        throw new HttpError(400, 'UPLOAD_FILE_MISMATCH', '文件与排队信息不一致');
      }
      return await transfer(request, response, store, project, category, file, jobId, userId);
    } catch (error) {
      store.jobs.fail(jobId, error);
      throw error;
    }
  }

  return { getProjects, list, stats, upload, download, createBatch, batch, uploadJob, close };
}
