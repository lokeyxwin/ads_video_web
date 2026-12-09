const form = document.querySelector('#login-form');
const errorMessage = document.querySelector('#auth-error');
const logout = document.querySelector('#logout');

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
    throw new Error(payload?.message || '操作失败，请稍后重试');
  }
}

if (form) {
  const accountInput = form.elements.namedItem('account');
  const passwordInput = form.elements.namedItem('password');
  const rememberInput = form.elements.namedItem('remember');
  const submit = form.querySelector('button[type="submit"]');
  const toggle = document.querySelector('#toggle-password');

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

  toggle.addEventListener('click', () => {
    const reveal = passwordInput.type === 'password';
    passwordInput.type = reveal ? 'text' : 'password';
    toggle.textContent = reveal ? '隐藏' : '显示';
    toggle.setAttribute('aria-label', reveal ? '隐藏密码' : '显示密码');
  });

  form.addEventListener('input', clearValidation);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    clearValidation();

    const account = accountInput.value.trim();
    const { value: password } = passwordInput;
    if (!account || !password) {
      showError('请输入账号和密码');
      if (!account) markInvalid(accountInput);
      if (!password) markInvalid(passwordInput);
      (account ? passwordInput : accountInput).focus();
      return;
    }

    submit.disabled = true;
    submit.textContent = '登录中…';
    try {
      await postAuth('/api/auth/login', { account, password, remember: rememberInput.checked });
      window.location.replace('/');
    } catch (error) {
      showError(error.message);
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
