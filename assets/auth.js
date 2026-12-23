'use strict';
(() => {
  const byId = (id) => document.getElementById(id);
  const mode = document.body.dataset.mode;
  const form = byId('auth-form');
  const error = byId('error-msg');
  const submit = byId('submit-btn');
  const token = new URLSearchParams(location.search).get('token');
  const api = (localStorage.getItem('sda_admin_api') || '').replace(/\/+$/, '');
  const key = 'sda_admin_token';

  function showError(message) {
    error.textContent = message;
    error.hidden = false;
    error.scrollIntoView({ block: 'nearest' });
  }
  function result(title, message, invalid = false) {
    form.hidden = true;
    error.hidden = true;
    document.querySelector('.auth-links').hidden = true;
    byId('screen-title').textContent = title;
    byId('description').textContent = message;
    if (invalid) {
      const again = document.querySelector('#result a');
      again.href = 'forgot-password.html';
      again.textContent = 'Request a new link';
    }
    byId('result').hidden = false;
    byId('screen-title').tabIndex = -1;
    byId('screen-title').focus();
  }
  const invalidLink = () =>
    result(
      'Link unavailable',
      'This link is missing, expired or already used. Request a new one to reset your password.',
      true,
    );
  if (mode === 'reset-password' && !token) invalidLink();
  if (mode === 'login' && localStorage.getItem(key)) location.replace('admin.html');

  for (const button of document.querySelectorAll('[data-toggle]')) {
    const input = byId(button.dataset.toggle);
    const name = button.getAttribute('aria-label').slice(5);
    button.onclick = () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.querySelector('use').setAttribute('href', 'assets/icons.svg#' + (show ? 'eye-off' : 'eye'));
      button.setAttribute('aria-pressed', String(show));
      button.setAttribute('aria-label', (show ? 'Hide ' : 'Show ') + name);
    };
  }
  const strength = document.querySelector('.strength');
  if (strength)
    byId('password').oninput = (e) => {
      const value = e.target.value;
      strength.hidden = !value;
      const level =
        value.length < 8
          ? 1
          : 2 + Number(value.length >= 12) + Number(value.length >= 16 && /[^\p{L}]/u.test(value));
      strength.querySelector('meter').value = level;
      strength.querySelector('span').textContent = ['', 'Too short', 'Fair', 'Good', 'Strong'][level];
    };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    const value = (id) => byId(id)?.value || '';
    const email = value('email').trim(),
      password = value('password');
    const name = value('name').trim(),
      inviteCode = value('invite-code').trim().toUpperCase();
    if (byId('confirm') && value('confirm') !== password) return showError('Passwords do not match.');
    if (mode === 'signup' && (!name || !inviteCode))
      return showError('Enter your full name and invitation code.');
    const data = {
      login: { email, password },
      signup: { name, email, password, inviteCode },
      'forgot-password': { email },
      'reset-password': { token, password },
    }[mode];
    const original = submit.innerHTML;
    submit.disabled = true;
    submit.textContent = 'Please wait…';
    try {
      const response = await fetch(api + '/api/auth/' + mode, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const body = await response.json();
      if (mode === 'reset-password' && response.status === 400) return invalidLink();
      if (!response.ok) return showError(body.error || 'Please try again.');
      if (mode === 'login' && body.token) {
        localStorage.setItem(key, body.token);
        localStorage.setItem(
          'sda_admin_user',
          JSON.stringify({ name: body.name, email: body.email, role: body.role }),
        );
        location.replace('admin.html');
      } else if (!body.success) showError('Unable to complete your request. Please try again.');
      else if (mode === 'signup')
        result('Account created', 'Sign in with your email address and password to open the dashboard.');
      else if (mode === 'forgot-password')
        result(
          'Check your inbox',
          'If this email matches an account, you’ll receive a reset link. It expires after one hour.',
        );
      else {
        localStorage.removeItem(key);
        localStorage.removeItem('sda_admin_user');
        result('Password updated', 'Sign in with your new password.');
      }
    } catch {
      showError('Could not reach the server. Check your connection and try again.');
    } finally {
      submit.disabled = false;
      submit.innerHTML = original;
    }
  });
})();
