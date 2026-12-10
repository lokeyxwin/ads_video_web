import { $, api, button, colorize, el, formatSize, formatTime, showMessage } from './library-ui.js';
import { fileType, uploadFiles } from './batch.js';

const state = {
  projects: [], stats: [], project: '', groups: [], type: '', filters: new Map(), sort: 'new', view: 'grid',
  items: [], fresh: new Set(), editing: false, listRequest: 0, projectRequest: 0,
};
const uploads = { project: '', files: [], tags: [], links: [], groups: [], busy: false, finished: false, requested: 0 };
const uploadDialog = $('#upload-dialog');
const detailDialog = $('#detail-dialog');
const manageDialog = $('#manage-dialog');
const pickerDialog = $('#picker-dialog');
let detail;
let picker;
let manageSave;
let searchTimer;

const projectOf = (id) => state.projects.find((project) => project.id === id);
const materialPath = (id, action) => '/api/materials/' + encodeURIComponent(id) + '/' + action;
const projectPath = (id) => '/api/projects/' + encodeURIComponent(id);
const fetchGroups = async (id) => id ? (await api(projectPath(id) + '/tags')).groups : [];
const report = (error) => showMessage($('#library-error'), error.message);
const uploader = (user) => user === 'team' ? '素材库成员' : user;
const selected = (node, value) => { node.setAttribute('aria-pressed', String(value)); return node; };
const chip = (text, active, action) => selected(button(text, action, 'chip'), active);

function counts(projectId) {
  if (projectId) return state.stats.find((entry) => entry.projectId === projectId) || { total: 0, video: 0, image: 0 };
  return state.stats.reduce((sum, item) => ({
    total: sum.total + item.total, video: sum.video + item.video, image: sum.image + item.image,
  }), { total: 0, video: 0, image: 0 });
}

function renderFilters() {
  const project = projectOf(state.project);
  const { total, video, image } = counts(state.project);
  $('#project-tabs').replaceChildren(
    chip('全部 ' + counts('').total, !state.project, () => void chooseProject('').catch(report)),
    ...state.projects.map((item) => {
      const tab = colorize(
        chip(item.name + ' ' + counts(item.id).total, state.project === item.id, () => void chooseProject(item.id).catch(report)), item,
      );
      if (state.project !== item.id) return tab;
      // 重命名按钮贴在当前选中的项目按钮右侧，跟着选中项移动；“全部”没有
      const rename = el('button', {
        type: 'button', className: 'project-rename', title: '重命名', 'aria-label': '重命名 ' + item.name,
        click: () => editProject(item),
      });
      rename.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/></svg>';
      return colorize(el('span', { className: 'project-tab is-selected' }, tab, rename), item);
    }),
  );
  $('#type-tabs').replaceChildren(...[['', '全部', total], ['video', '视频', video], ['image', '图片', image]]
    .map(([type, label, amount]) => chip(label + ' ' + amount, state.type === type, () => {
      state.type = type;
      renderFilters();
      void refreshList();
    })));
  const container = $('#group-filters');
  container.hidden = !project;
  container.replaceChildren();
  if (project) {
    for (const group of state.groups) {
      const active = state.filters.get(group.id) || '';
      const update = (id) => {
        if (id) state.filters.set(group.id, id);
        else state.filters.delete(group.id);
        renderFilters();
        void refreshList();
      };
      const line = el('div', { className: 'group-line' },
        el('span', { className: 'group-name' }, group.name),
        chip('全部', !active, () => update('')),
        ...group.tags.map((tag) => {
          const item = chip(tag.name + ' ' + tag.count, active === tag.id, () => update(tag.id));
          if (!state.editing) return item;
          return el('span', { className: 'tag-edit' }, item, button('改名', () => editTag(group, tag), 'text-button', '重命名标签 ' + tag.name));
        }),
        button('＋ 标签', () => editTag(group), 'text-button'),
        el('span', { className: 'subtle' }, group.single ? '单选' : '多选'),
        state.editing ? button('分组改名', () => editGroup(group), 'text-button', '重命名分组 ' + group.name) : null,
      );
      container.append(line);
    }
    container.append(el('div', { className: 'group-actions' },
      button('＋ 新建分组', () => editGroup(), 'button compact'),
      button(state.editing ? '完成编辑' : '编辑分组和标签', () => { state.editing = !state.editing; renderFilters(); }, 'button compact'),
    ));
  }
  $('#sort').textContent = state.sort === 'new' ? '最新在前' : '最早在前';
  selected($('#view-grid'), state.view === 'grid');
  selected($('#view-list'), state.view === 'list');
}

