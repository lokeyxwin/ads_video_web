const form = document.querySelector('#login-form');
const errorMessage = document.querySelector('#auth-error');
const logout = document.querySelector('#logout');

const expressions = {
  // 每组依次对应钴蓝、珊瑚、雾紫和柠檬角色。
  follow: [['open', 'line'], ['open', 'smile'], ['open', 'smile'], ['open', 'line']],
  look: [['wide', 'round'], ['open', 'grin'], ['open', 'smile'], ['wide', 'smirk']],
  peek: [['half', 'smirk'], ['wide', 'round'], ['sneak', 'tiny'], ['open', 'line']],
  away: [['squint', 'line'], ['up', 'round'], ['arcDown', 'smile'], ['side', 'smirk']],
  failure: [['wide', 'round'], ['squint', 'round'], ['up', 'smirk'], ['wide', 'round']],
  happy: [['arcUp', 'grin'], ['arcUp', 'grin'], ['arcUp', 'smile'], ['wide', 'grin']],
};

function mountCharacters(accountInput, passwordInput, toggle) {
  const stage = document.querySelector('.character-stage');
  const figures = [...stage.querySelectorAll('.figure')].map((figure) => {
    const face = figure.querySelector('.figure-face');
    return { figure, face, x: figure.offsetLeft + face.offsetLeft, y: figure.offsetTop + face.offsetTop };
  });
  const compact = matchMedia('(width < 1080px)');
  let pointer;
  let scale = .55;
  let frame = 0;
  let reactionTimer;

  function update() {
    frame = 0;
    const bounds = stage.getBoundingClientRect();
    const reaction = stage.dataset.reaction;
    const focus = document.activeElement;
    let target = pointer ?? { x: innerWidth * .7, y: innerHeight * .42 };
    let pose = 'follow';
    let limit = 5;

    if (reaction === 'failure') {
      pose = 'failure';
    } else if (reaction === 'nod' || reaction === 'success') {
      pose = 'happy';
    } else if (focus === accountInput) {
      pose = 'look';
      limit = 11;
      target = centerOf(accountInput);
    } else if (passwordInput.type === 'text') {
      pose = 'away';
      limit = 11;
      target = { x: bounds.left - 500, y: bounds.top };
    } else if (focus === passwordInput || focus === toggle) {
      pose = 'peek';
      limit = 15;
      target = centerOf(passwordInput);
    }

    figures.forEach(({ figure, face, x, y }, index) => {
      const dx = target.x - (bounds.left + x * scale);
      const dy = target.y - (bounds.top + y * scale);
      const distance = Math.max(1, Math.hypot(dx, dy));
      const nx = dx / distance;
      const ny = dy / distance;
      const [eyes, mouth] = expressions[pose][index];
      let lean = -nx * limit;
      let faceX = nx * 14;
      let faceY = ny * 8;
      if (pose === 'happy') [lean, faceX, faceY] = [0, 0, -4];
      if (pose === 'failure') [lean, faceX, faceY] = [6 + index, 6, -6];
      if (eyes === 'sneak') [faceX, faceY] = [18, -6];

      figure.style.setProperty('--lean', lean + 'deg');
      face.style.setProperty('--face-lean', (-lean * .6) + 'deg');
      face.style.setProperty('--look-x', faceX + 'px');
      face.style.setProperty('--look-y', faceY + 'px');
      face.style.setProperty('--pupil-x', (eyes === 'side' ? -5.5 : nx * 4) + 'px');
      face.style.setProperty('--pupil-y', (eyes === 'half' ? 0 : ny * 4) + 'px');
      face.dataset.eyes = eyes;
      face.dataset.mouth = mouth;
    });
  }

  function centerOf(input) {
    const { left, top, width, height } = input.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  }

  function refresh() {
    if (!frame) frame = requestAnimationFrame(update);
  }

  new ResizeObserver(([{ contentRect: { width, height } }]) => {
    const horizontal = (width - (compact.matches ? 30 : 64)) / 520;
    const vertical = (height - (compact.matches ? 12 : 135)) / 440;
    scale = Math.max(.55, Math.min(1.6, horizontal, vertical));
    stage.style.setProperty('--stage-scale', scale);
    refresh();
  }).observe(stage.parentElement);
  window.addEventListener('pointermove', (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    refresh();
  }, { passive: true });
  form.addEventListener('focusin', refresh);
  form.addEventListener('focusout', refresh);

  function react(reaction) {
    clearTimeout(reactionTimer);
    delete stage.dataset.reaction;
    // 重复触发同一种反馈时重新播放动画。
    if (reaction) {
      stage.getBoundingClientRect();
      stage.dataset.reaction = reaction;
      if (reaction !== 'success') reactionTimer = setTimeout(() => react(''), 1050);
    }
    refresh();
  }

  accountInput.addEventListener('blur', () => {
    if (accountInput.value.trim().length >= 3) react('nod');
  });
  return { react, refresh };
}

