import { randomUUID } from 'node:crypto';
import { HttpError } from './http-error.mjs';
import { transaction } from './material-db.mjs';

const palette = [
  ['#B8C6FF', '#8FB0FF'], ['#D2BEFF', '#F0B2DC'], ['#A4E8D6', '#8FCBF2'],
  ['#FFD0A6', '#F6A8A0'], ['#E2F09C', '#A6DFB6'], ['#9DEBFF', '#B9A6FF'],
];
const defaultNames = ['素材', '成片', '封面'];
const uuid = (prefix) => prefix + randomUUID();
const fail = (status, code, message) => { throw new HttpError(status, code, message); };
const required = (row, code, message) => row || fail(404, code, message);
const columns = `
  m.id, m.code, m.project_id AS projectId, m.folder, m.title, m.original_name AS originalName,
  m.size, m.mime_type AS mimeType, m.uploaded_by AS uploadedBy, m.uploaded_at AS uploadedAt,
  (SELECT count(*) FROM material_links WHERE material_a = m.id OR material_b = m.id) AS linkCount,
  (SELECT json_group_array(json_object('id', t.id, 'name', t.name, 'groupId', t.group_id))
    FROM material_tags mt JOIN tags t ON t.id = mt.tag_id JOIN tag_groups g ON t.group_id = g.id
    WHERE mt.material_id = m.id ORDER BY g.sort_order, t.sort_order) AS tags
`;

function material(row) {
  const mediaType = row.mimeType.startsWith('image/') ? 'image' : 'video';
  return {
    ...row, mediaType, tags: JSON.parse(row.tags),
    thumbnailUrl: mediaType === 'image' ? '/api/materials/' + row.id + '/thumbnail' : null,
  };
}

function validName(value, code, message) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || [...name].length > 80 || /\p{Cc}/u.test(name)) fail(400, code, message);
  return name;
}

function ids(value, code, message) {
  if (!Array.isArray(value) || value.length > 100 ||
      value.some((item) => typeof item !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(item))) {
    fail(400, code, message);
  }
  return [...new Set(value)];
}

function defaultTags(db, projectId, user, date) {
  const groupId = uuid('grp_');
  db.prepare('INSERT INTO tag_groups VALUES (?, ?, ?, 1, 0, ?, ?)').run(groupId, projectId, '类型', user, date);
  const insert = db.prepare('INSERT INTO tags VALUES (?, ?, ?, ?, ?, ?, ?)');
  return defaultNames.map((name, order) => {
    const id = uuid('tag_');
    insert.run(id, projectId, groupId, name, order, user, date);
    return id;
  });
}

export function seedCatalog(db, projects) {
  const insert = db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const attach = db.prepare('INSERT INTO material_tags SELECT id, ? FROM materials WHERE project_id = ? AND kind = ?');
  const date = new Date().toISOString();
  projects.forEach(({ id, name, prefix, color }, index) => {
    insert.run(id, name, prefix, ...color, index, 'system', date);
    const tags = defaultTags(db, id, 'system', date);
    ['raw', 'cut', 'cover'].forEach((kind, order) => attach.run(tags[order], id, kind));
  });
}

