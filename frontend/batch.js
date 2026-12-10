import { api } from './library-ui.js';

const mimeTypes = {
  mp4: 'video/mp4', mov: 'video/quicktime', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  png: 'image/png', webp: 'image/webp',
};
export const fileType = (file) => mimeTypes[file.name.split('.').at(-1)?.toLowerCase()] || 'application/octet-stream';

function transfer(jobId, file, update) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/upload-jobs/' + jobId + '/file');
    xhr.responseType = 'json';
    xhr.setRequestHeader('Content-Type', fileType(file));
    update('上传中', 0);
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) update('上传中', Math.round(event.loaded / event.total * 100));
    });
    xhr.upload.addEventListener('load', () => update('正在登记', 100));
    xhr.addEventListener('load', () => resolve(xhr.status === 201
      ? null : new Error(xhr.response?.message || '上传未完成')));
    xhr.addEventListener('error', () => resolve(new Error('连接中断，请重试')));
    xhr.send(file);
  });
}

export async function uploadFiles(projectId, entries, selection) {
  let batch = await api('/api/projects/' + projectId + '/materials/upload-batches', 'POST', {
    ...selection,
    files: entries.map(({ file }) => ({ filename: file.name, size: file.size, mimeType: fileType(file) })),
  });
  const running = new Set();
  const networkErrors = new Map();
  while (true) {
    let completed = 0;
    let failed = 0;
    batch.jobs.forEach((job, index) => {
      const { file, update } = entries[index];
      if (job.status === 'completed') {
        completed++;
        update(job.materialCode + ' · 已完成', 100);
      } else if (job.status === 'failed') {
        failed++;
        update(job.errorMessage || '上传失败', undefined, true);
      } else if (networkErrors.has(job.id)) {
        failed++;
        update(networkErrors.get(job.id).message, undefined, true);
      } else if (job.status === 'ready' && !running.has(job.id)) {
        running.add(job.id);
        void transfer(job.id, file, update).then((error) => {
          if (error) networkErrors.set(job.id, error);
        });
      } else if (job.status === 'queued') {
        update('后端排队中');
      }
    });
    if (completed + failed === entries.length) return { completed, failed };
    await new Promise((resolve) => setTimeout(resolve, 450));
    batch = await api('/api/upload-batches/' + batch.batchId);
  }
}
