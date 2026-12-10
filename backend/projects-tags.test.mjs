import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createApp } from './server.mjs';

const origin = 'http://ads.test';
const originalProject = 'prj_4k9t2a';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD1sAAAAASUVORK5CYII=', 'base64');

async function fixture(t, seed) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ads-pool-test-'));
  if (seed) await seed(dataDir);
  const [account, password] = [12, 24].map((n) => randomBytes(n).toString('hex'));
  const server = createApp({ account, phrase: password, origin, dataDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password }),
  });
  assert.equal(login.status, 200);
  await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const request = (path, options = {}) => fetch(base + path, {
    ...options, headers: { Cookie: cookie, Origin: origin, ...options.headers },
  });
  const json = async (path, method, body, status = 200) => {
    const response = await request(path, {
      method, headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    return response.json();
  };
  const upload = async (name, bytes, type, projectId = originalProject, tags = []) => {
    const response = await request('/api/projects/' + projectId + '/materials?' + new URLSearchParams({
      filename: name, tagIds: tags.join(','),
    }), { method: 'POST', body: bytes, headers: { 'Content-Type': type } });
    assert.equal(response.status, 201);
    return response.json();
  };
  return { request, json, upload, dataDir };
}

test('项目、分组和标签可管理，标签筛选与手动关联按上传时间工作', async (t) => {
  const { json, upload } = await fixture(t);
  const { projects } = await json('/api/projects', 'GET');
  assert.equal(projects.length, 5);
  const project = await json('/api/projects', 'POST', { name: '试验项目', prefix: 'QA' }, 201);
  assert.equal((await json('/api/projects', 'POST', { name: '试验项目', prefix: 'QB' }, 409)).code, 'PROJECT_NAME_TAKEN');
  const base = '/api/projects/' + project.id;
  const [{ tags }] = (await json(base + '/tags', 'GET')).groups;
  const group = await json(base + '/tag-groups', 'POST', { name: '语言', single: true }, 201);
  const label = await json('/api/tag-groups/' + group.id + '/tags', 'POST', { name: '英语' }, 201);
  const second = await json('/api/tag-groups/' + group.id + '/tags', 'POST', { name: '西语' }, 201);
  const old = await upload('原素材.png', png, 'image/png', project.id, [tags[0].id]);
  const output = await upload('英语成片.png', png, 'image/png', project.id, [tags[1].id, label.id]);
  const asset = '/api/materials/' + output.id;
  assert.equal(output.code, 'QA-0002');
  assert.equal((await json(asset + '/tags', 'PUT', { tagIds: [label.id, second.id] }, 400)).code, 'TAG_GROUP_SINGLE');
  await json(asset + '/links', 'PUT', { materialIds: [old.id] });
  assert.deepEqual((await json('/api/materials/' + old.id + '/links', 'GET')).materials.map((item) => item.id), [output.id]);
  await json('/api/tags/' + label.id, 'PATCH', { name: '英文' });
  await json(base, 'PATCH', { name: '项目已改名' });
  const filters = new URLSearchParams({ projectId: project.id, type: 'image', tagIds: tags[1].id + ',' + label.id });
  const matches = (await json('/api/materials?' + filters, 'GET')).materials;
  assert.deepEqual(matches.map((item) => item.code), ['QA-0002']);
  assert.equal(matches[0].tags.find((tag) => tag.id === label.id).name, '英文');
  assert.equal(matches[0].kind, undefined);
  assert.equal(matches[0].linkCount, 1);
  const total = (await json('/api/stats', 'GET')).projects.find(({ projectId }) => projectId === project.id);
  assert.deepEqual(total, { projectId: project.id, total: 2, video: 0, image: 2 });
});

test('原图与小图可读取，视频预览支持 Range 且不写入下载记录', async (t) => {
  const { request, upload, dataDir } = await fixture(t);
  const image = await upload('原图.png', png, 'image/png');
  const picture = await request('/api/materials/' + image.id + '/preview');
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), png);
  const thumb = await request(image.thumbnailUrl);
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
  assert.ok((await thumb.arrayBuffer()).byteLength > 0);
  const bytes = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
  const video = await upload('播放.mp4', bytes, 'video/mp4');
  const path = '/api/materials/' + video.id + '/preview';
  const response = await request(path, { headers: { Range: 'bytes=2-5' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 2-5/' + bytes.length);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(2, 6));
  assert.equal((await request(path, { headers: { Range: 'bytes=500-' } })).status, 416);
  assert.equal((await request(path, { headers: { Cookie: '' } })).status, 401);
  assert.equal((await request('/api/projects/' + originalProject + '/raw-materials')).status, 404);
  const db = new DatabaseSync(join(dataDir, 'materials.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS total FROM downloads').get().total, 0); }
  finally { db.close(); }
});

test('迁移旧分类后保留编号、记录和流水号', async (t) => {
  const { json, upload } = await fixture(t, async (dataDir) => {
    const db = new DatabaseSync(join(dataDir, 'materials.sqlite'));
    try {
      db.exec(await readFile(new URL('./migrations/001-materials.sql', import.meta.url), 'utf8'));
      db.exec('PRAGMA user_version = 2');
      const insert = db.prepare('INSERT INTO materials VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      insert.run('mat_old_cut', 'AD-P0022', originalProject, 'cut', '默认目录', '旧成片', '旧成片.png', png.length, 'image/png',
        'storage/2026/12/c14bc8a1-59e8-4d73-8ece-3bdd4e6d472d.png', 'team', '2026-12-01T00:00:00.000Z');
      db.prepare('INSERT INTO material_counters VALUES (?, ?, ?)').run(originalProject, 'raw', 19);
      db.prepare('INSERT INTO downloads VALUES (?, ?, ?, ?, ?)').run(1, 'mat_old_cut', 'team', '2026-12-01T00:00:00.000Z', png.length);
    } finally { db.close(); }
  });
  const { materials } = await json('/api/materials', 'GET');
  assert.equal(materials[0].code, 'AD-P0022');
  assert.deepEqual(materials[0].tags.map(({ name }) => name), ['成片']);
  assert.equal((await upload('新素材.png', png, 'image/png')).code, 'AD-0020');
});

test('视频提供首帧 JPEG，并按需缓存可分段读取的 H.264 预览', async (t) => {
  const { request, upload, dataDir } = await fixture(t);
  const source = join(dataDir, 'hevc-source.mp4');
  await promisify(execFile)('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=12', '-t', '1',
    '-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error', '-tag:v', 'hvc1', source,
  ]);
  const bytes = await readFile(source);
  const video = await upload('HEVC.mp4', bytes, 'video/mp4');
  assert.ok(video.thumbnailUrl, '视频条目返回首帧封面地址');
  const cover = await request(video.thumbnailUrl);
  assert.equal(cover.status, 200);
  assert.equal(cover.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await cover.arrayBuffer()).subarray(0, 3), Buffer.from('ffd8ff', 'hex'));
  assert.equal((await request(video.thumbnailUrl, { headers: { Cookie: '' } })).status, 401);
  const path = '/api/materials/' + video.id + '/preview';
  const sourcePreview = await request(path);
  assert.deepEqual(Buffer.from(await sourcePreview.arrayBuffer()), bytes);

  const compatiblePath = path + '?format=compatible';
  const compatible = await request(compatiblePath);
  assert.equal(compatible.status, 200);
  const compatibleBytes = Buffer.from(await compatible.arrayBuffer());
  assert.ok(compatibleBytes.includes(Buffer.from('avc1')), '兼容版本使用 H.264');
  assert.notDeepEqual(compatibleBytes, bytes);
  const partial = await request(compatiblePath, { headers: { Range: 'bytes=0-39' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('etag'), compatible.headers.get('etag'));
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), compatibleBytes.subarray(0, 40));
  const browserPreview = await request(path + '?format=browser');
  assert.deepEqual(Buffer.from(await browserPreview.arrayBuffer()), compatibleBytes);
});
