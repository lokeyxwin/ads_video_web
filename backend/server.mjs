import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const sessionLifetime = 12 * 60 * 60;
const rememberedLifetime = 30 * 24 * 60 * 60;
const attemptWindow = 10 * 60 * 1_000;
const maxBodySize = 8 * 1024;
const keyLength = 64;
const user = { id: 'team', name: '素材库成员', role: 'member' };
const frontend = new URL('../frontend/', import.meta.url);
const assets = new Map([
  ['/login.css', ['login.css', 'text/css; charset=utf-8']],
  ['/auth.js', ['auth.js', 'text/javascript; charset=utf-8']],
]);

class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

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

async function readCredentials(request) {
  const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'UNSUPPORTED_CONTENT_TYPE', '请使用 JSON 提交登录请求');
  }

  const tooLarge = new HttpError(413, 'BODY_TOO_LARGE', '请求内容过大');
  if (Number(request.headers['content-length']) > maxBodySize) throw tooLarge;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodySize) throw tooLarge;
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new HttpError(400, 'INVALID_JSON', '请求格式不正确');
  }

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

export function createApp({ account, phrase, origin, now = Date.now }) {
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
    const credentials = await readCredentials(request);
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
    const { pathname } = new URL(request.url, origin);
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
      const asset = assets.get(pathname);
      if (asset) return sendFile(response, ...asset);
      if (pathname === '/favicon.ico') return response.writeHead(204).end();
    }

    throw new HttpError(404, 'NOT_FOUND', '页面或接口不存在');
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      await handle(request, response);
    } catch (error) {
      request.resume();
      if (response.destroyed) return;
      if (error instanceof HttpError) {
        json(response, error.status, { code: error.code, message: error.message }, error.headers);
      } else {
        console.error('处理请求失败', error instanceof Error ? error.name : '未知错误');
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
  server.once('close', () => clearInterval(cleanup));
  return server;
}