async function chooseProject(id) {
  const request = ++state.projectRequest;
  state.project = id;
  state.groups = [];
  state.filters.clear();
  state.editing = false;
  renderFilters();
  const list = refreshList();
  const groups = await fetchGroups(id);
  if (request === state.projectRequest) {
    state.groups = groups;
    renderFilters();
  }
  await list;
}

function videoOrientation(width, height) {
  if (width === height) return '方形';
  return width > height ? '横屏' : '竖屏';
}

function watchPoster(poster, update) {
  const readSize = () => {
    if (poster.naturalWidth && poster.naturalHeight) update(poster.naturalWidth, poster.naturalHeight);
  };
  poster.addEventListener('load', readSize, { once: true });
  poster.addEventListener('error', () => poster.remove(), { once: true });
  if (poster.complete) readSize();
}

function visual(item) {
  const image = item.mediaType === 'image';
  const surface = colorize(el('span', { className: 'asset-visual ' + (image ? 'photo' : 'video-cover') }), projectOf(item.projectId));
  const mark = el('span', { className: 'media-mark' }, image ? '图片' : '▶ 视频');
  if (item.thumbnailUrl) {
    const thumbnail = el('img', { src: item.thumbnailUrl, alt: '', loading: 'lazy' });
    watchPoster(thumbnail, (width, height) => {
      if (image) return;
      surface.classList.add('has-poster');
      mark.textContent = '▶ ' + videoOrientation(width, height);
    });
    surface.append(thumbnail);
  }
  surface.append(mark);
  if (state.fresh.has(item.id) || state.fresh.has(item.code)) surface.append(el('span', { className: 'fresh' }, '刚上传'));
  return surface;
}

function renderMaterials() {
  const target = $('#materials');
  target.classList.toggle('list-view', state.view === 'list');
  target.replaceChildren(...state.items.map((item) => {
    const card = button('', () => void openDetail(item).catch(report), 'asset-card');
    const project = projectOf(item.projectId);
    const suffix = item.originalName.split('.').at(-1)?.toUpperCase();
    const tags = el('span', { className: 'asset-tags' }, ...item.tags.map(({ name }) =>
      el('span', { className: 'asset-tag', title: name }, name)));
    const projectBadge = project ? colorize(el('span', { className: 'asset-project', title: project.name }, project.name), project) : null;
    card.append(
      visual(item),
      el('span', { className: 'asset-copy' }, el('span', { className: 'code' }, item.code),
        el('strong', { title: item.title }, item.title), tags),
      el('span', { className: 'asset-details' },
        el('span', { className: 'asset-meta' }, projectBadge,
          el('time', { className: 'asset-time', dateTime: item.uploadedAt, title: '上传时间' }, formatTime(item.uploadedAt))),
        el('span', { className: 'asset-facts' },
          el('span', { className: 'asset-format', title: '文件格式' }, suffix),
          el('span', { className: 'asset-size', title: '文件大小' }, formatSize(item.size)))),
    );
    return card;
  }));
  const empty = !state.items.length;
  $('#empty').hidden = !empty;
  $('#result-text').textContent = $('#search').value.trim() || state.filters.size || state.type ? '没有匹配的素材' : '还没有素材';
  $('#empty-upload').hidden = Boolean($('#search').value.trim() || state.filters.size || state.type);
}

async function refreshList() {
  const id = ++state.listRequest;
  const query = new URLSearchParams({ sort: state.sort });
  if (state.project) query.set('projectId', state.project);
  if (state.type) query.set('type', state.type);
  if (state.filters.size) query.set('tagIds', [...state.filters.values()].join(','));
  if ($('#search').value.trim()) query.set('keyword', $('#search').value.trim());
  showMessage($('#library-error'));
  try {
    const { materials } = await api('/api/materials?' + query);
    if (id !== state.listRequest) return;
    state.items = materials;
    renderMaterials();
  } catch (error) {
    if (id === state.listRequest) report(error);
  }
}

