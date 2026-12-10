import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './server.mjs';

const ad = 'prj_4k9t2a';
const cj = 'prj_7m3x8c';
const origin = 'http://ads.test';
const video = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
const listPath = (project) => `/api/projects/${project}/raw-materials`;
const uploadPath = (project, name) => `${listPath(project)}?filename=${encodeURIComponent(name)}`;
const downloadPath = (id) => `/api/raw-materials/${id}/download`;
const serversByTest = new WeakMap();

async function dataFolder(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ads-video-test-'));
  serversByTest.set(t, []);
  t.after(async () => {
    for (const close of serversByTest.get(t)) await close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return dataDir;
}

async function startApp(t, dataDir, uploadMaxBytes = 128, now = Date.now, uploadScheduling) {
  const [account, password] = [12, 24].map((size) => randomBytes(size).toString('hex'));
  const server = createApp({ account, phrase: password, origin, dataDir, uploadMaxBytes, now, uploadScheduling });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => server.listening && new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  serversByTest.get(t).push(close);

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, password, remember: true }),
  });
  assert.equal(login.status, 200);
  await login.arrayBuffer();
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const get = (path, authenticated = true) => fetch(base + path, {
    redirect: 'manual', headers: authenticated ? { Cookie: cookie } : {},
  });
  const upload = (project = ad, name = '夏季 素材.mp4', body = video, headers = {}, category = 'raw-materials') => fetch(
    base + uploadPath(project, name).replace('/raw-materials?', `/${category}?`), {
      method: 'POST', body,
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'video/mp4', ...headers },
    },
  );
  const batch = (files) => fetch(`${base}${listPath(ad)}/upload-batches`, {
    method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ files }),
  });
  const putFile = (id, body = video) => fetch(`${base}/api/upload-jobs/${id}/file`, {
    method: 'PUT', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'video/mp4' }, body,
  });
  return { base, close, cookie, get, upload, batch, putFile };
}

test('同一项目的三类素材独立上传、编号、查询和下载', async (t) => {
  const dataDir = await dataFolder(t);
  const { get, upload } = await startApp(t, dataDir);
  const image = Buffer.from('89504e470d0a1a0a', 'hex');
  const png = { 'Content-Type': 'image/png' };
  const responses = await Promise.all([
    upload(),
    upload(ad, '成片.mp4', video, {}, 'cuts'),
    upload(ad, '封面.png', image, png, 'covers'),
  ]);
  const [raw, cut, cover] = await Promise.all(responses.map(uploaded));
  assert.deepEqual([raw.code, cut.code, cover.code], ['AD-0001', 'AD-P0001', 'AD-C0001']);
  assert.deepEqual([raw.kind, cut.kind, cover.kind], ['raw', 'cut', 'cover']);
  const rejected = await upload(ad, '视频封面.mp4', video, {}, 'covers');
  assert.equal(rejected.status, 415);
  assert.deepEqual(await rejected.json(), { code: 'FILE_TYPE_NOT_ALLOWED', message: '只支持 JPG、PNG、WEBP' });
  const cover2 = await uploaded(upload(ad, '封面2.png', image, png, 'covers'));
  assert.equal(cover2.code, 'AD-C0002');
  for (const [category, items, body] of [
    ['raw-materials', [raw], video], ['cuts', [cut], video], ['covers', [cover2, cover], image],
  ]) {
    const { materials } = await (await get(`/api/projects/${ad}/${category}`)).json();
    assert.deepEqual(materials, items);
    const rows = queryDb(dataDir, 'SELECT id FROM materials WHERE kind = ?', items[0].kind);
    assert.deepEqual(rows.map(({ id }) => id).sort(), items.map(({ id }) => id).sort());
    for (const item of items) {
      const download = await get(`/api/${category}/${item.id}/download`);
      assert.equal(download.status, 200);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), body);
    }
  }
  assert.equal((await get(`/api/cuts/${raw.id}/download`)).status, 404);
  assert.equal((await get(`/api/covers/${cover.id}/download`, false)).status, 401);
  assert.deepEqual(queryDb(dataDir, 'SELECT kind, last_number FROM material_counters WHERE project_id = ? ORDER BY kind', ad),
    [{ kind: 'cover', last_number: 2 }, { kind: 'cut', last_number: 1 }, { kind: 'raw', last_number: 1 }]);
});