export function createCatalog(db, now) {
  const date = () => new Date(now()).toISOString();
  const info = ({ id, name, prefix, color_from, color_to }) => ({ id, name, prefix, color: [color_from, color_to] });
  const project = (id) => required(db.prepare('SELECT * FROM projects WHERE id = ?').get(id), 'PROJECT_NOT_FOUND', '项目不存在');
  const group = (id) => required(db.prepare('SELECT * FROM tag_groups WHERE id = ?').get(id), 'TAG_GROUP_NOT_FOUND', '分组不存在');
  const tag = (id) => required(db.prepare('SELECT * FROM tags WHERE id = ?').get(id), 'TAG_NOT_FOUND', '标签不存在');
  const asset = (id) => required(db.prepare('SELECT id, project_id FROM materials WHERE id = ?').get(id), 'MATERIAL_NOT_FOUND', '素材不存在');
  const row = (id) => material(db.prepare(`SELECT ${columns} FROM materials m WHERE m.id = ?`).get(id));
  const byId = (id) => {
    const record = required(db.prepare(`
      SELECT id, code, title, size, mime_type AS mimeType, storage_path AS storagePath
      FROM materials WHERE id = ?
    `).get(id), 'MATERIAL_NOT_FOUND', '素材不存在');
    return record;
  };

  function createProject(body, user) {
    const name = validName(body.name, 'PROJECT_NAME_REQUIRED', '请填写有效的项目名称');
    const prefix = body.prefix;
    if (typeof prefix !== 'string' || !/^[A-Z]{2,4}$/.test(prefix)) fail(400, 'PROJECT_PREFIX_INVALID', '前缀为 2～4 个大写字母');
    return transaction(db, () => {
      uniqueProjectName(name);
      if (db.prepare('SELECT 1 FROM projects WHERE prefix = ?').get(prefix)) fail(409, 'PROJECT_PREFIX_TAKEN', '编号前缀已被使用');
      const id = uuid('prj_');
      const { order } = db.prepare('SELECT coalesce(max(sort_order) + 1, 0) AS "order" FROM projects').get();
      const color = palette[order % palette.length];
      const createdAt = date();
      db.prepare('INSERT INTO projects VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, name, prefix, ...color, order, user, createdAt);
      defaultTags(db, id, user, createdAt);
      return info(project(id));
    });
  }

  function uniqueProjectName(name, id = '') {
    if (db.prepare('SELECT 1 FROM projects WHERE name = ? AND id <> ?').get(name, id)) fail(409, 'PROJECT_NAME_TAKEN', '已有同名项目');
  }

  function renameProject(id, body) {
    project(id);
    if (Object.hasOwn(body, 'prefix')) fail(400, 'PROJECT_PREFIX_IMMUTABLE', '项目编号前缀不可修改');
    const name = validName(body.name, 'PROJECT_NAME_REQUIRED', '请填写有效的项目名称');
    uniqueProjectName(name, id);
    db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, id);
    return info(project(id));
  }

  function tagsFor(projectId) {
    project(projectId);
    const groups = db.prepare('SELECT id, name, single FROM tag_groups WHERE project_id = ? ORDER BY sort_order').all(projectId);
    const tags = db.prepare(`
      SELECT t.id, t.name, t.group_id, count(mt.material_id) AS count
      FROM tags t LEFT JOIN material_tags mt ON t.id = mt.tag_id
      WHERE t.project_id = ? GROUP BY t.id ORDER BY t.sort_order
    `).all(projectId);
    return groups.map(({ id, name, single }) => ({
      id, name, single: Boolean(single),
      tags: tags.filter((t) => t.group_id === id).map(({ id: tagId, name: label, count }) => ({
        id: tagId, name: label, count,
      })),
    }));
  }

  function saveGroup(projectId, body, user, id) {
    project(projectId);
    const name = validName(body.name, 'TAG_GROUP_NAME_REQUIRED', '请填写有效的分组名称');
    if (db.prepare('SELECT 1 FROM tag_groups WHERE project_id = ? AND name = ? AND id <> ?').get(projectId, name, id ?? '')) {
      fail(409, 'TAG_GROUP_NAME_TAKEN', '本项目已有同名分组');
    }
    if (id) {
      if (Object.hasOwn(body, 'single')) fail(400, 'TAG_GROUP_MODE_IMMUTABLE', '分组的单选或多选类型不可修改');
      db.prepare('UPDATE tag_groups SET name = ? WHERE id = ?').run(name, id);
    } else {
      if (typeof body.single !== 'boolean') fail(400, 'TAG_GROUP_MODE_INVALID', '请选择单选或多选');
      id = uuid('grp_');
      db.prepare(`
        INSERT INTO tag_groups SELECT ?, ?, ?, ?, coalesce(max(sort_order) + 1, 0), ?, ?
        FROM tag_groups WHERE project_id = ?
      `).run(id, projectId, name, Number(body.single), user, date(), projectId);
    }
    return tagsFor(projectId).find((entry) => entry.id === id);
  }

  function saveTag(groupId, body, user, id) {
    const { project_id: projectId } = group(groupId);
    const name = validName(body.name, 'TAG_NAME_REQUIRED', '请填写有效的标签名称');
    if (db.prepare('SELECT 1 FROM tags WHERE project_id = ? AND name = ? AND id <> ?').get(projectId, name, id ?? '')) {
      fail(409, 'TAG_NAME_TAKEN', '本项目已有同名标签');
    }
    if (id) {
      db.prepare('UPDATE tags SET name = ? WHERE id = ?').run(name, id);
    } else {
      id = uuid('tag_');
      db.prepare(`
        INSERT INTO tags SELECT ?, ?, ?, ?, coalesce(max(sort_order) + 1, 0), ?, ?
        FROM tags WHERE group_id = ?
      `).run(id, projectId, groupId, name, user, date(), groupId);
    }
    return { id, name, groupId };
  }

  function checkedTags(projectId, values, forFilter = false) {
    const tagIds = ids(values, 'TAG_IDS_INVALID', '标签格式无效');
    const groups = new Set();
    const lookup = db.prepare('SELECT tags.project_id, tags.group_id, g.single FROM tags JOIN tag_groups g ON g.id = tags.group_id WHERE tags.id = ?');
    for (const id of tagIds) {
      const entry = required(lookup.get(id), 'TAG_NOT_FOUND', '标签不存在');
      if (entry.project_id !== projectId) fail(400, 'TAG_NOT_IN_PROJECT', '标签不属于该项目');
      if ((entry.single || forFilter) && groups.has(entry.group_id)) fail(400, 'TAG_GROUP_SINGLE', '该分组只能选一个标签');
      groups.add(entry.group_id);
    }
    return tagIds;
  }

  function checkedLinks(projectId, values, self) {
    const linked = ids(values, 'LINK_IDS_INVALID', '关联素材格式无效');
    for (const id of linked) {
      if (id === self) fail(400, 'LINK_SELF', '不能关联素材自己');
      if (asset(id).project_id !== projectId) fail(400, 'LINK_NOT_IN_PROJECT', '只能关联同一项目的素材');
    }
    return linked;
  }

  function applyTags(id, tagIds) {
    const insert = db.prepare('INSERT INTO material_tags VALUES (?, ?)');
    for (const tagId of tagIds) insert.run(id, tagId);
  }

  function applyLinks(id, linkIds, user) {
    const insert = db.prepare('INSERT INTO material_links VALUES (?, ?, ?, ?)');
    const createdAt = date();
    for (const other of linkIds) insert.run(...[id, other].sort(), user, createdAt);
  }

  function updateTags(id, values) {
    const tagIds = checkedTags(asset(id).project_id, values);
    transaction(db, () => {
      db.prepare('DELETE FROM material_tags WHERE material_id = ?').run(id);
      applyTags(id, tagIds);
    });
    return row(id);
  }

  function links(id) {
    asset(id);
    return db.prepare(`SELECT ${columns} FROM materials m WHERE id IN (
      SELECT material_b FROM material_links WHERE material_a = ?
      UNION ALL SELECT material_a FROM material_links WHERE material_b = ?
    ) ORDER BY m.uploaded_at DESC, m.rowid DESC`).all(id, id).map(material);
  }

  function updateLinks(id, values, user) {
    const linked = checkedLinks(asset(id).project_id, values, id);
    transaction(db, () => {
      const existing = links(id).map((item) => item.id);
      const remove = db.prepare('DELETE FROM material_links WHERE material_a = ? AND material_b = ?');
      for (const other of existing) if (!linked.includes(other)) remove.run(...[id, other].sort());
      applyLinks(id, linked.filter((other) => !existing.includes(other)), user);
    });
    return links(id);
  }

  function list(params) {
    const projectId = params.get('projectId');
    const type = params.get('type');
    const sort = params.get('sort') ?? 'new';
    const keyword = (params.get('keyword') ?? '').trim().slice(0, 255).toLowerCase();
    const requested = params.get('tagIds')?.split(',').filter(Boolean) ?? [];
    if (projectId) project(projectId);
    if (type !== null && !['image', 'video'].includes(type)) fail(400, 'MATERIAL_TYPE_INVALID', '素材类型无效');
    if (!['new', 'old'].includes(sort)) fail(400, 'SORT_INVALID', '排序方式无效');
    if (requested.length && !projectId) fail(400, 'TAG_FILTER_NEEDS_PROJECT', '按标签筛选时必须指定项目');
    const tagIds = checkedTags(projectId, requested, true);
    const rules = [];
    const values = [];
    if (projectId) { rules.push('m.project_id = ?'); values.push(projectId); }
    if (type) { rules.push('m.mime_type LIKE ?'); values.push(type + '/%'); }
    if (keyword) { rules.push('(instr(lower(m.title), ?) OR instr(lower(m.code), ?))'); values.push(keyword, keyword); }
    for (const tagId of tagIds) {
      rules.push('EXISTS (SELECT 1 FROM material_tags WHERE material_id = m.id AND tag_id = ?)');
      values.push(tagId);
    }
    const direction = sort === 'new' ? 'DESC' : 'ASC';
    return db.prepare(`SELECT ${columns} FROM materials m ${rules.length ? 'WHERE ' + rules.join(' AND ') : ''}
      ORDER BY m.uploaded_at ${direction}, m.rowid ${direction}`).all(...values).map(material);
  }

  function stats(months) {
    const month = months[0] ?? new Date(now() + 28_800_000).toISOString().slice(0, 7);
    if (months.length > 1 || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail(400, 'MONTH_INVALID', '月份格式无效，请使用 YYYY-MM');
    const aggregate = `count(*) FILTER (WHERE m.mime_type LIKE 'video/%') AS video,
      count(*) FILTER (WHERE m.mime_type LIKE 'image/%') AS image`;
    const projects = db.prepare(`
      SELECT p.id AS projectId, count(m.id) AS total, ${aggregate}
      FROM projects p LEFT JOIN materials m ON m.project_id = p.id GROUP BY p.id ORDER BY p.sort_order
    `).all();
    const days = db.prepare(`
      SELECT date(m.uploaded_at, '+8 hours') AS date, m.project_id AS projectId, ${aggregate}
      FROM materials m WHERE date(m.uploaded_at, '+8 hours') LIKE ? GROUP BY date, m.project_id ORDER BY date, m.project_id
    `).all(month + '-%');
    return { month, projects, days };
  }

  return {
    project, byId, row, list, stats, links, updateLinks, updateTags, checkedTags, checkedLinks, applyTags, applyLinks,
    projects: () => db.prepare('SELECT * FROM projects ORDER BY sort_order').all().map(info),
    createProject, renameProject, tagsFor,
    createGroup: (id, body, user) => saveGroup(id, body, user),
    renameGroup: (id, body, user) => saveGroup(group(id).project_id, body, user, id),
    createTag: (id, body, user) => saveTag(id, body, user),
    renameTag: (id, body, user) => saveTag(tag(id).group_id, body, user, id),
  };
}