async function refreshSummary() {
  const [{ projects }, summary] = await Promise.all([api('/api/projects'), api('/api/stats')]);
  state.projects = projects;
  state.stats = summary.projects;
  renderFilters();
}

function field(name, label, value = '') {
  return el('label', { className: 'field' }, label,
    el('input', { name, value, required: true, maxLength: name === 'prefix' ? 4 : 80, placeholder: name === 'prefix' ? '例如 QA' : '' }));
}

function manage(title, fields, save) {
  $('#manage-title').textContent = title;
  $('#manage-fields').replaceChildren(...fields);
  showMessage($('#manage-error'));
  manageSave = save;
  manageDialog.showModal();
  $('#manage-fields').querySelector('input, select')?.focus();
}

function editProject(project) {
  const fields = [field('name', '项目名称', project?.name)];
  if (!project) fields.push(field('prefix', '编号前缀', ''));
  manage(project ? '重命名项目' : '新建项目', fields, async (values) => {
    const payload = { name: values.get('name') };
    if (!project) payload.prefix = values.get('prefix').trim().toUpperCase();
    const item = await api(project ? projectPath(project.id) : '/api/projects', project ? 'PATCH' : 'POST', payload);
    await refreshSummary();
    if (!project) await chooseProject(item.id);
  });
}

function editGroup(group) {
  const projectId = state.project;
  const fields = [field('name', '分组名称', group?.name)];
  if (!group) fields.push(el('label', { className: 'field' }, '选择方式',
    el('select', { name: 'mode' }, el('option', { value: 'single' }, '单选'), el('option', { value: 'multi' }, '多选'))));
  manage(group ? '重命名分组' : '新建标签分组', fields, async (values) => {
    await api(group ? '/api/tag-groups/' + group.id : projectPath(projectId) + '/tag-groups',
      group ? 'PATCH' : 'POST',
      { name: values.get('name'), ...(group ? {} : { single: values.get('mode') === 'single' }) });
    if (state.project === projectId) {
      state.groups = await fetchGroups(projectId);
      renderFilters();
    }
  });
}

function editTag(group, tag) {
  const projectId = state.project;
  manage(tag ? '重命名标签' : '新建标签', [field('name', '标签名称', tag?.name)], async (values) => {
    await api(tag ? '/api/tags/' + tag.id : '/api/tag-groups/' + group.id + '/tags', tag ? 'PATCH' : 'POST', { name: values.get('name') });
    if (state.project === projectId) {
      state.groups = await fetchGroups(projectId);
      renderFilters();
      await refreshList();
    }
  });
}

function chooseTag(group, current, id) {
  if (current.includes(id)) return current.filter((tagId) => tagId !== id);
  const sameGroup = new Set(group.tags.map((tag) => tag.id));
  return [...current.filter((tagId) => !group.single || !sameGroup.has(tagId)), id];
}

function renderTagSelection(target, groups, current, save) {
  target.replaceChildren(...groups.map((group) => el('div', { className: 'group-line' },
    el('span', { className: 'group-name' }, group.name),
    ...group.tags.map((tag) => chip(tag.name, current.includes(tag.id), () => save(chooseTag(group, current, tag.id)))),
  )));
}

function stopPreview() {
  const target = $('#media-preview');
  const video = $('video', target);
  target.replaceChildren();
  if (video) {
    video.pause();
    video.removeAttribute('src');
    video.load();
  }
}

function renderPreview(item) {
  stopPreview();
  const target = $('#media-preview');
  const path = materialPath(item.id, 'preview');
  const fallback = () => el('p', { className: 'preview-error' }, '无法预览此文件，可以下载原件。');
  target.classList.toggle('video-preview', item.mediaType === 'video');
  if (item.mediaType === 'image') {
    const image = el('img', { src: path, alt: item.title });
    image.addEventListener('error', () => image.replaceWith(fallback()), { once: true });
    target.append(image);
    return;
  }
  const frame = el('div', { className: 'video-frame' });
  const mark = el('span', { className: 'media-mark', hidden: true });
  const updateSize = (width, height) => {
    frame.style.setProperty('--video-ratio', String(width / height));
    mark.textContent = videoOrientation(width, height);
    mark.hidden = false;
  };
  if (item.thumbnailUrl) {
    const cover = el('img', { src: item.thumbnailUrl, alt: '' });
    watchPoster(cover, updateSize);
    frame.append(cover);
  }
  frame.append(button('▶  播放', () => playVideo(frame, item, path, updateSize, fallback), 'button play-button', '播放'));
  target.append(el('div', { className: 'video-stage' }, frame), mark);
}