test('各分类按北京时间统计跨日、跨月和项目范围', async (t) => {
  let time = Date.parse('2026-11-30T15:59:59.999Z');
  const { get, upload } = await startApp(t, await dataFolder(t), undefined, () => time);
  const stats = (category, suffix = '', project = ad, authenticated = true) =>
    get(`/api/projects/${project}/${category}/stats${suffix}`, authenticated);
  await uploaded(upload());
  time += 1;
  await uploaded(upload());
  time = Date.parse('2026-12-01T16:00:00Z');
  await uploaded(upload());
  await uploaded(upload());
  await uploaded(upload(cj));
  await uploaded(upload(ad, '成片.mp4', video, {}, 'cuts'));
  assert.deepEqual(await (await stats('raw-materials')).json(), {
    total: 4, month: '2026-12', days: [{ date: '2026-12-01', count: 1 }, { date: '2026-12-02', count: 2 }],
  });
  assert.deepEqual(await (await stats('raw-materials', '?month=2026-11')).json(), {
    total: 4, month: '2026-11', days: [{ date: '2026-11-30', count: 1 }],
  });
  assert.deepEqual(await (await stats('cuts')).json(),
    { total: 1, month: '2026-12', days: [{ date: '2026-12-02', count: 1 }] });
  assert.deepEqual(await (await stats('covers')).json(), { total: 0, month: '2026-12', days: [] });
  assert.equal((await stats('raw-materials', '?month=2026-13')).status, 400);
  assert.equal((await stats('cuts', '?month=2026-12&month=2026-11')).status, 400);
  assert.equal((await stats('cuts', '', ad, false)).status, 401);
  assert.equal((await stats('covers', '', 'missing')).status, 404);
});

async function uploaded(response) {
  const result = await response;
  assert.equal(result.status, 201);
  return result.json();
}

function queryDb(dataDir, sql, ...values) {
  const db = new DatabaseSync(join(dataDir, 'materials.sqlite'), { readOnly: true });
  try {
    return db.prepare(sql).all(...values).map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test('成功上传和完成下载分别写入 SQLite', async (t) => {
  const dataDir = await dataFolder(t);
  const { upload, get } = await startApp(t, dataDir);
  const record = await uploaded(upload());
  assert.deepEqual(queryDb(dataDir, 'SELECT id, code, kind FROM materials'), [
    { id: record.id, code: 'AD-0001', kind: 'raw' },
  ]);
  for (let index = 0; index < 2; index += 1) {
    const response = await get(downloadPath(record.id));
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  assert.equal((await get(downloadPath('missing'))).status, 404);
  assert.equal((await get(downloadPath(record.id), false)).status, 401);
  assert.deepEqual(queryDb(dataDir, 'SELECT material_id, downloaded_by FROM downloads ORDER BY id'), [
    { material_id: record.id, downloaded_by: 'team' },
    { material_id: record.id, downloaded_by: 'team' },
  ]);
});

test('项目通用上传、登记和下载，下载内容与原文件一致', async (t) => {
  const dataDir = await dataFolder(t);
  const { get, upload } = await startApp(t, dataDir);
  const projectsResponse = await get('/api/projects');
  assert.equal(projectsResponse.status, 200);
  const { projects } = await projectsResponse.json();
  assert.deepEqual(projects.map(({ prefix }) => prefix), ['AD', 'CJ', 'HL', 'OL', 'TK']);
  assert.equal(projects[1].name, '超交&顶点');
  const first = await uploaded(upload());
  const second = await uploaded(upload(ad, '第二个.MP4'));
  const otherProject = await uploaded(upload(cj));
  assert.deepEqual([first.code, second.code, otherProject.code], ['AD-0001', 'AD-0002', 'CJ-0001']);
  assert.equal(first.title, '夏季 素材');
  assert.equal(first.originalName, '夏季 素材.mp4');
  assert.equal(first.kind, 'raw');
  assert.equal(first.folder, '默认目录');
  assert.equal(first.uploadedBy, 'team');
  assert.equal(first.size, video.length);
  assert.equal('storagePath' in first, false);
  const { materials } = await (await get(listPath(ad))).json();
  assert.deepEqual(materials, [second, first]);
  const records = queryDb(dataDir, 'SELECT id, storage_path AS storagePath FROM materials ORDER BY rowid');
  const [record] = records;
  assert.equal(records.length, 3);
  assert.match(record.storagePath, /^storage\/\d{4}\/\d{2}\/[0-9a-f-]+\.mp4$/);
  assert.deepEqual(await readFile(join(dataDir, record.storagePath)), video);

  const download = await get(downloadPath(first.id));
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'video/mp4');
  assert.equal(download.headers.get('content-length'), String(video.length));
  assert.ok(download.headers.get('content-disposition').includes("filename*=UTF-8''AD-0001_" +
    encodeURIComponent('夏季 素材.mp4')));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), video);
  await rm(join(dataDir, record.storagePath));
  assert.equal((await get(downloadPath(first.id))).status, 404);
});

