import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { incompleteUpload } from './file-storage.mjs';
import { HttpError } from './http-error.mjs';
import { transaction } from './material-db.mjs';

const queuedLifetime = 120_000;
const readyLifetime = 20_000;
const jobColumns = `
  upload_jobs.id, filename, upload_jobs.status, upload_jobs.size,
  upload_jobs.project_id AS projectId, upload_jobs.mime_type AS mimeType,
  upload_jobs.error_code AS errorCode, upload_jobs.error_message AS errorMessage,
  materials.code AS materialCode
`;

export function validateUploadScheduling({
  concurrency = 3,
  largeConcurrency = 1,
  largeFileBytes = 128 * 1024 ** 2,
} = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 2 || concurrency > 8) {
    throw new RangeError('ADS_VIDEO_WEB_UPLOAD_CONCURRENCY 必须是 2 到 8 的整数');
  }
  if (!Number.isInteger(largeConcurrency) || largeConcurrency < 1 || largeConcurrency >= concurrency) {
    throw new RangeError('ADS_VIDEO_WEB_UPLOAD_LARGE_CONCURRENCY 必须是大于零且小于总并发数的整数');
  }
  if (!Number.isSafeInteger(largeFileBytes) || largeFileBytes < 1) {
    throw new RangeError('大文件分界值必须是大于零的整数字节数');
  }
  return { concurrency, largeConcurrency, largeFileBytes };
}

