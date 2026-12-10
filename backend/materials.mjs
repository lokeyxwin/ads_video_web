import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { dirname, join } from 'node:path';
import { describeUpload, incompleteUpload, receiveFile, sendDownload, storedFilePath } from './file-storage.mjs';
import { HttpError } from './http-error.mjs';
import { readOptional } from './legacy-materials.mjs';
import { materialInsert, openMaterialsDb, transaction } from './material-db.mjs';
import { createUploadQueue, validateUploadScheduling } from './upload-queue.mjs';
import { createCatalog, seedCatalog } from './catalog.mjs';
import { createMediaReader } from './media-reader.mjs';

const initialProjects = new URL('./projects.json', import.meta.url);

function connectionIp(request) {
  const ip = request.socket.remoteAddress;
  if (ip?.startsWith('::ffff:') && isIPv4(ip.slice(7))) return ip.slice(7);
  return ip ?? null;
}

export function createMaterials({ dataDir, maxBytes, now, uploadScheduling, ffmpeg }) {
  const scheduling = validateUploadScheduling(uploadScheduling);
  const projectsFile = join(dataDir, 'projects.json');
  const journalFile = join(dataDir, '.sqlite-upload.json');
  const tempDir = join(dataDir, 'storage', 'tmp');
  const media = createMediaReader(dataDir, ffmpeg);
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
    const db = await openMaterialsDb(dataDir, async () => {
      const seeds = await readProjectSeeds();
      return (database) => seedCatalog(database, seeds);
    });
    try {
      await recoverPending(db);
      for (const entry of await readdir(tempDir)) {
        if (/^[0-9a-f-]{36}\.part$/.test(entry)) await rm(join(tempDir, entry), { force: true });
      }
      await rm(`${journalFile}.next`, { force: true });
      return { db, catalog: createCatalog(db, now), jobs: createUploadQueue(db, now, scheduling) };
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

  async function readProjectSeeds() {
    const projects = JSON.parse(await readOptional(projectsFile, 'utf8') ?? await readFile(initialProjects, 'utf8'));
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

  async function catalog() {
    return (await ensureReady()).catalog;
  }

  async function download(request, response, id, userId) {
    const ip = connectionIp(request);
    const store = await ensureReady();
    const record = store.catalog.byId(id);
    await sendDownload(response, dataDir, record);
    store.db.prepare('INSERT INTO downloads (material_id, downloaded_by, downloaded_at, size, download_ip) VALUES (?, ?, ?, ?, ?)')
      .run(id, userId, new Date(now()).toISOString(), record.size, ip);
  }

  async function readMedia(request, response, id, action, format) {
    const record = (await catalog()).byId(id);
    return media[action](request, response, record, format);
  }

  function selection(store, projectId, metadata = {}) {
    return {
      tagIds: store.catalog.checkedTags(projectId, metadata.tagIds ?? []),
      linkIds: store.catalog.checkedLinks(projectId, metadata.linkIds ?? []),
    };
  }

  async function createBatch(projectId, entries, userId, metadata) {
    const store = await ensureReady();
    store.catalog.project(projectId);
    const selected = selection(store, projectId, metadata);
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
        return describeUpload({ headers }, filename, maxBytes);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return { originalName: filename.slice(0, 255), size, mimeType: mimeType.slice(0, 255), error };
      }
    });
    return store.jobs.enqueue(projectId, files, userId, selected);
  }

  async function batch(batchId, userId) {
    return (await ensureReady()).jobs.batch(batchId, userId);
  }

  async function register(store, project, selected, file, tempPath, jobId, userId, ip, disconnected) {
    const { db, jobs, catalog: index } = store;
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
        const kind = 'raw';
        const { last_number: number } = db.prepare(`
          INSERT INTO material_counters (project_id, kind, last_number) VALUES (?, ?, 1)
          ON CONFLICT (project_id, kind) DO UPDATE SET last_number = last_number + 1 RETURNING last_number
        `).get(project.id, kind);
        const item = {
          id,
          code: `${project.prefix}-${String(number).padStart(4, '0')}`,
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
        db.prepare('UPDATE materials SET upload_ip = ? WHERE id = ?').run(ip, id);
        index.applyTags(id, selected.tagIds);
        index.applyLinks(id, selected.linkIds, userId);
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
    return index.row(record.id);
  }

  async function transfer(request, response, store, project, selected, file, jobId, userId) {
    const ip = connectionIp(request);
    const tempPath = join(tempDir, `${jobId}.part`);
    try {
      await receiveFile(request, tempPath, file.size);
      const work = () => register(store, project, selected, file, tempPath, jobId, userId, ip, () => response.destroyed);
      registration = registration.then(work, work);
      return await registration;
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  async function upload(request, response, projectId, params, userId) {
    const store = await ensureReady();
    const project = store.catalog.project(projectId);
    const files = params.getAll('filename');
    const file = describeUpload(request, files.length === 1 ? files[0] : '', maxBytes);
    const selected = selection(store, projectId, {
      tagIds: params.get('tagIds')?.split(',').filter(Boolean),
    });
    const [job] = store.jobs.enqueue(projectId, [file], userId, selected).jobs;
    try {
      await store.jobs.waitForTurn(job.id, userId, () => response.destroyed);
      return await transfer(request, response, store, project, selected, file, job.id, userId);
    } catch (error) {
      store.jobs.fail(job.id, error);
      throw error;
    }
  }

  async function uploadJob(request, response, jobId, userId) {
    const store = await ensureReady();
    const job = store.jobs.claim(jobId, userId);
    try {
      const project = store.catalog.project(job.projectId);
      const selected = selection(store, project.id, JSON.parse(job.selection));
      const file = describeUpload(request, job.filename, maxBytes);
      if (file.size !== job.size || file.mimeType !== job.mimeType) {
        throw new HttpError(400, 'UPLOAD_FILE_MISMATCH', '文件与排队信息不一致');
      }
      return await transfer(request, response, store, project, selected, file, jobId, userId);
    } catch (error) {
      store.jobs.fail(jobId, error);
      throw error;
    }
  }

  return { catalog, upload, download, readMedia, createBatch, batch, uploadJob, close };
}