test('并发编号连续，重启后可查询下载，项目改名不影响归属', async (t) => {
  const dataDir = await dataFolder(t);
  const original = await startApp(t, dataDir);
  const records = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    uploaded(original.upload(ad, `素材-${index}.mp4`))));
  assert.deepEqual(records.map(({ code }) => code).sort(),
    ['AD-0001', 'AD-0002', 'AD-0003', 'AD-0004', 'AD-0005', 'AD-0006']);
  await original.close();
  const projectFile = join(dataDir, 'projects.json');
  const projects = JSON.parse(await readFile(projectFile, 'utf8'));
  projects[0].name = '改名后的广告项目';
  await writeFile(projectFile, JSON.stringify(projects));
  const restarted = await startApp(t, dataDir);
  assert.equal((await (await restarted.get('/api/projects')).json()).projects[0].name, projects[0].name);
  const result = await (await restarted.get(listPath(ad))).json();
  assert.deepEqual(result.materials.map(({ code }) => code).sort(), records.map(({ code }) => code).sort());
  assert.deepEqual(Buffer.from(await (await restarted.get(downloadPath(records[0].id))).arrayBuffer()), video);
  assert.equal((await uploaded(restarted.upload())).code, 'AD-0007');
});

test('校验登录、来源、项目、文件名、类型和大小', async (t) => {
  const { base, cookie, get, upload } = await startApp(t, await dataFolder(t));
  assert.equal((await get('/upload', false)).headers.get('location'), '/login');
  assert.equal((await get('/upload')).status, 200);
  for (const path of ['/api/projects', listPath(ad), downloadPath('mat_不存在')]) {
    assert.equal((await get(path, false)).status, 401);
  }
  assert.equal((await get(downloadPath('mat_不存在'))).status, 404);
  const headers = { Cookie: cookie, Origin: origin, 'Content-Type': 'video/mp4' };
  async function check(response, status, code) {
    const result = await response;
    assert.equal(result.status, status);
    assert.equal((await result.json()).code, code);
  }
  await check(upload(ad, undefined, video, { Cookie: '' }), 401, 'UNAUTHENTICATED');
  await check(upload(ad, undefined, video, { Origin: 'https://outside.test' }), 403, 'ORIGIN_NOT_ALLOWED');
  await check(upload('missing'), 404, 'PROJECT_NOT_FOUND');
  await check(get(listPath('missing')), 404, 'PROJECT_NOT_FOUND');
  await check(upload(ad, '../素材.mp4'), 400, 'FILENAME_INVALID');
  await check(upload(ad, '素材\u0000.mp4'), 400, 'FILENAME_INVALID');
  await check(upload(ad, '文字.txt'), 415, 'FILE_TYPE_NOT_ALLOWED');
  await check(upload(ad, '图片.jpg', video), 415, 'FILE_TYPE_NOT_ALLOWED');
  await check(upload(ad, undefined, Buffer.alloc(0)), 400, 'FILE_EMPTY');
  await check(upload(ad, undefined, Buffer.alloc(129)), 413, 'FILE_TOO_LARGE');
  await check(fetch(base + uploadPath(ad, '素材.mp4'), {
    method: 'POST', headers, body: new ReadableStream({ start(controller) {
      controller.enqueue(video);
      controller.close();
    } }), duplex: 'half',
  }), 411, 'LENGTH_REQUIRED');
  assert.equal((await uploaded(upload())).code, 'AD-0001');
});

