'use strict';
const crypto = require('node:crypto');

const COOKIE = 'monitor_sessao';
const PUBLIC_PATHS = new Set(['/login.html', '/style.css', '/login.js', '/favicon.ico', '/api/login', '/api/health']);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Login com uma senha única (PANEL_PASSWORD / ADMIN_TOKEN).
 * Sessão em cookie HttpOnly assinado com HMAC derivado da senha:
 * continua válida após reiniciar o monitor e é invalidada ao trocar a senha.
 * Sem senha configurada, o painel fica aberto.
 */
function createAuth({ password, sessionHours = 12, maxFailures = 5, lockMs = 60_000, now = Date.now }) {
  const enabled = !!password;
  const key = enabled ? sha256(`monitor-ping-sessao\0${password}`) : null;
  const passHash = enabled ? sha256(password) : null;
  const failures = new Map(); // ip -> { count, until }

  const sign = (exp) => crypto.createHmac('sha256', key).update(String(exp)).digest('base64url');

  function issue() {
    const exp = now() + sessionHours * 3600_000;
    return `${exp}.${sign(exp)}`;
  }

  function valid(token) {
    if (!enabled || !token) return false;
    const [expStr, sig] = String(token).split('.');
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp < now() || !sig) return false;
    const a = Buffer.from(sig);
    const b = Buffer.from(sign(exp));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function passwordOk(given) {
    return enabled && crypto.timingSafeEqual(sha256(String(given ?? '')), passHash);
  }

  function isAuthenticated(req) {
    if (!enabled) return true;
    if (valid(parseCookies(req.headers.cookie)[COOKIE])) return true;
    // Acesso por script/automação: cabeçalho X-Admin-Token com a mesma senha.
    const header = req.get('x-admin-token');
    return header ? passwordOk(header) : false;
  }

  function cookie(value, maxAgeSec) {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}`;
  }

  /** Bloqueia tudo que não for público para quem não entrou. */
  function guard(req, res, next) {
    if (!enabled) return next();
    if (isAuthenticated(req)) {
      if (req.path === '/login.html') return res.redirect(303, '/');
      return next();
    }
    if (PUBLIC_PATHS.has(req.path)) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Sessão expirada ou não iniciada. Entre com a senha do monitor.', loginRequired: true });
    }
    return res.redirect(303, '/login.html');
  }

  function login(req, res) {
    if (!enabled) return res.json({ ok: true });
    const ip = req.ip || req.socket.remoteAddress || '?';
    const f = failures.get(ip);
    if (f && f.until > now()) {
      const secs = Math.ceil((f.until - now()) / 1000);
      return res.status(429).json({ error: `Muitas tentativas. Aguarde ${secs} s e tente de novo.` });
    }
    if (!passwordOk(req.body?.password)) {
      const lockExpired = f && f.until && f.until <= now();
      const count = (lockExpired ? 0 : f?.count || 0) + 1;
      failures.set(ip, { count, until: count >= maxFailures ? now() + lockMs : 0 });
      return res.status(401).json({ error: 'Senha incorreta.' });
    }
    failures.delete(ip);
    res.setHeader('Set-Cookie', cookie(issue(), sessionHours * 3600));
    res.json({ ok: true });
  }

  function logout(req, res) {
    res.setHeader('Set-Cookie', cookie('', 0));
    res.json({ ok: true });
  }

  return { enabled, guard, login, logout, isAuthenticated };
}

module.exports = { createAuth, COOKIE };