function playVideo(frame, item, path, updateSize, fallback) {
  const video = el('video', {
    controls: true, playsInline: true, preload: 'none', poster: item.thumbnailUrl, 'aria-label': item.title,
  });
  const status = el('p', { className: 'player-status', role: 'status' });
  let mode;

  function start(format) {
    mode = format;
    showMessage(status, format === 'compatible' ? '正在准备兼容播放…' : '正在加载视频…');
    video.src = path + '?format=' + format;
    void video.play().catch((error) => {
      if (mode !== format || error.name === 'AbortError') return;
      if (error.name === 'NotAllowedError') showMessage(status, '请点播放器的播放按钮');
      else retry();
    });
  }

  function retry() {
    if (!video.isConnected) return;
    if (mode === 'browser') start('compatible');
    else frame.replaceChildren(fallback());
  }

  const updateFrame = () => {
    if (video.videoWidth && video.videoHeight) updateSize(video.videoWidth, video.videoHeight);
  };
  video.addEventListener('loadedmetadata', () => {
    if (!video.videoWidth) retry();
    else updateFrame();
  });
  video.addEventListener('resize', updateFrame);
  video.addEventListener('loadeddata', () => { if (video.videoWidth) showMessage(status); });
  video.addEventListener('error', retry);
  video.addEventListener('timeupdate', () => {
    if (mode === 'browser' && !video.paused && video.currentTime >= 1.5 &&
        video.getVideoPlaybackQuality?.().totalVideoFrames === 0) retry();
  });
  frame.replaceChildren(video, status);
  start('browser');
}

function renderDetailRelations() {
  const current = detail;
  if (!current) return;
  renderTagSelection($('#detail-tags'), current.groups, current.item.tags.map(({ id }) => id), (ids) => {
    void changeDetail(current, async () => {
      current.item = await api(materialPath(current.item.id, 'tags'), 'PUT', { tagIds: ids });
      await refreshGroupCounts(current.item.projectId);
    });
  });
  $('#detail-links').replaceChildren(...current.links.map((item) => el('div', { className: 'linked-row' },
    relatedVisual(item),
    el('button', { type: 'button', className: 'linked-name', click: () => void openDetail(item).catch(report) },
      el('span', {}, item.code + ' · ' + item.title),
      el('small', {}, item.tags.map(({ name }) => name).join('、')),
    ),
    button('×', () => void saveLinks(current, current.links.filter(({ id }) => id !== item.id)),
      'button compact', '移除关联 ' + item.code),
  )));
  if (!current.links.length) $('#detail-links').append(el('p', { className: 'subtle' }, '暂无关联素材'));
}

function relatedVisual(item) {
  const thumb = visual(item);
  thumb.classList.add('relation-thumbnail');
  return thumb;
}

async function openDetail(item) {
  const current = { item, groups: [], links: [], busy: false };
  detail = current;
  $('#detail-title').textContent = item.title;
  $('#detail-code').textContent = item.code;
  $('#download').href = materialPath(item.id, 'download');
  showMessage($('#detail-error'));
  $('#metadata').replaceChildren(...[
    ['项目', projectOf(item.projectId)?.name || '—'], ['原文件', item.originalName],
    ['类型', item.mediaType === 'image' ? '图片' : '视频'], ['大小', formatSize(item.size)],
    ['上传时间', formatTime(item.uploadedAt)], ['上传人', uploader(item.uploadedBy)],
  ].map(([term, value]) => el('div', {}, el('dt', {}, term), el('dd', {}, value))));
  renderPreview(item);
  $('#pick-detail').disabled = true;
  renderDetailRelations();
  if (!detailDialog.open) detailDialog.showModal();
  try {
    const [groups, response] = await Promise.all([fetchGroups(item.projectId), api(materialPath(item.id, 'links'))]);
    if (detail !== current) return;
    current.groups = groups;
    current.links = response.materials;
    renderDetailRelations();
  } catch (error) {
    if (detail === current) showMessage($('#detail-error'), error.message);
  } finally {
    if (detail === current) $('#pick-detail').disabled = false;
  }
}

