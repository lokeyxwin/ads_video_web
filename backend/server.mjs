import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { defaultUploadMaxBytes, uploadInactivityMs } from './file-storage.mjs';
import { HttpError } from './http-error.mjs';
import { createMaterials } from './materials.mjs';

const deriveKey = promisify(scrypt);
const sessionLifetime = 12 * 60 * 60;
const rememberedLifetime = 30 * 24 * 60 * 60;
const attemptWindow = 10 * 60 * 1_000;
const maxBodySize = 8 * 1024;
const loginReceiveMs = 15_000;
const uploadReceiveMs = 60 * 60_000;
const keyLength = 64;
const user = { id: 'team', name: '素材库成员', role: 'member' };
const frontend = new URL('../frontend/', import.meta.url);
const assets = new Map([
  ['/login.css', ['login.css', 'text/css; charset=utf-8']],
  ['/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
  ['/pool.css', ['pool.css', 'text/css; charset=utf-8']],
  ['/pool.js', ['pool.js', 'text/javascript; charset=utf-8']],
  ['/home.js', ['home.js', 'text/javascript; charset=utf-8']],
  ['/library-ui.js', ['library-ui.js', 'text/javascript; charset=utf-8']],
  ['/batch.js', ['batch.js', 'text/javascript; charset=utf-8']],
]);

const projectRoute = /^\/api\/projects\/([^/]+)(?:\/(tags|tag-groups|materials)(?:\/(upload-batches))?)?$/;
const materialRoute = /^\/api\/materials\/([^/]+)\/(tags|links|preview|thumbnail|download)$/;
const groupRoute = /^\/api\/tag-groups\/([^/]+)(\/tags)?$/;
const tagRoute = /^\/api\/tags\/([^/]+)$/;
const uploadBatchRoute = /^\/api\/upload-batches\/([0-9a-f-]{36})$/;
const uploadJobRoute = /^\/api\/upload-jobs\/([0-9a-f-]{36})\/file$/;

function json(response, status, value, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(value));
}

function redirect(response, location) {
  response.writeHead(303, { Location: location }).end();
}

async function sendFile(response, file, type = 'text/html; charset=utf-8') {
  const content = await readFile(new URL(file, frontend));
  response.writeHead(200, { 'Content-Type': type }).end(content);
}

async function readJsonBody(request, limit, unsupportedMessage) {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'UNSUPPORTED_CONTENT_TYPE', unsupportedMessage);
  }

  const tooLarge = new HttpError(413, 'BODY_TOO_LARGE', '请求内容过大');
  if (Number(request.headers['content-length']) > limit) throw tooLarge;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge;
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new HttpError(400, 'INVALID_JSON', '请求格式不正确');
  }

}

async function readCredentials(request) {
  const body = await readJsonBody(request, maxBodySize, '请使用 JSON 提交登录请求');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'INVALID_CREDENTIALS_FORMAT', '账号或密码格式不正确');
  }
  const { account, password, remember = false } = body;
  if (typeof account !== 'string' || typeof password !== 'string' || typeof remember !== 'boolean' ||
      account.length > 254 || password.length > 1_024) {
    throw new HttpError(400, 'INVALID_CREDENTIALS_FORMAT', '账号或密码格式不正确');
  }
  if (!account.trim() || !password) {
    throw new HttpError(400, 'MISSING_CREDENTIALS', '请输入账号和密码');
  }
  return { account: account.trim(), password, remember };
}

