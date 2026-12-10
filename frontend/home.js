import { $, api, button, colorize, el, showMessage } from './library-ui.js';

const today = () => new Date(Date.now() + 28_800_000).toISOString().slice(0, 10);
let month = today().slice(0, 7);
let projectId = '';
let activeDate = today();
let summary;
let projects = [];
let request = 0;

function render() {
  const folderList = $('#projects');
  folderList.replaceChildren(...projects.map((project) => {
    const count = summary.projects.find((entry) => entry.projectId === project.id);
    const folder = colorize(button('', () => {
      projectId = projectId === project.id ? '' : project.id;
      render();
    }, 'project-folder'), project);
    folder.setAttribute('aria-pressed', String(projectId === project.id));
    folder.append(el('strong', {}, project.name), el('span', {}, '视频 ' + (count?.video || 0)),
      el('span', {}, '图片 ' + (count?.image || 0)));
    return folder;
  }));

  const [year, number] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, number - 1, 1));
  const start = (date.getUTCDay() + 6) % 7;
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
  const days = new Map();
  for (const item of summary.days) {
    if (projectId && item.projectId !== projectId) continue;
    const current = days.get(item.date) || { video: 0, image: 0 };
    current.video += item.video;
    current.image += item.image;
    days.set(item.date, current);
  }
  const project = projects.find(({ id }) => id === projectId);
  const cells = Array.from({ length }, (_, index) => {
    const current = month + '-' + String(index + 1).padStart(2, '0');
    const count = days.get(current);
    const label = current + (count ? ' 视频 ' + count.video + ' 图片 ' + count.image : '');
    const day = button('', () => { activeDate = current; render(); },
      'calendar-day' + (count ? ' has-uploads' : ''), label);
    day.setAttribute('aria-pressed', String(activeDate === current));
    day.append(el('time', { dateTime: current, 'aria-current': current === today() ? 'date' : null }, index + 1));
    if (count) day.style.setProperty('--intensity', Math.min(95, 30 + (count.video + count.image) * 10) + '%');
    if (count?.video) day.append(el('small', {}, '视频 ' + count.video));
    if (count?.image) day.append(el('small', {}, '图片 ' + count.image));
    if (project) colorize(day, project);
    return day;
  });
  $('#calendar').replaceChildren(
    ...['一', '二', '三', '四', '五', '六', '日'].map((day) => el('span', { className: 'calendar-label' }, day)),
    ...Array.from({ length: start }, () => el('span', { 'aria-hidden': 'true' })), ...cells,
  );
  $('#month').textContent = year + ' 年 ' + number + ' 月';
}

async function load() {
  const id = ++request;
  showMessage($('#home-error'));
  const wanted = month;
  try {
    const result = await api('/api/stats?month=' + wanted);
    if (id !== request) return;
    summary = result;
    render();
  } catch (error) {
    if (id === request) showMessage($('#home-error'), error.message);
  }
}

function step(offset) {
  const [year, number] = month.split('-').map(Number);
  month = new Date(Date.UTC(year, number - 1 + offset, 1)).toISOString().slice(0, 7);
  void load();
}
$('#prev').addEventListener('click', () => step(-1));
$('#next').addEventListener('click', () => step(1));
$('#today').addEventListener('click', () => { activeDate = today(); month = today().slice(0, 7); void load(); });

try {
  ({ projects } = await api('/api/projects'));
  await load();
} catch (error) {
  showMessage($('#home-error'), error.message);
}