test('断开的上传清除临时文件，下一次上传沿用首个编号', async (t) => {
  const dataDir = await dataFolder(t);
  const { base, cookie, get, upload } = await startApp(t, dataDir);
  assert.equal((await get('/api/projects')).status, 200);
  const tempDir = join(dataDir, 'storage', 'tmp');
  const client = httpRequest(base + uploadPath(ad, '失败.mp4'), {
    method: 'POST', headers: {
      Cookie: cookie, Origin: origin, 'Content-Type': 'video/mp4', 'Content-Length': 100,
    },
  });
  client.on('error', (error) => { assert.equal(error.code, 'ECONNRESET'); });
  t.after(() => client.destroy());
  client.write(video);
  async function waitForTempFiles(count) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await readdir(tempDir)).length === count) return;
      await sleep(10);
    }
    assert.fail(`临时目录应有 ${count} 个文件`);
  }
  await waitForTempFiles(1);
  client.destroy();
  await waitForTempFiles(0);
  assert.deepEqual(await (await get(listPath(ad))).json(), { materials: [] });
  assert.equal((await uploaded(upload())).code, 'AD-0001');
});

test('重启保留已提交文件并清理未登记文件和未完成任务', async (t) => {
  const dataDir = await dataFolder(t);
  const original = await startApp(t, dataDir);
  const record = await uploaded(original.upload());
  const [committed] = queryDb(dataDir, 'SELECT id, storage_path AS storagePath FROM materials');
  const waiting = await (await original.batch([
    { filename: '等待.mp4', size: video.length, mimeType: 'video/mp4' },
  ])).json();
  await original.close();

  const journalFile = join(dataDir, '.sqlite-upload.json');
  await writeFile(journalFile, JSON.stringify(committed));
  const restarted = await startApp(t, dataDir);
  assert.equal((await (await restarted.get(listPath(ad))).json()).materials[0].code, 'AD-0001');
  assert.deepEqual(Buffer.from(await (await restarted.get(downloadPath(record.id))).arrayBuffer()), video);
  assert.equal((await (await restarted.get(`/api/upload-batches/${waiting.batchId}`)).json()).jobs[0].status, 'failed');
  await assert.rejects(readFile(journalFile), { code: 'ENOENT' });
  await restarted.close();

  const interrupted = {
    id: 'mat_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    storagePath: committed.storagePath.replace(/[^/]+$/, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.mp4'),
  };
  const abandoned = join(dataDir, interrupted.storagePath);
  await writeFile(abandoned, video);
  await writeFile(journalFile, JSON.stringify(interrupted));
  const recovered = await startApp(t, dataDir);
  const { materials } = await (await recovered.get(listPath(ad))).json();
  assert.deepEqual(materials.map(({ code }) => code), ['AD-0001']);
  await assert.rejects(readFile(abandoned), { code: 'ENOENT' });
  assert.equal((await uploaded(recovered.upload())).code, 'AD-0002');
});

test('SQLite 导入已有素材、保留编号且重启不会重复导入', async (t) => {
  const dataDir = await dataFolder(t);
  const record = {
    id: 'mat_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    code: 'AD-0001', projectId: ad, kind: 'raw', folder: '默认目录',
    title: '旧素材', originalName: '旧素材.mp4', size: video.length, mimeType: 'video/mp4',
    storagePath: 'storage/2026/12/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.mp4',
    uploadedBy: 'team', uploadedAt: '2026-12-09T10:00:00.000Z',
  };
  const originalFile = join(dataDir, record.storagePath);
  await mkdir(dirname(originalFile), { recursive: true });
  await writeFile(originalFile, video);
  const legacyFile = join(dataDir, 'materials.jsonl');
  const source = JSON.stringify(record) + '\n';
  await writeFile(legacyFile, source);
  await writeFile(join(dataDir, 'counters.json'), JSON.stringify({ [ad]: 7 }));
  const updated = await startApp(t, dataDir);
  const { materials } = await (await updated.get(listPath(ad))).json();
  const { storagePath, ...publicRecord } = record;
  assert.deepEqual(materials, [publicRecord]);
  assert.deepEqual(Buffer.from(await (await updated.get(downloadPath(record.id))).arrayBuffer()), video);
  assert.equal((await uploaded(updated.upload())).code, 'AD-0008');
  assert.equal((await uploaded(updated.upload(ad, '成片.mp4', video, {}, 'cuts'))).code, 'AD-P0001');
  await updated.close();
  const restarted = await startApp(t, dataDir);
  assert.equal((await (await restarted.get(listPath(ad))).json()).materials.length, 2);
  assert.equal(await readFile(legacyFile, 'utf8'), source);
});

