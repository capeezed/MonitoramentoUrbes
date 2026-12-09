'use strict';
(() => {
  const form = document.getElementById('loginForm');
  const err = document.getElementById('loginError');
  const btn = document.getElementById('loginBtn');
  const input = document.getElementById('password');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    if (!input.value) {
      err.textContent = 'Informe a senha.';
      err.hidden = false;
      input.focus();
      return;
    }
    btn.disabled = true;
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: input.value }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        location.replace('/');
        return;
      }
      err.textContent = data.error || `Erro ${res.status}`;
      err.hidden = false;
      input.select();
    } catch {
      err.textContent = 'Não foi possível falar com o monitor.';
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
})();