async function changeDetail(current, change) {
  if (current.busy) return;
  current.busy = true;
  showMessage($('#detail-error'));
  try {
    await change();
    await refreshList();
    if (detail === current) renderDetailRelations();
  } catch (error) {
    if (detail === current) showMessage($('#detail-error'), error.message);
  } finally {
    current.busy = false;
  }
}

const saveLinks = (current, links) => changeDetail(current, async () => {
  const response = await api(materialPath(current.item.id, 'links'), 'PUT', { materialIds: links.map(({ id }) => id) });
  current.links = response.materials;
});

async function refreshGroupCounts(projectId) {
  if (state.project === projectId) {
    const groups = await fetchGroups(projectId);
    if (state.project === projectId) {
      state.groups = groups;
      renderFilters();
    }
  }
}

async function openPicker(projectId, established, save, exclude) {
  if (!projectId) return;
  const current = { chosen: new Map(established.map((item) => [item.id, item])), items: [], save };
  picker = current;
  $('#picker-search').value = '';
  showMessage($('#picker-error'));
  $('#picker-confirm').disabled = true;
  renderPicker();
  pickerDialog.showModal();
  try {
    const { materials } = await api('/api/materials?' + new URLSearchParams({ projectId }));
    if (picker !== current) return;
    current.items = materials.filter((item) => item.id !== exclude);
    renderPicker();
    $('#picker-confirm').disabled = false;
  } catch (error) {
    if (picker === current) showMessage($('#picker-error'), error.message);
  }
}

function renderPicker() {
  const text = $('#picker-search').value.trim().toLowerCase();
  const target = $('#picker-options');
  const options = picker.items.filter((item) => (item.code + ' ' + item.title).toLowerCase().includes(text));
  target.replaceChildren(...options.map((item) => {
    const mark = el('input', { type: 'checkbox', checked: picker.chosen.has(item.id) });
    mark.addEventListener('change', () => {
      if (mark.checked) picker.chosen.set(item.id, item);
      else picker.chosen.delete(item.id);
      $('#picker-count').textContent = '已选 ' + picker.chosen.size + ' 条';
    });
    return el('label', { className: 'picker-option' }, mark, relatedVisual(item), el('span', { className: 'code' }, item.code), item.title);
  }));
  if (!options.length) target.append(el('p', { className: 'subtle' }, '没有可选素材'));
  $('#picker-count').textContent = '已选 ' + picker.chosen.size + ' 条';
}

// 上传表单（设计稿 frontend/design/prototypes/Pool.dc.html）：1 项目 → 2 标签 → 3 关联素材 → 4 选择文件
const locked = () => uploads.busy || uploads.finished;

function renderUploadHeader() {
  const project = projectOf(uploads.project);
  colorize($('#upload-swatch'), project);
  $('#upload-project-name').textContent = project?.name || '';
  const names = uploads.groups.flatMap((group) => group.tags).filter((tag) => uploads.tags.includes(tag.id)).map((tag) => tag.name);
  $('#upload-target').textContent = project ? '上传到「' + project.name + '」' + (names.length ? ' · ' + names.join('、') : '') : '';
}

function renderUploadProjects() {
  $('#upload-projects').replaceChildren(...state.projects.map((project) => {
    const pill = colorize(el('button', {
      type: 'button', className: 'upload-pill', disabled: locked(),
      click: () => { if (!locked() && uploads.project !== project.id) setUploadProject(project.id); },
    }, el('span', { className: 'pill-swatch', 'aria-hidden': 'true' }), project.name), project);
    pill.setAttribute('role', 'radio');
    pill.setAttribute('aria-checked', String(uploads.project === project.id));
    return pill;
  }));
}

function setUploadProject(id) {
  uploads.project = id;
  uploads.tags = [];
  uploads.links = [];
  renderUploadProjects();
  void loadUploadGroups(id);
}

function renderUploadSelection() {
  renderTagSelection($('#upload-tags'), uploads.groups, uploads.tags, (tags) => {
    if (!locked()) { uploads.tags = tags; renderUploadSelection(); }
  });
  $('#upload-links').replaceChildren(...uploads.links.map((item) => el('span', { className: 'link-chip' },
    el('span', { className: 'code' }, item.code), el('span', { className: 'link-chip-title' }, item.title || ''),
    button('×', () => {
      if (!locked()) {
        uploads.links = uploads.links.filter(({ id }) => id !== item.id);
        renderUploadSelection();
      }
    }, 'link-chip-remove', '移除待关联素材 ' + item.code),
  )));
  $('#pick-upload').disabled = !uploads.project || locked();
  renderUploadHeader();
}

