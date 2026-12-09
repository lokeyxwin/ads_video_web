const form = document.querySelector('#upload-form');
const project = document.querySelector('#project');
const category = document.querySelector('#category');
const files = document.querySelector('#files');
const fileCount = document.querySelector('#file-count');
const fileTypes = document.querySelector('#file-types');
const submit = form.querySelector('button');
const queue = document.querySelector('#upload-queue');
const uploadStatus = document.querySelector('#upload-status');
const listStatus = document.querySelector('#list-status');
const table = document.querySelector('#materials');
const rows = table.tBodies[0];

const mimeTypes = {
  mp4: 'video/mp4', mov: 'video/quicktime', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
};
const allExtensions = files.accept;
const allFormats = fileTypes.textContent;
const formatSize = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
let running = false;
let listRequest = 0;

function pathFor(projectId, categoryPath) {
  return `/api/projects/${encodeURIComponent(projectId)}/${categoryPath}`;
}

function updateForm() {
  submit.disabled = running || !project.value || files.files.length === 0;
  fileCount.textContent = files.files.length ? `已选择 ${files.files.length} 个文件` : '尚未选择文件';
}

function updateFileTypes() {
  const imagesOnly = category.value === 'covers';
  files.accept = imagesOnly ? '.jpg,.jpeg,.png,.webp' : allExtensions;
  fileTypes.textContent = imagesOnly ? '可多选 JPG、PNG、WEBP 文件' : allFormats;
}

async function getJson(path, fallback) {
  const response = await fetch(path);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.message || fallback);
  return payload;
}

function readableSize(bytes) {
  if (bytes >= 1024 ** 3) return `${formatSize.format(bytes / 1024 ** 3)} GiB`;
  if (bytes >= 1024 ** 2) return `${formatSize.format(bytes / 1024 ** 2)} MiB`;
  if (bytes >= 1024) return `${formatSize.format(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

async function refreshList() {
  const requestId = ++listRequest;
  const selected = project.value;
  const categoryPath = category.value;
  if (!selected) {
    listStatus.textContent = '选择项目后查看素材';
    table.hidden = true;
    rows.replaceChildren();
    return;
  }
  if (table.hidden) listStatus.textContent = '正在加载素材…';
  try {
    const { materials } = await getJson(pathFor(selected, categoryPath), '无法加载素材列表');
    if (requestId !== listRequest) return;
    rows.replaceChildren();
    for (const item of materials) {
      const row = rows.insertRow();
      row.insertCell().textContent = item.code;
      row.insertCell().textContent = item.originalName;
      row.insertCell().textContent = readableSize(item.size);
      const download = document.createElement('a');
      download.href = `/api/${categoryPath}/${encodeURIComponent(item.id)}/download`;
      download.download = '';
      download.textContent = '下载';
      download.setAttribute('aria-label', `下载 ${item.code} ${item.originalName}`);
      row.insertCell().append(download);
    }
    table.hidden = materials.length === 0;
    listStatus.textContent = materials.length ? `共 ${materials.length} 条素材` : '此项目暂无素材';
  } catch (error) {
    if (requestId !== listRequest) return;
    listStatus.textContent = error.message === '请先登录'
      ? '请先登录' : '素材列表加载失败，请刷新页面重试';
  }
}

function queueItem(file) {
  const entry = document.createElement('li');
  const name = document.createElement('span');
  const progress = document.createElement('progress');
  const status = document.createElement('span');
  name.textContent = file.name;
  progress.max = 100;
  progress.value = 0;
  progress.setAttribute('aria-label', `${file.name} 上传进度`);
  status.textContent = '等待上传';
  entry.append(name, progress, status);
  queue.append(entry);
  return { file, progress, status };
}

function fileType(file) {
  const extension = file.name.split('.').at(-1).toLowerCase();
  return Object.hasOwn(mimeTypes, extension) ? mimeTypes[extension] : file.type || 'application/octet-stream';
}

function sendFile(jobId, { file, progress, status }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/upload-jobs/${jobId}/file`);
    xhr.responseType = 'json';
    xhr.setRequestHeader('Content-Type', fileType(file));
    status.textContent = '上传中';
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) progress.value = Math.round(event.loaded / event.total * 100);
    });
    xhr.upload.addEventListener('load', () => { status.textContent = '正在登记素材'; });
    xhr.addEventListener('load', () => {
      if (xhr.status === 201 && xhr.response?.code) resolve(xhr.response);
      else reject(new Error(xhr.response?.message || '上传失败，请稍后重试'));
    });
    xhr.addEventListener('error', () => reject(new Error('连接中断，请重试')));
    xhr.send(file);
  });
}