test('批次先记录全部任务，跨批次轮流使用三个上传名额', async (t) => {
  const dataDir = await dataFolder(t);
  const { batch, get, putFile } = await startApp(t, dataDir);
  const files = ['一.mp4', '二.mp4', '三.mp4', '四.mp4', '五.txt'].map((filename) =>
    ({ filename, size: video.length, mimeType: 'video/mp4' }));
  const response = await batch(files);
  assert.equal(response.status, 201);
  const first = await response.json();
  assert.deepEqual(first.jobs.map(({ status }) => status), ['ready', 'ready', 'ready', 'queued', 'failed']);
  const second = await (await batch([files[0]])).json();
  assert.equal(second.jobs[0].status, 'queued');
  const [one, two, , four] = first.jobs;
  assert.equal((await putFile(four.id)).status, 409);
  assert.equal((await get(`/api/upload-batches/${first.batchId}`, false)).status, 401);
  assert.equal((await uploaded(putFile(one.id))).code, 'AD-0001');
  assert.equal((await putFile(one.id)).status, 409);
  assert.equal((await (await get(`/api/upload-batches/${first.batchId}`)).json()).jobs[3].status, 'queued');
  assert.equal((await (await get(`/api/upload-batches/${second.batchId}`)).json()).jobs[0].status, 'ready');
  assert.equal((await putFile(two.id, Buffer.alloc(video.length + 1))).status, 400);
  assert.equal((await (await get(`/api/upload-batches/${first.batchId}`)).json()).jobs[3].status, 'ready');
  assert.equal((await uploaded(putFile(four.id))).code, 'AD-0002');
  assert.deepEqual(queryDb(dataDir, 'SELECT status, material_id IS NOT NULL AS registered FROM upload_jobs ORDER BY rowid'),
    [{ status: 'completed', registered: 1 }, { status: 'failed', registered: 0 }, { status: 'ready', registered: 0 },
      { status: 'completed', registered: 1 }, { status: 'failed', registered: 0 }, { status: 'ready', registered: 0 }]);
});

test('大文件正在传输时小文件可以先完成，新批次也能获得大文件名额', async (t) => {
  const dataDir = await dataFolder(t);
  const large = Buffer.concat([video, Buffer.from([0])]);
  const { base, cookie, batch, get, putFile, upload } = await startApp(t, dataDir, 128, Date.now, {
    concurrency: 2,
    largeConcurrency: 1,
    largeFileBytes: large.length,
  });
  const newFile = (filename) => ({ filename, size: large.length, mimeType: 'video/mp4' });
  const first = await (await batch([newFile('大文件甲.mp4'), newFile('大文件乙.mp4')])).json();
  assert.deepEqual(first.jobs.map(({ status }) => status), ['ready', 'queued']);
  const second = await (await batch([newFile('另一批.mp4')])).json();
  assert.equal(second.jobs[0].status, 'queued');

  const client = httpRequest(base + `/api/upload-jobs/${first.jobs[0].id}/file`, {
    method: 'PUT', headers: {
      Cookie: cookie, Origin: origin, 'Content-Type': 'video/mp4', 'Content-Length': large.length,
    },
  });
  const completion = once(client, 'response');
  void completion.catch(() => {});
  client.write(video);
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (queryDb(dataDir, 'SELECT status FROM upload_jobs WHERE id = ?', first.jobs[0].id)[0].status === 'uploading') break;
      await sleep(10);
    }
    assert.equal(queryDb(dataDir, 'SELECT status FROM upload_jobs WHERE id = ?', first.jobs[0].id)[0].status, 'uploading');
    assert.equal((await uploaded(upload(ad, '单条小文件.mp4'))).code, 'AD-0001');
    assert.equal((await putFile(second.jobs[0].id, large)).status, 409);
    client.end(large.subarray(video.length));
    const [response] = await completion;
    response.resume();
    await once(response, 'end');
    assert.equal(response.statusCode, 201);
  } finally {
    client.destroy();
  }

  assert.equal((await (await get(`/api/upload-batches/${second.batchId}`)).json()).jobs[0].status, 'ready');
  assert.equal((await uploaded(putFile(second.jobs[0].id, large))).code, 'AD-0003');
  assert.equal((await (await get(`/api/upload-batches/${first.batchId}`)).json()).jobs[1].status, 'ready');
});