export function createApp({
  account, phrase, origin, now = Date.now, dataDir = 'data', uploadMaxBytes = defaultUploadMaxBytes, uploadScheduling, ffmpeg,
}) {
  const materials = createMaterials({ dataDir, maxBytes: uploadMaxBytes, now, uploadScheduling, ffmpeg });
  const secure = new URL(origin).protocol === 'https:';
  const cookieName = secure ? '__Host-ads_video_session' : 'ads_video_session';
  const salt = randomBytes(32);
  const expectedKey = scryptSync(phrase, salt, keyLength);
  const sessions = new Map();
  const attempts = new Map();
  let activeChecks = 0;

  function cookie(value, maxAge) {
    const parts = [`${cookieName}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
    if (secure) parts.push('Secure');
    if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
    return parts.join('; ');
  }

  function sessionId(request) {
    const prefix = `${cookieName}=`;
    const entry = request.headers.cookie?.split(';').map((value) => value.trim())
      .find((value) => value.startsWith(prefix));
    return entry?.slice(prefix.length);
  }

  function hasSession(id) {
    const expiresAt = sessions.get(id);
    if (expiresAt === undefined) return false;
    if (expiresAt > now()) return true;
    sessions.delete(id);
    return false;
  }

  function reserveAttempt(address) {
    const time = now();
    let window = attempts.get(address);
    if (!window || window.expiresAt <= time) {
      if (!window && attempts.size >= 10_000) {
        throw new HttpError(503, 'SERVICE_BUSY', '登录繁忙，请稍后重试');
      }
      window = { count: 0, expiresAt: time + attemptWindow };
      attempts.set(address, window);
    }
    if (window.count >= 10) {
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', '尝试次数过多，请稍后重试', {
        'Retry-After': Math.ceil((window.expiresAt - time) / 1_000),
      });
    }
    window.count += 1;
  }

  async function login(request, response) {
    const timer = setTimeout(() => {
      response.writeHead(408, { Connection: 'close' }).end();
    }, loginReceiveMs).unref();
    let credentials;
    try {
      credentials = await readCredentials(request);
    } finally {
      clearTimeout(timer);
    }
    if (response.writableEnded) return;
    if (activeChecks >= 4) throw new HttpError(503, 'SERVICE_BUSY', '登录繁忙，请稍后重试');
    reserveAttempt(request.socket.remoteAddress);
    activeChecks += 1;
    try {
      const actualKey = await deriveKey(credentials.password, salt, keyLength);
      if (!timingSafeEqual(actualKey, expectedKey) || credentials.account !== account) {
        throw new HttpError(401, 'INVALID_CREDENTIALS', '账号或密码不正确');
      }
    } finally {
      activeChecks -= 1;
    }

    sessions.delete(sessionId(request));
    if (sessions.size >= 1_024) throw new HttpError(503, 'SERVICE_BUSY', '登录繁忙，请稍后重试');
    const id = randomBytes(32).toString('base64url');
    const ttl = credentials.remember ? rememberedLifetime : sessionLifetime;
    sessions.set(id, now() + ttl * 1_000);
    json(response, 200, { user }, { 'Set-Cookie': cookie(id, credentials.remember ? ttl : undefined) });
  }

  async function handle(request, response) {
    const { pathname, searchParams } = new URL(request.url, origin);
    const [, projectId, projectAction, uploadBatch] = projectRoute.exec(pathname) ?? [];
    const [, materialId, materialAction] = materialRoute.exec(pathname) ?? [];
    const [, groupId, groupTags] = groupRoute.exec(pathname) ?? [];
    const tagId = tagRoute.exec(pathname)?.[1];
    const batchId = uploadBatchRoute.exec(pathname)?.[1];
    const jobId = uploadJobRoute.exec(pathname)?.[1];
    const method = request.method;
    const id = sessionId(request);
    const authenticated = hasSession(id);

    if (request.method === 'POST' && ['/api/auth/login', '/api/auth/logout'].includes(pathname)) {
      if (request.headers.origin !== origin) {
        throw new HttpError(403, 'ORIGIN_NOT_ALLOWED', '请求来源不受允许');
      }
      if (pathname === '/api/auth/login') return login(request, response);
      request.resume();
      sessions.delete(id);
      response.writeHead(204, { 'Set-Cookie': cookie('', 0) }).end();
      return;
    }

    const projectsPath = pathname === '/api/projects';
    const listPath = pathname === '/api/materials';
    const statsPath = pathname === '/api/stats';
    if (projectsPath || listPath || statsPath || projectId || materialId || groupId || tagId || batchId || jobId) {
      if (!authenticated) throw new HttpError(401, 'UNAUTHENTICATED', '请先登录');
      const read = method === 'GET' || method === 'HEAD';
      if (!read && request.headers.origin !== origin) {
        throw new HttpError(403, 'ORIGIN_NOT_ALLOWED', '请求来源不受允许');
      }
      const catalog = await materials.catalog();
      const body = async (limit = maxBodySize) => {
        const value = await readJsonBody(request, limit, '请使用 JSON 提交请求');
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new HttpError(400, 'INVALID_JSON', '请求格式不正确');
        }
        return value;
      };

      if (method === 'GET') {
        if (projectsPath) return json(response, 200, { projects: catalog.projects() });
        if (listPath) return json(response, 200, { materials: catalog.list(searchParams) });
        if (statsPath) return json(response, 200, catalog.stats(searchParams.getAll('month')));
        if (batchId) return json(response, 200, await materials.batch(batchId, user.id));
        if (projectAction === 'tags' && !uploadBatch) return json(response, 200, { groups: catalog.tagsFor(projectId) });
        if (materialAction === 'links') return json(response, 200, { materials: catalog.links(materialId) });
        if (materialAction === 'download') return materials.download(request, response, materialId, user.id);
      }

      if (read && (materialAction === 'preview' || materialAction === 'thumbnail')) {
        return materials.readMedia(request, response, materialId, materialAction, searchParams.get('format'));
      }

      if (method === 'POST') {
        if (projectsPath) return json(response, 201, catalog.createProject(await body(), user.id));
        if (projectAction === 'tag-groups' && !uploadBatch) {
          return json(response, 201, catalog.createGroup(projectId, await body(), user.id));
        }
        if (groupTags) return json(response, 201, catalog.createTag(groupId, await body(), user.id));
        if (projectAction === 'materials') {
          if (uploadBatch) {
            const { files, tagIds, linkIds } = await body(192 * 1024);
            return json(response, 201, await materials.createBatch(projectId, files, user.id, { tagIds, linkIds }));
          }
          request.setTimeout(uploadInactivityMs);
          return json(response, 201, await materials.upload(request, response, projectId, searchParams, user.id));
        }
      }

      if (method === 'PATCH') {
        if (projectId && !projectAction) return json(response, 200, catalog.renameProject(projectId, await body()));
        if (groupId && !groupTags) return json(response, 200, catalog.renameGroup(groupId, await body(), user.id));
        if (tagId) return json(response, 200, catalog.renameTag(tagId, await body(), user.id));
      }

      if (method === 'PUT') {
        if (jobId) {
          request.setTimeout(uploadInactivityMs);
          return json(response, 201, await materials.uploadJob(request, response, jobId, user.id));
        }
        if (materialAction === 'tags') return json(response, 200, catalog.updateTags(materialId, (await body()).tagIds));
        if (materialAction === 'links') {
          return json(response, 200, { materials: catalog.updateLinks(materialId, (await body()).materialIds, user.id) });
        }
      }
    }

    if (request.method === 'GET') {
      if (pathname === '/api/auth/me') {
        if (!authenticated) throw new HttpError(401, 'UNAUTHENTICATED', '请先登录');
        return json(response, 200, { user });
      }
      if (pathname === '/') {
        return authenticated ? sendFile(response, 'home.html') : redirect(response, '/login');
      }
      if (pathname === '/login') {
        return authenticated ? redirect(response, '/') : sendFile(response, 'login.html');
      }
      if (pathname === '/upload') return redirect(response, '/pool');
      if (pathname === '/pool') {
        return authenticated ? sendFile(response, 'pool.html') : redirect(response, '/login');
      }
      const asset = assets.get(pathname);
      if (asset) return sendFile(response, ...asset);
      if (pathname === '/favicon.ico') return response.writeHead(204).end();
    }

    throw new HttpError(404, 'NOT_FOUND', '页面或接口不存在');
  }

  const server = createServer({
    requestTimeout: uploadReceiveMs, headersTimeout: 10_000, connectionsCheckingInterval: 1_000,
  }, async (request, response) => {
    request.setTimeout(loginReceiveMs);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      await handle(request, response);
    } catch (error) {
      request.resume();
      if (!(error instanceof HttpError) && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        console.error('处理请求失败', error.code ?? error.message);
      }
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!request.complete) response.setHeader('Connection', 'close');
      if (error instanceof HttpError) {
        json(response, error.status, { code: error.code, message: error.message }, error.headers);
      } else {
        json(response, 500, { code: 'INTERNAL_ERROR', message: '服务暂时不可用，请稍后重试' });
      }
    }
  });

  const cleanup = setInterval(() => {
    const time = now();
    for (const [id, expiresAt] of sessions) {
      if (expiresAt <= time) sessions.delete(id);
    }
    for (const [address, window] of attempts) {
      if (window.expiresAt <= time) attempts.delete(address);
    }
  }, 60_000).unref();
  server.once('close', () => {
    clearInterval(cleanup);
    materials.close().catch((error) => console.error('关闭素材数据库失败', error.code ?? error.name));
  });
  return server;
}