async function createBatch(projectId, categoryPath, entries) {
  const response = await fetch(`${pathFor(projectId, categoryPath)}/upload-batches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: entries.map(({ file }) => ({
      filename: file.name, size: file.size, mimeType: fileType(file),
    })) }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.message || '无法提交上传队列');
  return payload;
}

async function watchBatch(projectId, categoryPath, entries) {
  let batch = await createBatch(projectId, categoryPath, entries);
  const started = new Set();
  let completed = 0;
  while (true) {
    let succeeded = 0;
    let failed = 0;
    batch.jobs.forEach((job, index) => {
      const entry = entries[index];
      if (job.status === 'queued') {
        entry.status.textContent = '后端排队中';
      } else if (job.status === 'ready' && !started.has(job.id)) {
        started.add(job.id);
        void sendFile(job.id, entry).catch((error) => {
          entry.status.textContent = `传输未完成。${error.message}`;
        });
      } else if (job.status === 'completed') {
        succeeded += 1;
        entry.progress.value = 100;
        entry.status.textContent = `上传成功 · ${job.materialCode}`;
      } else if (job.status === 'failed') {
        failed += 1;
        entry.status.textContent = `上传失败。${job.errorMessage}`;
        entry.status.dataset.failed = '';
      }
    });
    if (succeeded > completed) {
      completed = succeeded;
      void refreshList();
    }
    if (succeeded + failed === entries.length) return { succeeded, failed };
    await new Promise((resolve) => setTimeout(resolve, 500));
    batch = await getJson(`/api/upload-batches/${batch.batchId}`, '无法查询上传队列');
  }
}

function changeSelection() {
  const url = new URL(location.href);
  if (project.value) url.searchParams.set('project', project.value);
  else url.searchParams.delete('project');
  url.searchParams.set('category', category.value);
  history.replaceState(null, '', url);
  table.hidden = true;
  rows.replaceChildren();
  updateForm();
  void refreshList();
}

project.addEventListener('change', changeSelection);
category.addEventListener('change', () => {
  files.value = '';
  updateFileTypes();
  changeSelection();
});

files.addEventListener('change', updateForm);
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  const projectId = project.value;
  const categoryPath = category.value;
  running = true;
  project.disabled = true;
  category.disabled = true;
  files.disabled = true;
  updateForm();
  queue.replaceChildren();
  queue.hidden = false;
  uploadStatus.hidden = false;
  uploadStatus.textContent = '正在上传所选文件…';

  const entries = [...files.files].map(queueItem);
  try {
    const { succeeded, failed } = await watchBatch(projectId, categoryPath, entries);
    uploadStatus.textContent = `上传结束，成功 ${succeeded} 个，失败 ${failed} 个`;
    files.value = '';
  } catch (error) {
    uploadStatus.textContent = `上传队列暂时不可用。${error.message}`;
    for (const { status, progress } of entries) {
      if (!status.dataset.failed && progress.value < 100) status.textContent = '状态待确认';
    }
    void refreshList();
  } finally {
    running = false;
    project.disabled = false;
    category.disabled = false;
    files.disabled = false;
    updateForm();
  }
});

try {
  const { projects } = await getJson('/api/projects', '无法加载项目');
  project.options[0].textContent = '请选择项目';
  project.append(...projects.map(({ name, id }) => new Option(name, id)));
  project.disabled = false;
  const params = new URL(location.href).searchParams;
  const savedCategory = params.get('category');
  if ([...category.options].some(({ value }) => value === savedCategory)) category.value = savedCategory;
  updateFileTypes();
  const saved = params.get('project');
  if (projects.some(({ id }) => id === saved)) {
    project.value = saved;
    await refreshList();
  }
  updateForm();
} catch (error) {
  project.options[0].textContent = '项目加载失败';
  uploadStatus.hidden = false;
  uploadStatus.textContent = error.message === '请先登录' ? '请先登录' : '无法加载项目，请刷新页面重试';
}