function showError(message) {
  errorMessage.hidden = !message;
  errorMessage.textContent = message;
}

async function postAuth(path, body) {
  const options = { method: 'POST' };
  if (body) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('无法连接服务，请检查网络后重试');
  }
  if (!response.ok) {
    const payload = response.headers.get('Content-Type')?.includes('application/json')
      ? await response.json()
      : null;
    const error = new Error(payload?.message || '操作失败，请稍后重试');
    error.code = payload?.code;
    throw error;
  }
}

if (form) {
  const accountInput = form.elements.namedItem('account');
  const passwordInput = form.elements.namedItem('password');
  const rememberInput = form.elements.namedItem('remember');
  const submit = form.querySelector('button[type="submit"]');
  const toggle = document.querySelector('#toggle-password');
  const characters = mountCharacters(accountInput, passwordInput, toggle);
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

  function clearValidation() {
    showError('');
    for (const field of [accountInput, passwordInput]) {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('aria-describedby');
    }
  }

  function markInvalid(field) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', 'auth-error');
  }

  function showLoginError(message) {
    showError(message);
    characters.react('failure');
    form.classList.remove('shake-error');
    passwordInput.classList.remove('flash-error');
    if (reduceMotion.matches) return;
    form.getBoundingClientRect();
    form.classList.add('shake-error');
    passwordInput.classList.add('flash-error');
  }

  toggle.addEventListener('click', () => {
    const reveal = passwordInput.type === 'password';
    passwordInput.type = reveal ? 'text' : 'password';
    toggle.setAttribute('aria-label', reveal ? '隐藏密码' : '显示密码');
    toggle.setAttribute('aria-pressed', String(reveal));
    characters.refresh();
  });

  form.addEventListener('input', clearValidation);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    clearValidation();

    const account = accountInput.value.trim();
    const { value: password } = passwordInput;
    if (!account || !password) {
      showLoginError('请输入账号和密码');
      if (!account) markInvalid(accountInput);
      if (!password) markInvalid(passwordInput);
      (account ? passwordInput : accountInput).focus();
      return;
    }

    submit.disabled = true;
    submit.textContent = '登录中…';
    try {
      await postAuth('/api/auth/login', { account, password, remember: rememberInput.checked });
      submit.dataset.success = '';
      submit.textContent = '登录成功';
      characters.react('success');
      if (!reduceMotion.matches) await new Promise((resolve) => setTimeout(resolve, 1000));
      window.location.replace('/');
    } catch (error) {
      showLoginError(error.message);
      if (error.code === 'INVALID_CREDENTIALS') markInvalid(passwordInput);
      submit.disabled = false;
      submit.textContent = '登录';
    }
  });
}

if (logout) {
  logout.addEventListener('click', async () => {
    showError('');
    logout.disabled = true;
    logout.textContent = '退出中…';
    try {
      await postAuth('/api/auth/logout');
      window.location.replace('/login');
    } catch (error) {
      showError(error.message);
      logout.disabled = false;
      logout.textContent = '退出登录';
    }
  });
}