async function loadUploadGroups(id) {
  const request = ++uploads.requested;
  uploads.groups = [];
  renderUploadSelection();
  try {
    const groups = await fetchGroups(id);
    if (request === uploads.requested && uploadDialog.open) {
      uploads.groups = groups;
      renderUploadSelection();
    }
  } catch (error) {
    if (request === uploads.requested) $('#upload-status').textContent = error.message;
  }
}

function renderQueueSummary() {
  const done = uploads.files.filter((entry) => entry.done).length;
  $('#queue-summary').textContent = uploads.files.length ? done + ' / ' + uploads.files.length + ' 已完成' : '';
}

function renderUploadQueue() {
  // 缩略图地址每个文件只建一次，移除或关闭表单时释放
  $('#queue').replaceChildren(...uploads.files.map((entry) => {
    const image = fileType(entry.file).startsWith('image/');
    if (image && !entry.preview) entry.preview = URL.createObjectURL(entry.file);
    entry.fill = el('span', { className: 'queue-fill' });
    entry.bar = el('span', { className: 'queue-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': entry.file.name + ' 上传进度' }, entry.fill);
    entry.status = el('span', { className: 'queue-status' }, '等待上传');
    entry.row = el('li', { className: 'queue-row' },
      el('span', { className: 'queue-thumb' + (image ? '' : ' is-video') }, image ? el('img', { src: entry.preview, alt: '' }) : null),
      el('span', { className: 'queue-main' },
        el('span', { className: 'queue-line' }, el('strong', { className: 'queue-name', title: entry.file.name }, entry.file.name), entry.status),
        entry.bar,
        el('small', {}, formatSize(entry.file.size))),
      button('×', () => {
        if (entry.preview) URL.revokeObjectURL(entry.preview);
        uploads.files = uploads.files.filter((value) => value !== entry);
        renderUploadQueue();
      }, 'queue-remove', '移除 ' + entry.file.name));
    return entry.row;
  }));
  renderQueueSummary();
}

function addUploadFiles(list) {
  if (locked()) return;
  const files = Array.from(list).filter((file) => fileType(file) !== 'application/octet-stream');
  if (!files.length) return;
  uploads.files.push(...files.map((file) => ({ file })));
  $('#drop-zone').classList.remove('has-error');
  $('#drop-error').hidden = true;
  renderUploadQueue();
}

function openUpload() {
  if (!state.projects.length) return editProject();
  Object.assign(uploads, { project: state.project || state.projects[0].id, files: [], links: [], tags: [...state.filters.values()], busy: false, finished: false });
  $('#files').value = '';
  $('#files').disabled = false;
  $('#upload-submit').textContent = '开始上传';
  $('#upload-submit').classList.remove('is-busy');
  $('#upload-status').textContent = '';
  $('#drop-zone').classList.remove('has-error');
  $('#drop-error').hidden = true;
  $('#upload-form').classList.remove('upload-locked');
  $('#upload-submit').disabled = false;
  renderUploadProjects();
  renderUploadQueue();
  uploadDialog.showModal();
  void loadUploadGroups(uploads.project);
}

