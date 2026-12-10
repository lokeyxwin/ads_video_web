export const $ = (selector, parent = document) => parent.querySelector(selector);

export function el(tag, properties = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(properties)) {
    if (value === undefined || value === null) continue;
    if (key === 'click') node.addEventListener('click', value);
    else if (key.startsWith('aria-')) node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined));
  return node;
}

export function button(text, click, className = 'button', label) {
  return el('button', { type: 'button', className, click, 'aria-label': label }, text);
}

export async function api(path, method = 'GET', data) {
  const response = await fetch(path, {
    method,
    headers: data === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  if (response.status === 401) {
    location.assign('/login');
    throw new Error('请先登录');
  }
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.message || '请求未完成，请重试');
  return payload;
}

export function showMessage(element, text = '') {
  element.textContent = text;
  element.hidden = !text;
}

export function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB';
  if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
  return (bytes / 1024 ** 3).toFixed(1) + ' GB';
}

const displayTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export const formatTime = (timestamp) => displayTime.format(new Date(timestamp));

export function colorize(node, project) {
  node.style.setProperty('--project-start', project?.color[0] || '#d4cafc');
  node.style.setProperty('--project-end', project?.color[1] || '#aba1f3');
  return node;
}