export function createUploadQueue(db, now, { concurrency, largeConcurrency, largeFileBytes }) {
  const timestamp = () => new Date(now()).toISOString();
  const insert = db.prepare(`
    INSERT INTO upload_jobs (id, batch_id, project_id, kind, filename, size, mime_type, uploaded_by,
      status, queued_at, finished_at, expires_at, error_code, error_message, selection) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getJob = db.prepare(`
    SELECT ${jobColumns}, upload_jobs.selection FROM upload_jobs LEFT JOIN materials ON materials.id = upload_jobs.material_id
    WHERE upload_jobs.id = ? AND upload_jobs.uploaded_by = ?
  `);
  const getJobs = db.prepare(`
    SELECT ${jobColumns} FROM upload_jobs LEFT JOIN materials ON materials.id = upload_jobs.material_id
    WHERE batch_id = ? AND upload_jobs.uploaded_by = ? ORDER BY upload_jobs.rowid
  `);
  const next = db.prepare(`
    WITH candidates AS (
      SELECT batch_id, MIN(rowid) AS first_job
      FROM upload_jobs
      WHERE status = 'queued' AND (? OR size < ?)
      GROUP BY batch_id
    )
    SELECT job.id, job.size FROM candidates
    JOIN upload_jobs AS job ON job.rowid = candidates.first_job
    LEFT JOIN upload_jobs AS assigned ON assigned.batch_id = candidates.batch_id
      AND (assigned.status = 'ready' OR assigned.started_at IS NOT NULL)
    GROUP BY job.rowid
    ORDER BY COUNT(*) FILTER (WHERE assigned.status IN ('ready', 'uploading')),
      COALESCE(MAX(CASE
        WHEN assigned.status = 'ready' THEN assigned.expires_at - ?
        ELSE unixepoch(COALESCE(assigned.finished_at, assigned.started_at), 'subsec') * 1000
      END), unixepoch(job.queued_at, 'subsec') * 1000),
      job.rowid
    LIMIT 1
  `);
  const active = db.prepare(`
    SELECT COUNT(*) AS total, COUNT(CASE WHEN size >= ? THEN 1 END) AS large
    FROM upload_jobs WHERE status IN ('ready', 'uploading')
  `);
  const markReady = db.prepare("UPDATE upload_jobs SET status = 'ready', expires_at = ? WHERE id = ?");
  const expire = db.prepare(`
    UPDATE upload_jobs SET status = 'failed', finished_at = ?, expires_at = NULL,
      error_code = 'UPLOAD_EXPIRED', error_message = '等待文件超时，请重新上传'
    WHERE status IN ('ready', 'queued') AND expires_at <= ?
  `);
  const refresh = db.prepare("UPDATE upload_jobs SET expires_at = ? WHERE batch_id = ? AND uploaded_by = ? AND status = 'queued'");
  const start = db.prepare(`
    UPDATE upload_jobs SET status = 'uploading', started_at = ?, expires_at = NULL
    WHERE id = ? AND status = 'ready'
  `);
  const finish = db.prepare(`
    UPDATE upload_jobs SET status = 'completed', material_id = ?, finished_at = ?
    WHERE id = ? AND status = 'uploading'
  `);
  const failJob = db.prepare(`
    UPDATE upload_jobs SET status = 'failed', finished_at = ?, expires_at = NULL, error_code = ?, error_message = ?
    WHERE id = ? AND status IN ('queued', 'ready', 'uploading')
  `);
  db.prepare(`
    UPDATE upload_jobs SET status = 'failed', finished_at = ?, expires_at = NULL,
      error_code = 'UPLOAD_INTERRUPTED', error_message = '服务已重启，请重新上传'
    WHERE status IN ('queued', 'ready', 'uploading')
  `).run(timestamp());

  function advance() {
    const time = now();
    expire.run(new Date(time).toISOString(), time);
    const { total, large } = active.get(largeFileBytes);
    let largeSlots = largeConcurrency - large;
    for (let free = concurrency - total; free > 0; free -= 1) {
      const job = next.get(largeSlots > 0 ? 1 : 0, largeFileBytes, readyLifetime);
      if (!job) return;
      markReady.run(time + readyLifetime, job.id);
      if (job.size >= largeFileBytes) largeSlots -= 1;
    }
  }

  function enqueue(projectId, files, userId, selection) {
    const batchId = randomUUID();
    const selectionJson = JSON.stringify(selection);
    const queuedAt = timestamp();
    transaction(db, () => {
      for (const { originalName, size, mimeType, error } of files) {
        insert.run(randomUUID(), batchId, projectId, 'raw', originalName, size, mimeType, userId,
          error ? 'failed' : 'queued', queuedAt, error ? queuedAt : null,
          error ? null : now() + queuedLifetime, error?.code ?? null, error?.message ?? null, selectionJson);
      }
      advance();
    });
    return { batchId, jobs: getJobs.all(batchId, userId) };
  }

  function batch(batchId, userId) {
    transaction(db, () => {
      refresh.run(now() + queuedLifetime, batchId, userId);
      advance();
    });
    const jobs = getJobs.all(batchId, userId);
    if (!jobs.length) throw new HttpError(404, 'UPLOAD_BATCH_NOT_FOUND', '上传批次不存在');
    return { batchId, jobs };
  }

  function claim(id, userId) {
    advance();
    const job = getJob.get(id, userId);
    if (!job) throw new HttpError(404, 'UPLOAD_JOB_NOT_FOUND', '上传任务不存在');
    if (job.status !== 'ready') throw new HttpError(409, 'UPLOAD_JOB_NOT_READY', '上传任务当前不能接收文件');
    start.run(timestamp(), id);
    return job;
  }

  function fail(id, error) {
    failJob.run(timestamp(), error instanceof HttpError ? error.code : 'INTERNAL_ERROR',
      error instanceof HttpError ? error.message : '上传失败，请重试', id);
    advance();
  }

  async function waitForTurn(id, userId, disconnected) {
    while (!disconnected()) {
      advance();
      const job = getJob.get(id, userId);
      if (job.status === 'ready') return claim(id, userId);
      if (job.status === 'failed') throw new HttpError(409, job.errorCode, job.errorMessage);
      await delay(125);
    }
    throw incompleteUpload();
  }

  function complete(id, materialId) {
    if (finish.run(materialId, timestamp(), id).changes !== 1) throw new Error('上传任务状态无效');
    advance();
  }

  return { enqueue, batch, claim, fail, waitForTurn, complete };
}