$('#upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (uploads.busy) return;
  if (uploads.finished) return uploadDialog.close();
  if (!uploads.files.length) {
    $('#drop-zone').classList.add('has-error');
    $('#drop-error').hidden = false;
    $('#files').focus();
    return;
  }
  uploads.busy = true;
  $('#upload-form').classList.add('upload-locked');
  $('#upload-submit').textContent = '上传中…';
  $('#upload-submit').classList.add('is-busy');
  for (const control of [$('#files'), $('#upload-submit'), $('#pick-upload'), $('[data-close]', uploadDialog)]) control.disabled = true;
  renderUploadProjects();
  const entries = uploads.files.map((entry) => ({
    file: entry.file,
    update: (text, progress, failed) => {
      entry.status.textContent = text;
      entry.status.classList.toggle('error', Boolean(failed));
      entry.row.classList.toggle('is-failed', Boolean(failed));
      if (progress !== undefined) {
        entry.fill.style.width = progress + '%';
        entry.bar.setAttribute('aria-valuenow', String(progress));
      }
      if (progress === 100 && text.endsWith(' · 已完成')) {
        entry.done = true;
        entry.row.classList.add('is-done');
        renderQueueSummary();
      }
      if (progress === 100 && text.endsWith(' · 已完成')) state.fresh.add(text.split(' · ')[0]);
    },
  }));
  try {
    const { completed, failed } = await uploadFiles(uploads.project, entries, {
      tagIds: uploads.tags, linkIds: uploads.links.map(({ id }) => id),
    });
    uploads.finished = true;
    $('#upload-submit').textContent = '完成';
    $('#upload-submit').classList.remove('is-busy');
    $('#upload-status').textContent = '已完成 ' + completed + ' 个文件' + (failed ? '，失败 ' + failed + ' 个' : '');
    if (completed) {
      state.type = '';
      state.sort = 'new';
      $('#search').value = '';
      await refreshSummary();
      await chooseProject(uploads.project);
    }
  } catch (error) {
    $('#upload-status').textContent = error.message;
    $('#upload-submit').textContent = uploads.finished ? '完成' : '开始上传';
    $('#upload-submit').classList.remove('is-busy');
    if (!uploads.finished) $('#upload-form').classList.remove('upload-locked');
    for (const control of [$('#files'), $('#pick-upload')]) control.disabled = uploads.finished;
  } finally {
    uploads.busy = false;
    renderUploadProjects();
    $('#upload-submit').disabled = false;
    $('[data-close]', uploadDialog).disabled = false;
  }
});

$('#manage-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const save = $('#manage-save');
  save.disabled = true;
  try {
    await manageSave(new FormData(event.currentTarget));
    manageDialog.close();
  } catch (error) {
    showMessage($('#manage-error'), error.message);
  } finally {
    save.disabled = false;
  }
});

for (const dialog of [manageDialog, uploadDialog, detailDialog, pickerDialog]) {
  $('[data-close]', dialog).addEventListener('click', () => dialog.close());
}
uploadDialog.addEventListener('cancel', (event) => { if (uploads.busy) event.preventDefault(); });
uploadDialog.addEventListener('close', () => {
  for (const entry of uploads.files) if (entry.preview) URL.revokeObjectURL(entry.preview);
});
detailDialog.addEventListener('close', () => {
  if (detailDialog.open) return;
  detail = undefined;
  stopPreview();
});
pickerDialog.addEventListener('close', () => { if (!pickerDialog.open) picker = undefined; });

$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void refreshList(), 200);
});
$('#sort').addEventListener('click', () => {
  state.sort = state.sort === 'new' ? 'old' : 'new';
  renderFilters();
  void refreshList();
});
for (const view of ['grid', 'list']) {
  $('#view-' + view).addEventListener('click', () => {
    state.view = view;
    renderFilters();
    renderMaterials();
  });
}
$('#new-project').addEventListener('click', () => editProject());
$('#open-upload').addEventListener('click', openUpload);
$('#empty-upload').addEventListener('click', openUpload);
$('#files').addEventListener('change', (event) => {
  addUploadFiles(event.target.files);
  event.target.value = '';
});
const dropZone = $('#drop-zone');
for (const name of ['dragenter', 'dragover']) {
  dropZone.addEventListener(name, (event) => {
    event.preventDefault();
    if (!locked()) dropZone.classList.add('is-over');
  });
}
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('is-over'));
dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropZone.classList.remove('is-over');
  addUploadFiles(event.dataTransfer.files);
});
$('#pick-upload').addEventListener('click', () => void openPicker(uploads.project, uploads.links, (items) => {
  uploads.links = items;
  renderUploadSelection();
}));
$('#pick-detail').addEventListener('click', () => {
  const current = detail;
  if (current) void openPicker(current.item.projectId, current.links, (items) => void saveLinks(current, items), current.item.id);
});
$('#picker-search').addEventListener('input', () => { if (picker) renderPicker(); });
$('#picker-confirm').addEventListener('click', () => {
  const current = picker;
  if (!current) return;
  pickerDialog.close();
  current.save([...current.chosen.values()]);
});

await refreshSummary().then(() => chooseProject('')).catch(report);
