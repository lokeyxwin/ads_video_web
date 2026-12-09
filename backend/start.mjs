import { createApp } from './server.mjs';

const account = (process.env.ADS_VIDEO_WEB_AUTH_ACCOUNT ?? '').trim();
const phrase = process.env.ADS_VIDEO_WEB_AUTH_PASSWORD ?? '';
const host = process.env.ADS_VIDEO_WEB_HTTP_HOST ?? '127.0.0.1';
const port = Number(process.env.ADS_VIDEO_WEB_HTTP_PORT ?? 3000);
const loopbackHosts = ['127.0.0.1', 'localhost', '::1'];
const originSetting = process.env.ADS_VIDEO_WEB_HTTP_ORIGIN ?? `http://127.0.0.1:${port}`;

function validateConfig() {
  if (!account || account.length > 254) {
    throw new Error('请配置有效的 ADS_VIDEO_WEB_AUTH_ACCOUNT');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('请在 ADS_VIDEO_WEB_HTTP_PORT 设置有效端口');
  }

  const url = URL.parse(originSetting);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请在 ADS_VIDEO_WEB_HTTP_ORIGIN 设置浏览器访问的 HTTP 或 HTTPS 来源');
  }
  const localOrigin = loopbackHosts.includes(host) && loopbackHosts.includes(url.hostname.replace(/^\[|\]$/g, ''));
  if (url.protocol === 'http:' && !localOrigin) {
    throw new Error('内网访问需通过 HTTPS 反向代理，并配置 ADS_VIDEO_WEB_HTTP_ORIGIN');
  }
  if (!phrase.trim() || phrase.length > 1_024) {
    throw new Error('请配置有效的 ADS_VIDEO_WEB_AUTH_PASSWORD');
  }
  if (!localOrigin && phrase.length < 12) {
    throw new Error('内网访问的 ADS_VIDEO_WEB_AUTH_PASSWORD 至少需要 12 个字符');
  }
  return url.origin;
}

try {
  const origin = validateConfig();
  const server = createApp({ account, phrase, origin });
  server.once('error', (error) => {
    console.error('登录服务启动失败', error.code ?? error.name);
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`广告素材库登录入口 ${origin}/login`));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
