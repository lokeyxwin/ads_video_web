import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from './server.mjs';

const origin = 'https://ads.test';
const makePhrase = () => randomBytes(24).toString('hex');

function credentials(account, password, remember = false) {
  return { account, password, remember };
}

async function startApp(t, now = Date.now) {
  const account = randomBytes(12).toString('hex');
  const phrase = makePhrase();
  const server = createApp({ account, phrase, origin, now });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  function request(path, options) {
    return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      redirect: 'manual',
      ...options,
    });
  }

  function login(body = credentials(account, phrase), headers = {}) {
    return request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
      body: JSON.stringify(body),
    });
  }

  return { request, login, account, phrase };
}

test('登录入口呈现定稿的四个角色、欢迎标题和辅助入口', async (t) => {
  const { request } = await startApp(t);
  const page = await request('/login');
  const markup = await page.text();
  assert.equal(page.status, 200);
  assert.ok(markup.includes('欢迎回来！'));
  const characters = [...markup.matchAll(/data-character="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(characters, ['cobalt', 'coral', 'lilac', 'lemon']);
  assert.ok(markup.includes('忘记密码？') && markup.includes('申请开通'));
});

test('未登录跳转到登录页，登录后可访问入口和查询会话，退出后会话失效', async (t) => {
  const { request, login } = await startApp(t);
  const guest = await request('/');
  assert.equal(guest.status, 303);
  assert.equal(guest.headers.get('location'), '/login');
  assert.equal((await request('/login')).status, 200);
  assert.equal((await request('/api/auth/me')).status, 401);

  const authenticated = await login();
  assert.equal(authenticated.status, 200);
  const session = authenticated.headers.get('set-cookie');
  assert.ok(session.startsWith('__Host-ads_video_session='));
  assert.ok(session.includes('HttpOnly') && session.includes('SameSite=Strict') && session.includes('Secure'));
  assert.ok(!session.includes('Max-Age'));
  const cookie = session.split(';')[0];
  const headers = { Cookie: cookie };
  assert.equal((await request('/', { headers })).status, 200);
  assert.equal((await request('/login', { headers })).headers.get('location'), '/');
  assert.equal((await request('/api/auth/me', { headers })).status, 200);
  assert.equal((await request('/api/auth/logout', { method: 'POST', headers })).status, 403);

  const logout = await request('/api/auth/logout', { method: 'POST', headers: { ...headers, Origin: origin } });
  assert.equal(logout.status, 204);
  assert.ok(logout.headers.get('set-cookie').includes('Max-Age=0'));
  assert.equal((await request('/api/auth/me', { headers })).status, 401);
});

test('30 天免登录在浏览器 Cookie 与服务端共同过期', async (t) => {
  let time = Date.now();
  const { login, request, account, phrase } = await startApp(t, () => time);
  const authenticated = await login(credentials(account, phrase, true));
  assert.equal(authenticated.status, 200);
  const session = authenticated.headers.get('set-cookie');
  assert.ok(session.includes('Max-Age=2592000'));
  const headers = { Cookie: session.split(';')[0] };
  time += 2_591_999_000;
  assert.equal((await request('/api/auth/me', { headers })).status, 200);
  time += 1_000;
  assert.equal((await request('/api/auth/me', { headers })).status, 401);
});

test('区分请求错误和凭证失败，对错误账号与密码给出相同提示', async (t) => {
  const { login, request, account, phrase } = await startApp(t);
  assert.equal((await login({}, { Origin: 'https://outside.test' })).status, 403);
  assert.equal((await login({}, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await login(credentials(' ', ''))).status, 400);
  assert.equal((await login(credentials(account, phrase, 'true'))).status, 400);
  assert.equal((await login(credentials(account, 'x'.repeat(9_000)))).status, 413);
  const malformed = await request('/api/auth/login', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(malformed.status, 400);
  const wrongPassword = await login(credentials(account, makePhrase()));
  const wrongAccount = await login(credentials(randomBytes(12).toString('hex'), phrase));
  assert.equal(wrongPassword.status, 401);
  assert.equal(wrongAccount.status, 401);
  assert.deepEqual(await wrongAccount.json(), await wrongPassword.json());
});

test('限制连续登录尝试，窗口结束后可重试', async (t) => {
  let time = Date.now();
  const { login, account } = await startApp(t, () => time);
  const incorrect = credentials(account, makePhrase());
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal((await login(incorrect)).status, 401);
  }
  const limited = await login();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '600');
  time += 600_000;
  assert.equal((await login()).status, 200);
});
