'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { openDb } = require('../src/db');
const { Monitor, applyResult, displayStatus } = require('../src/monitor');
const { createApp } = require('../src/server');
const { buildAllowList, normalizeAddress } = require('../src/validation');
const { parseLatency, pingArgs } = require('../src/pinger');

const OK = { ok: true, latencyMs: 2, error: null };
const FAIL = { ok: false, latencyMs: null, error: 'Tempo limite excedido' };

/** Ambiente com pinger controlado: cada alvo devolve o próximo resultado da sua fila. */
function setup(dbPath = ':memory:', extraConfig = {}) {
  const store = openDb(dbPath);
  const queue = new Map(); // address -> [results]
  const calls = [];
  const pinger = async (address) => {
    calls.push(address);
    const q = queue.get(address) || [];
    return q.length ? q.shift() : OK;
  };
  const config = {
    staleMs: 120_000, refreshMs: 30_000, intervalMs: 50, timeoutMs: 10, failThreshold: 3, adminToken: '',
    ...extraConfig,
  };
  const monitor = new Monitor({
    store, pinger, intervalMs: config.intervalMs, timeoutMs: config.timeoutMs, log: { info() {}, error() {} },
  });
  const app = createApp({ store, monitor, config, allowList: buildAllowList('10.0.0.0/8,127.0.0.0/8,::1/128') });
  return { store, monitor, app, queue, calls, config };
}

async function listen(app) {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { server, req };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 2000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(10);
  }
  throw new Error('timeout esperando condição');
}

// ---------- Regras puras ----------

test('falha isolada não altera "Respondendo"; fica visível no último teste', () => {
  const t = { status: 'respondendo', confirmed_state: 'respondendo', consecutive_failures: 0 };
  const { fields, events } = applyResult(t, FAIL, 'T1');
  assert.equal(fields.status, undefined);
  assert.equal(fields.last_check_ok, 0);
  assert.equal(fields.last_check_error, 'Tempo limite excedido');
  assert.equal(events.length, 0);
});

test('três falhas consecutivas geram um único evento; sucesso seguinte gera um retorno', () => {
  let t = { status: 'respondendo', confirmed_state: 'respondendo', consecutive_failures: 0 };
  const all = [];
  for (let i = 1; i <= 6; i++) {
    const { fields, events } = applyResult(t, FAIL, `F${i}`);
    t = { ...t, ...fields };
    all.push(...events);
  }
  assert.equal(t.status, 'sem_resposta');
  assert.equal(t.down_since, 'F3');
  assert.deepEqual(all.map((e) => e.type), ['sem_resposta']);

  const r1 = applyResult(t, OK, 'S1');
  t = { ...t, ...r1.fields };
  const r2 = applyResult(t, OK, 'S2');
  assert.deepEqual([...r1.events, ...r2.events].map((e) => e.type), ['retorno']);
  assert.equal(t.status, 'respondendo');
  assert.equal(t.down_since, null);
});

test('após reinício, alvo já confirmado fora não repete o evento de queda', () => {
  let t = { status: 'sem_dados', confirmed_state: 'sem_resposta', consecutive_failures: 0, down_since: 'OLD' };
  const evs = [];
  for (let i = 0; i < 3; i++) {
    const r = applyResult(t, FAIL, `F${i}`);
    t = { ...t, ...r.fields };
    evs.push(...r.events);
  }
  assert.equal(t.status, 'sem_resposta');
  assert.equal(t.down_since, 'OLD');
  assert.equal(evs.length, 0);
});

test('displayStatus: pausado, sem dados e dado antigo (> 2 min)', () => {
  const now = Date.parse('2026-01-01T00:10:00Z');
  assert.equal(displayStatus({ paused: 1, status: 'respondendo' }, now, 120000), 'pausado');
  assert.equal(displayStatus({ paused: 0, status: 'sem_dados' }, now, 120000), 'sem_dados');
  assert.equal(displayStatus({ paused: 0, status: 'respondendo', last_check_at: '2026-01-01T00:09:00Z' }, now, 120000), 'respondendo');
  assert.equal(displayStatus({ paused: 0, status: 'respondendo', last_check_at: '2026-01-01T00:07:00Z' }, now, 120000), 'sem_dados');
});

test('validação de endereço', () => {
  assert.equal(normalizeAddress(' 10.0.0.1 '), '10.0.0.1');
  assert.equal(normalizeAddress('SRV-Arquivos.local'), 'srv-arquivos.local');
  assert.equal(normalizeAddress('[::1]'), '::1');
  for (const bad of ['', '10.0.0.1 10.0.0.2', '10.0.0.1,10.0.0.2', '999.1.1.1', 'http://srv', '10.0.0.0/24', 'srv:80', '-c', 'a_b']) {
    assert.throws(() => normalizeAddress(bad), undefined, bad);
  }
});

test('ping: argumentos por sistema e leitura de latência', () => {
  assert.deepEqual(pingArgs('10.0.0.1', 3000, 'win32'), ['ping', ['-n', '1', '-w', '3000', '10.0.0.1']]);
  assert.deepEqual(pingArgs('10.0.0.1', 3000, 'linux'), ['ping', ['-c', '1', '-W', '3', '10.0.0.1']]);
  assert.equal(parseLatency('Resposta de 10.0.0.1: bytes=32 tempo=12ms TTL=64'), 12);
  assert.equal(parseLatency('Reply from 10.0.0.1: bytes=32 time<1ms TTL=128'), 0.5);
  assert.equal(parseLatency('64 bytes from 10.0.0.1: icmp_seq=1 ttl=64 time=0.412 ms'), 0.412);
});

// ---------- Fluxo completo pela API ----------

test('cadastro pela API: aparece como Sem dados, recebe o 1º teste, rejeita inválido/repetido/fora da rede', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  env.monitor.start();
  try {
    const r = await req('POST', '/api/targets', { name: 'Gateway', address: '10.0.0.1', type: 'Equipamento de rede' });
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'sem_dados');

    await waitFor(() => env.store.getTarget(r.body.id).last_check_at);
    const list = (await req('GET', '/api/targets')).body.targets;
    assert.equal(list[0].status, 'respondendo');
    assert.equal(list[0].lastLatencyMs, 2);
    assert.ok(list[0].lastCheckAt);

    const dup = await req('POST', '/api/targets', { name: 'Outro', address: '10.0.0.1' });
    assert.equal(dup.status, 409);
    assert.match(dup.body.error, /já está cadastrado/);

    const bad = await req('POST', '/api/targets', { name: 'X', address: '10.0.0.1, 10.0.0.2' });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.field, 'address');

    const noName = await req('POST', '/api/targets', { name: '', address: '10.0.0.9' });
    assert.equal(noName.status, 400);
    assert.equal(noName.body.field, 'name');

    const outside = await req('POST', '/api/targets', { name: 'Fora', address: '8.8.8.8' });
    assert.equal(outside.status, 403);

    const badType = await req('POST', '/api/targets', { name: 'T', address: '10.0.0.7', type: 'Impressora' });
    assert.equal(badType.status, 400);
  } finally {
    env.monitor.stop();
    server.close();
  }
});

test('pausar interrompe os testes e preserva histórico; reativar retoma', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  env.monitor.start();
  try {
    const { body: t } = await req('POST', '/api/targets', { name: 'Srv', address: '10.0.0.2' });
    await waitFor(() => env.calls.length >= 2);
    const p = await req('POST', `/api/targets/${t.id}/pause`);
    assert.equal(p.body.status, 'pausado');
    const before = env.calls.length;
    await sleep(200);
    assert.ok(env.calls.length <= before + 1, 'não deveria continuar pingando'); // no máximo um ping já em andamento
    const evs = (await req('GET', `/api/events?targetId=${t.id}`)).body.events.map((e) => e.type);
    assert.deepEqual(evs, ['pausa', 'cadastro']);

    const r = await req('POST', `/api/targets/${t.id}/resume`);
    assert.equal(r.body.status, 'sem_dados');
    const after = env.calls.length;
    await waitFor(() => env.calls.length > after);
    await waitFor(() => env.store.getTarget(t.id).status === 'respondendo');
  } finally {
    env.monitor.stop();
    server.close();
  }
});

test('queda e retorno pelo agendador: um evento de cada; editar endereço volta a Sem dados', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  env.monitor.start();
  try {
    env.queue.set('10.0.0.3', [OK, FAIL, FAIL, FAIL, FAIL, FAIL, OK]);
    const { body: t } = await req('POST', '/api/targets', { name: 'Arquivos', address: '10.0.0.3', type: 'Servidor' });
    await waitFor(() => env.store.getTarget(t.id).status === 'sem_resposta');
    const mid = (await req('GET', '/api/targets')).body.targets[0];
    assert.equal(mid.status, 'sem_resposta');
    assert.ok(mid.downSince);
    await waitFor(() => env.store.getTarget(t.id).status === 'respondendo' && env.queue.get('10.0.0.3').length === 0);
    await sleep(120);
    const types = env.store.listEvents({ targetId: t.id }).map((e) => e.type).reverse();
    assert.deepEqual(types, ['cadastro', 'sem_resposta', 'retorno']);

    const e = await req('PUT', `/api/targets/${t.id}`, { name: 'Arquivos', address: '10.0.0.4', type: 'Servidor' });
    assert.equal(e.status, 200);
    assert.equal(e.body.status, 'sem_dados');
    assert.equal(e.body.lastCheckAt, null);
    await waitFor(() => env.calls.includes('10.0.0.4'));
  } finally {
    env.monitor.stop();
    server.close();
  }
});

test('reinício: cadastro e histórico persistem; status aguarda teste novo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-ping-'));
  const dbPath = path.join(dir, 'm.db');
  let env = setup(dbPath);
  env.monitor.start();
  const { server, req } = await listen(env.app);
  const { body: t } = await req('POST', '/api/targets', { name: 'GW', address: '10.0.0.5' });
  await waitFor(() => env.store.getTarget(t.id).status === 'respondendo');
  env.monitor.stop();
  server.close();
  env.store.close();

  env = setup(dbPath);
  // pinger lento: o status precisa aparecer como Sem dados até o teste novo terminar
  let release;
  env.monitor.pinger = () => new Promise((r) => { release = () => r(OK); });
  env.monitor.start();
  try {
    const row = env.store.getTarget(t.id);
    assert.equal(row.name, 'GW');
    assert.equal(displayStatus(row, Date.now(), 120000), 'sem_dados');
    assert.ok(env.store.listEvents({ targetId: t.id }).length >= 1);
    await waitFor(() => release);
    release();
    await waitFor(() => env.store.getTarget(t.id).status === 'respondendo');
  } finally {
    env.monitor.stop();
    env.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tempo real: /api/stream avisa cadastro e resultado de ping', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  env.monitor.start();
  const ac = new AbortController();
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/stream`, { signal: ac.signal });
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let text = '';
    await req('POST', '/api/targets', { name: 'Live', address: '10.0.0.8' });
    while (!(/"reason":"cadastro"/.test(text) && /"reason":"check"/.test(text))) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
    assert.match(text, /event: change/);
    assert.match(text, /"reason":"check"/);
  } finally {
    ac.abort();
    env.monitor.stop();
    server.closeAllConnections();
    server.close();
  }
});

test('histórico de pings: cada ping é gravado e aparece junto dos eventos; limpeza respeita a retenção', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  env.monitor.start();
  try {
    env.queue.set('10.0.0.9', [OK, FAIL, OK]);
    const { body: t } = await req('POST', '/api/targets', { name: 'Hist', address: '10.0.0.9' });
    await waitFor(() => env.queue.get('10.0.0.9').length === 0 && env.store.getTarget(t.id).last_check_ok === 1
      && env.store.getTarget(t.id).consecutive_failures === 0 && env.calls.length >= 3);
    const only = (await req('GET', `/api/events?targetId=${t.id}`)).body.events.map((e) => e.type);
    assert.deepEqual(only, ['cadastro']);
    const all = (await req('GET', `/api/events?targetId=${t.id}&pings=1`)).body.events;
    const types = all.map((e) => e.type).reverse();
    assert.deepEqual(types.slice(0, 4), ['cadastro', 'ping_ok', 'ping_falha', 'ping_ok']);
    const fail = all.find((e) => e.type === 'ping_falha');
    assert.equal(fail.detail, 'Tempo limite excedido');
    assert.equal(all.find((e) => e.type === 'ping_ok').latency_ms, 2);

    env.monitor.stop();
    const removed = env.store.pruneChecks(new Date(Date.now() + 1000).toISOString());
    assert.ok(removed >= 3);
    assert.deepEqual((await req('GET', `/api/events?targetId=${t.id}&pings=1`)).body.events.map((e) => e.type), ['cadastro']);
  } finally {
    env.monitor.stop();
    server.close();
  }
});

test('login: sem sessão nada é visível; senha correta libera painel, API e alterações', async () => {
  const env = setup(':memory:', { adminToken: 'segredo' });
  const { server } = await listen(env.app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (url, headers = {}) => fetch(base + url, { headers, redirect: 'manual' });
  const post = (url, body, headers = {}) => fetch(base + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), redirect: 'manual',
  });
  try {
    // Sem login: página redireciona, API e tempo real negam
    const page = await get('/');
    assert.equal(page.status, 303);
    assert.equal(page.headers.get('location'), '/login.html');
    assert.equal((await get('/app.js')).status, 303);
    assert.equal((await get('/api/targets')).status, 401);
    assert.equal((await get('/api/events')).status, 401);
    assert.equal((await get('/api/stream')).status, 401);
    assert.equal((await post('/api/targets', { name: 'A', address: '10.0.0.6' })).status, 401);
    assert.equal((await get('/login.html')).status, 200);
    assert.equal((await get('/style.css')).status, 200);

    // Senha errada
    assert.equal((await post('/api/login', { password: 'errada' })).status, 401);

    // Senha certa: cookie HttpOnly de sessão
    const ok = await post('/api/login', { password: 'segredo' });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = setCookie.split(';')[0];

    assert.equal((await get('/', { cookie })).status, 200);
    assert.equal((await get('/api/targets', { cookie })).status, 200);
    assert.equal((await post('/api/targets', { name: 'A', address: '10.0.0.6' }, { cookie })).status, 201);
    assert.equal((await get('/login.html', { cookie })).status, 303); // já logado volta ao painel

    // Cookie adulterado não vale
    const forged = cookie.replace(/=(\d+)\./, (m, exp) => `=${Number(exp) + 1000}.`);
    assert.equal((await get('/api/targets', { cookie: forged })).status, 401);

    // Sair apaga o cookie
    const out = await post('/api/logout', {}, { cookie });
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);

    // Automação continua possível com o cabeçalho
    assert.equal((await get('/api/targets', { 'X-Admin-Token': 'segredo' })).status, 200);
  } finally {
    env.monitor.stop();
    server.close();
  }
});

test('login: bloqueia após 5 senhas erradas seguidas', async () => {
  const env = setup(':memory:', { adminToken: 'segredo' });
  const { server, req } = await listen(env.app);
  try {
    for (let i = 0; i < 5; i++) assert.equal((await req('POST', '/api/login', { password: 'x' })).status, 401);
    const locked = await req('POST', '/api/login', { password: 'segredo' });
    assert.equal(locked.status, 429);
    assert.match(locked.body.error, /Muitas tentativas/);
  } finally {
    server.close();
  }
});

test('validação por tipo: porta TCP e URL HTTP/HTTPS', () => {
  const { validateFields } = require('../src/validation');
  const tcp = validateFields({ name: 'Autorizador', checkType: 'tcp', address: '201.48.152.98', port: '50063' });
  assert.equal(tcp.address, '201.48.152.98:50063');
  assert.equal(tcp.host, '201.48.152.98');
  assert.equal(validateFields({ name: 'A', checkType: 'tcp', address: '201.48.152.98:50063' }).address, '201.48.152.98:50063');
  assert.throws(() => validateFields({ name: 'A', checkType: 'tcp', address: '10.0.0.1' }), /porta/i);
  assert.throws(() => validateFields({ name: 'A', checkType: 'tcp', address: '10.0.0.1', port: '70000' }), /Porta inválida/);

  const web = validateFields({ name: 'Stage Five', checkType: 'http', address: 'https://191.242.202.33:6029/ao/' });
  assert.equal(web.address, 'https://191.242.202.33:6029/ao/');
  assert.equal(web.host, '191.242.202.33');
  assert.throws(() => validateFields({ name: 'A', checkType: 'http', address: '191.242.202.33:6029' }), /http:\/\//);
  assert.throws(() => validateFields({ name: 'A', checkType: 'http', address: 'ftp://x' }), /http:\/\//);
  assert.throws(() => validateFields({ name: 'A', checkType: 'smtp', address: 'x' }), /Verificação inválida/);
});

test('checagens reais: porta TCP aberta/fechada e HTTP 200/302/500', async () => {
  const net = require('node:net');
  const http = require('node:http');
  const { runCheck } = require('../src/checks');
  const tcpServer = net.createServer((s) => s.end()).listen(0, '127.0.0.1');
  await new Promise((r) => tcpServer.once('listening', r));
  const port = tcpServer.address().port;
  const web = http.createServer((req, res) => {
    if (req.url === '/erro') { res.statusCode = 500; return res.end(); }
    if (req.url === '/login') { res.statusCode = 302; res.setHeader('Location', '/x'); return res.end(); }
    res.end('ok');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => web.once('listening', r));
  const base = `http://127.0.0.1:${web.address().port}`;
  try {
    const open = await runCheck({ check_type: 'tcp', address: `127.0.0.1:${port}` }, { timeoutMs: 2000 });
    assert.equal(open.ok, true);
    assert.ok(open.latencyMs >= 0);
    tcpServer.close();
    await new Promise((r) => setTimeout(r, 50));
    const closed = await runCheck({ check_type: 'tcp', address: `127.0.0.1:${port}` }, { timeoutMs: 2000 });
    assert.equal(closed.ok, false);
    assert.match(closed.error, /recusada|Tempo/);

    assert.equal((await runCheck({ check_type: 'http', address: `${base}/` }, { httpTimeoutMs: 2000 })).ok, true);
    assert.equal((await runCheck({ check_type: 'http', address: `${base}/login` }, { httpTimeoutMs: 2000 })).ok, true);
    const bad = await runCheck({ check_type: 'http', address: `${base}/erro` }, { httpTimeoutMs: 2000 });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'HTTP 500');
  } finally {
    tcpServer.close();
    web.close();
  }
});

test('API: cadastra porta TCP e URL; mesma máquina em portas diferentes não conflita', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  try {
    const a = await req('POST', '/api/targets', { name: 'Serviço A', checkType: 'tcp', address: '10.0.0.20', port: 6029 });
    assert.equal(a.status, 201);
    assert.equal(a.body.checkType, 'tcp');
    assert.equal(a.body.address, '10.0.0.20:6029');
    const b = await req('POST', '/api/targets', { name: 'Serviço B', checkType: 'tcp', address: '10.0.0.20', port: 6028 });
    assert.equal(b.status, 201);
    const p = await req('POST', '/api/targets', { name: 'Host', address: '10.0.0.20' });
    assert.equal(p.status, 201);
    const u = await req('POST', '/api/targets', { name: 'Web', checkType: 'http', address: 'https://10.0.0.20:6029/ao/' });
    assert.equal(u.status, 201);
    const dup = await req('POST', '/api/targets', { name: 'Dup', checkType: 'tcp', address: '10.0.0.20:6029' });
    assert.equal(dup.status, 409);
    const e = await req('PUT', `/api/targets/${p.body.id}`, { name: 'Host', checkType: 'tcp', address: '10.0.0.20', port: 22 });
    assert.equal(e.body.checkType, 'tcp');
    assert.equal(e.body.status, 'sem_dados');
  } finally {
    server.close();
  }
});

test('histórico: no mesmo instante, cadastro vem antes do teste e a queda vem depois', () => {
  const store = openDb(':memory:');
  const at = '2026-01-01T00:00:00.000Z';
  const id = store.insertTarget({ name: 'X', address: '10.0.0.1' }, at);
  store.addCheck(id, at, false, null, 'Tempo limite excedido', '10.0.0.1');
  store.addEvent(id, 'sem_resposta', at, '10.0.0.1', '3 testes');
  store.addEvent(id, 'cadastro', at, '10.0.0.1', 'Cadastrado');
  const types = store.listTimeline({ targetId: id, includeChecks: true }).map((e) => e.type).reverse();
  assert.deepEqual(types, ['cadastro', 'ping_falha', 'sem_resposta']);
  store.close();
});

test('gráfico: /api/latency agrega por intervalo e filtra por equipamento', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  try {
    const now = Date.now();
    const a = env.store.insertTarget({ name: 'A', address: '10.0.0.30' }, new Date(now).toISOString());
    const b = env.store.insertTarget({ name: 'B', address: '10.0.0.31' }, new Date(now).toISOString());
    const iso = (msAgo) => new Date(now - msAgo).toISOString();
    env.store.addCheck(a, iso(120_000), true, 10, null, 'x');
    env.store.addCheck(a, iso(119_000), true, 30, null, 'x');
    env.store.addCheck(a, iso(60_000), false, null, 'Tempo limite excedido', 'x');
    env.store.addCheck(b, iso(60_000), true, 5, null, 'y');
    env.store.addCheck(a, iso(2 * 3600_000), true, 99, null, 'x'); // fora de 1 h
    const r = await req('GET', '/api/latency?minutes=60');
    assert.equal(r.status, 200);
    const sa = r.body.series[a];
    assert.equal(sa.reduce((s, p) => s + p.tests, 0), 3);
    assert.equal(sa.reduce((s, p) => s + p.fails, 0), 1);
    const okPts = sa.filter((p) => p.avg !== null);
    const okTests = okPts.reduce((s, p) => s + p.tests - p.fails, 0);
    assert.equal(okTests, 2);
    assert.equal(okPts.reduce((s, p) => s + p.avg * (p.tests - p.fails), 0) / okTests, 20);
    assert.equal(Math.max(...okPts.map((p) => p.max)), 30);
    const only = await req('GET', `/api/latency?minutes=60&targetId=${b}`);
    assert.deepEqual(Object.keys(only.body.series), [String(b)]);
  } finally {
    server.close();
  }
});

test('8.8.8.8 só é aceito quando incluído em ALLOWED_NETWORKS', async () => {
  const { assertAllowed } = require('../src/validation');
  await assert.rejects(assertAllowed('8.8.8.8', buildAllowList('172.16.0.0/12')), /fora das redes autorizadas/);
  await assertAllowed('8.8.8.8', buildAllowList('172.16.0.0/12,8.8.8.8/32,8.8.4.4/32'));
});

// ---------- Grupos ----------

test('grupos: criar, atribuir serviços, renomear, ordenar e excluir (serviços ficam sem grupo)', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  try {
    const links = (await req('POST', '/api/groups', { name: 'Links' })).body;
    const pabx = (await req('POST', '/api/groups', { name: 'PABX' })).body;
    assert.equal((await req('POST', '/api/groups', { name: 'links' })).status, 409); // nome repetido (sem diferenciar maiúsculas)
    assert.equal((await req('POST', '/api/groups', { name: '  ' })).status, 400);

    const a = (await req('POST', '/api/targets', { name: 'Vivo', address: '10.0.0.40', groupId: links.id })).body;
    assert.equal(a.groupId, links.id);
    const b = (await req('POST', '/api/targets', { name: 'PABX TSA', address: '10.0.0.41' })).body;
    assert.equal(b.groupId, null);
    assert.equal((await req('POST', '/api/targets', { name: 'X', address: '10.0.0.42', groupId: 999 })).status, 400);

    // Lista de membros: b entra em PABX
    assert.equal((await req('PUT', `/api/groups/${pabx.id}/members`, { targetIds: [b.id] })).status, 200);
    let ts = (await req('GET', '/api/targets')).body.targets;
    assert.equal(ts.find((t) => t.id === b.id).groupId, pabx.id);

    // Editar sem mandar groupId mantém o grupo; mandar vazio tira do grupo (e registra no histórico)
    await req('PUT', `/api/targets/${b.id}`, { name: 'PABX TSA 2', address: '10.0.0.41' });
    assert.equal(env.store.getTarget(b.id).group_id, pabx.id);
    await req('PUT', `/api/targets/${b.id}`, { name: 'PABX TSA 2', address: '10.0.0.41', groupId: '' });
    assert.equal(env.store.getTarget(b.id).group_id, null);
    assert.match(env.store.listEvents({ targetId: b.id })[0].detail, /grupo PABX → sem grupo/);

    await req('PUT', `/api/groups/${pabx.id}`, { name: 'Telefonia' });
    await req('POST', `/api/groups/${pabx.id}/move`, { direction: 'up' });
    assert.deepEqual((await req('GET', '/api/groups')).body.groups.map((g) => g.name), ['Telefonia', 'Links']);

    assert.equal((await req('DELETE', `/api/groups/${links.id}`)).status, 200);
    assert.equal(env.store.getTarget(a.id).group_id, null); // serviço continua existindo, sem grupo
    assert.equal((await req('DELETE', `/api/groups/${links.id}`)).status, 404);
  } finally {
    env.monitor.stop();
    server.close();
  }
});

// ---------- Alertas ----------

const { Alerter, mergeSettings, publicSettings, loadSettings } = require('../src/alerts');

function fakeFetch() {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  fn.calls = calls;
  return fn;
}

test('alertas: queda e retorno vão para Telegram, Teams e webhook; token nunca volta para o painel', async () => {
  const env = setup();
  const fetchImpl = fakeFetch();
  const alerter = new Alerter({ store: env.store, monitor: env.monitor, fetchImpl, log: { error() {} } });
  env.store.setSetting('alerts', mergeSettings(loadSettings(env.store), {
    telegramToken: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', telegramChatId: '-1001234567890',
    teamsUrl: 'https://exemplo.logic.azure.com/workflows/abc', webhookUrl: 'https://hooks.exemplo.com/x',
  }));
  const pub = publicSettings(loadSettings(env.store));
  assert.equal(JSON.stringify(pub).includes('AAAAAAAA'), false);
  assert.equal(JSON.stringify(pub).includes('/workflows/abc'), false);
  assert.equal(pub.telegram.configured, true);
  assert.equal(pub.teams.host, 'exemplo.logic.azure.com');

  const g = env.store.insertGroup('Sistemas', new Date().toISOString());
  const id = env.store.insertTarget({ name: 'API de Recarga', address: '10.0.0.50', groupId: g }, new Date().toISOString());
  env.queue.set('10.0.0.50', [FAIL, FAIL, FAIL, OK]);
  alerter.start();
  env.monitor.start();
  try {
    await waitFor(() => fetchImpl.calls.length >= 6);
    const tg = fetchImpl.calls.filter((c) => c.url.includes('api.telegram.org'));
    assert.match(tg[0].body.text, /SEM RESPOSTA: API de Recarga/);
    assert.match(tg[0].body.text, /Grupo: Sistemas/);
    assert.equal(tg[0].body.chat_id, '-1001234567890');
    assert.match(tg[1].body.text, /VOLTOU: API de Recarga/);
    const teams = fetchImpl.calls.find((c) => c.url.includes('logic.azure.com'));
    assert.equal(teams.body.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
    const hook = fetchImpl.calls.find((c) => c.url.includes('hooks.exemplo.com'));
    assert.equal(hook.body.service.id, id);
    assert.equal(alerter.lastResult.results.every((r) => r.ok), true);
  } finally {
    alerter.stop();
    env.monitor.stop();
  }
});

test('alertas: com tempo mínimo, serviço que volta antes não gera nenhuma mensagem', async () => {
  const env = setup();
  const fetchImpl = fakeFetch();
  const alerter = new Alerter({ store: env.store, monitor: env.monitor, fetchImpl, log: { error() {} } });
  env.store.setSetting('alerts', mergeSettings(loadSettings(env.store), { webhookUrl: 'https://hooks.exemplo.com/x', delayMinutes: 5 }));
  env.store.insertTarget({ name: 'Oscila', address: '10.0.0.51' }, new Date().toISOString());
  env.queue.set('10.0.0.51', [FAIL, FAIL, FAIL, OK]);
  alerter.start();
  env.monitor.start();
  try {
    await waitFor(() => env.store.listEvents().some((e) => e.type === 'retorno'));
    await sleep(50);
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(alerter.pending.size, 0);
  } finally {
    alerter.stop();
    env.monitor.stop();
  }
});

test('alertas: validação das configurações e API sem expor segredos', async () => {
  assert.throws(() => mergeSettings({}, { telegramToken: 'abc' }), /Token do bot inválido/);
  assert.throws(() => mergeSettings({}, { telegramToken: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAA' }), /Chat ID/);
  assert.throws(() => mergeSettings({}, { teamsUrl: 'ftp://x' }), /https/);
  assert.throws(() => mergeSettings({}, { delayMinutes: 500 }), /0 a 120/);
  // vazio mantém, null remove
  const s = mergeSettings({ webhookUrl: 'https://a.com/x' }, { webhookUrl: '' });
  assert.equal(s.webhookUrl, 'https://a.com/x');
  assert.equal(mergeSettings(s, { webhookUrl: null }).webhookUrl, '');

  const env = setup();
  const fetchImpl = fakeFetch();
  const alerter = new Alerter({ store: env.store, monitor: env.monitor, fetchImpl, log: { error() {} } });
  const app = createApp({ store: env.store, monitor: env.monitor, config: env.config, allowList: buildAllowList('10.0.0.0/8'), alerter });
  const { server, req } = await listen(app);
  try {
    assert.equal((await req('POST', '/api/alerts/test')).status, 400); // nenhum canal
    const put = await req('PUT', '/api/alerts', { webhookUrl: 'https://hooks.exemplo.com/segredo', delayMinutes: 3 });
    assert.equal(put.status, 200);
    assert.equal(JSON.stringify(put.body).includes('segredo'), false);
    assert.equal(put.body.settings.delayMinutes, 3);
    const t = await req('POST', '/api/alerts/test');
    assert.equal(t.status, 200);
    assert.equal(t.body.results[0].ok, true);
    assert.match(fetchImpl.calls[0].body.text, /Teste de alerta/);
  } finally {
    server.close();
  }
});

// ---------- Relatório ----------

const { computeAvailability } = require('../src/report');

test('relatório: disponibilidade, quedas, maior queda e tempo pausado', () => {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  const at = (h) => new Date(base + h * 3600_000).toISOString();
  const events = [
    { type: 'cadastro', at: at(0) },
    { type: 'sem_resposta', at: at(10) }, { type: 'retorno', at: at(11) },   // 1 h fora
    { type: 'pausa', at: at(20) }, { type: 'reativacao', at: at(30) },       // 10 h pausado (não conta)
    { type: 'sem_resposta', at: at(40) }, { type: 'pausa', at: at(41) },     // 1 h fora, depois pausado
    { type: 'reativacao', at: at(43) }, { type: 'retorno', at: at(45) },     // +2 h fora
  ];
  const r = computeAvailability(events, at(0), base, base + 100 * 3600_000);
  assert.equal(r.monitoredMs, (100 - 10 - 2) * 3600_000);
  assert.equal(r.downMs, 4 * 3600_000);
  assert.equal(r.outages, 2);
  assert.equal(r.longestMs, 3 * 3600_000);
  assert.ok(Math.abs(r.availability - (1 - 4 / 88)) < 1e-9);
  assert.equal(r.downAtEnd, false);

  // Período que começa no meio de uma queda e termina com ela aberta
  const open = computeAvailability([{ type: 'sem_resposta', at: at(5) }], at(0), base + 6 * 3600_000, base + 8 * 3600_000);
  assert.equal(open.downMs, 2 * 3600_000);
  assert.equal(open.availability, 0);
  assert.equal(open.downAtEnd, true);
  // Troca de endereço encerra a queda (texto atual e de versões anteriores)
  for (const detail of ['Alterado: verificação ping 10.0.0.1 → ping 10.0.0.2', 'Alterado: endereço 10.0.0.1 → 10.0.0.2']) {
    const e = computeAvailability([{ type: 'sem_resposta', at: at(1) }, { type: 'edicao', at: at(2), detail }], at(0), base, base + 10 * 3600_000);
    assert.equal(e.downMs, 3600_000);
    assert.equal(e.downAtEnd, false);
  }
  // Edição só de nome não encerra
  const n = computeAvailability([{ type: 'sem_resposta', at: at(1) }, { type: 'edicao', at: at(2), detail: 'Alterado: nome "a" → "b"' }], at(0), base, base + 10 * 3600_000);
  assert.equal(n.downAtEnd, true);
  // Antes do cadastro não conta
  const late = computeAvailability([], at(50), base, base + 100 * 3600_000);
  assert.equal(late.monitoredMs, 50 * 3600_000);
});

test('relatório: API agrupa por grupo e usa os testes do período', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  try {
    const now = Date.now();
    const iso = (msAgo) => new Date(now - msAgo).toISOString();
    const g = env.store.insertGroup('Links', iso(0));
    const a = env.store.insertTarget({ name: 'Vivo', address: '10.0.0.60', groupId: g }, iso(10 * 3600_000));
    env.store.insertTarget({ name: 'AD', address: '10.0.0.61' }, iso(10 * 3600_000));
    env.store.addEvent(a, 'sem_resposta', iso(5 * 3600_000), '10.0.0.60', 'x');
    env.store.addEvent(a, 'retorno', iso(4 * 3600_000), '10.0.0.60', 'y');
    env.store.addCheck(a, iso(60_000), true, 10, null, '10.0.0.60');
    env.store.addCheck(a, iso(50_000), false, null, 'erro', '10.0.0.60');
    const r = await req('GET', `/api/report?from=${iso(10 * 3600_000)}&to=${iso(0)}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.rows.map((x) => x.name), ['Vivo', 'AD']); // grupos primeiro, "sem grupo" no fim
    const vivo = r.body.rows[0];
    assert.equal(vivo.group, 'Links');
    assert.equal(vivo.outages, 1);
    assert.ok(Math.abs(vivo.downMs - 3600_000) < 2000);
    assert.equal(vivo.tests, 2);
    assert.equal(vivo.okTests, 1);
    assert.equal(vivo.avgLatencyMs, 10);
    assert.equal((await req('GET', '/api/report?from=x&to=y')).status, 400);
  } finally {
    server.close();
  }
});

test('health: responde 200 com o último teste (público, usado pelo vigia)', async () => {
  const env = setup(':memory:', { adminToken: 'segredo' });
  const { server, req } = await listen(env.app);
  try {
    const r = await req('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal('activeTargets' in r.body, true);
  } finally {
    server.close();
  }
});

test('grupos: arrastar bloco muda só o grupo do serviço', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  try {
    const g = (await req('POST', '/api/groups', { name: 'Rede' })).body;
    const t = (await req('POST', '/api/targets', { name: 'Gateway', address: '10.0.0.70' })).body;
    const moved = await req('POST', `/api/targets/${t.id}/group`, { groupId: g.id });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.groupId, g.id);
    assert.equal(moved.body.name, 'Gateway');
    assert.equal((await req('POST', `/api/targets/${t.id}/group`, { groupId: null })).body.groupId, null);
    assert.equal((await req('POST', `/api/targets/${t.id}/group`, { groupId: 999 })).status, 400);
    assert.equal((await req('POST', '/api/targets/999/group', { groupId: g.id })).status, 404);
  } finally {
    env.monitor.stop();
    server.close();
  }
});

test('ordem: arrastar define a posição dentro do grupo; novos entram no fim', async () => {
  const env = setup();
  const { server, req } = await listen(env.app);
  try {
    const g = (await req('POST', '/api/groups', { name: 'Rede' })).body;
    const mk = async (name, ip) => (await req('POST', '/api/targets', { name, address: ip, groupId: g.id })).body;
    const a = await mk('Zeta', '10.0.1.1');
    const b = await mk('Alfa', '10.0.1.2');
    const c = await mk('Beta', '10.0.1.3');
    const order = async () => (await req('GET', '/api/targets')).body.targets
      .filter((t) => t.groupId === g.id).sort((x, y) => x.position - y.position || x.name.localeCompare(y.name)).map((t) => t.name);
    assert.deepEqual(await order(), ['Zeta', 'Alfa', 'Beta']); // ordem de cadastro, não alfabética

    await req('POST', `/api/targets/${c.id}/group`, { groupId: g.id, beforeId: a.id }); // Beta para o começo
    assert.deepEqual(await order(), ['Beta', 'Zeta', 'Alfa']);
    await req('POST', `/api/targets/${c.id}/group`, { groupId: g.id, beforeId: null }); // Beta para o fim
    assert.deepEqual(await order(), ['Zeta', 'Alfa', 'Beta']);

    // Vindo de outro grupo, entra no lugar indicado
    const d = (await req('POST', '/api/targets', { name: 'Gama', address: '10.0.1.4' })).body;
    await req('POST', `/api/targets/${d.id}/group`, { groupId: g.id, beforeId: b.id });
    assert.deepEqual(await order(), ['Zeta', 'Gama', 'Alfa', 'Beta']);
    // beforeId de outro grupo é ignorado (vai para o fim)
    const e = (await req('POST', '/api/targets', { name: 'Delta', address: '10.0.1.5' })).body;
    await req('POST', `/api/targets/${d.id}/group`, { groupId: g.id, beforeId: e.id });
    assert.deepEqual(await order(), ['Zeta', 'Alfa', 'Beta', 'Gama']);
  } finally {
    env.monitor.stop();
    server.close();
  }
});

test('ordem: banco antigo ganha a coluna de posição em ordem alfabética', () => {
  const file = path.join(os.tmpdir(), `monitor-pos-${process.pid}-${Date.now()}.db`);
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE targets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, address TEXT NOT NULL COLLATE NOCASE UNIQUE,
    type TEXT, paused INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'sem_dados', confirmed_state TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0, status_changed_at TEXT, down_since TEXT, last_check_at TEXT, last_check_ok INTEGER,
    last_check_error TEXT, last_latency_ms REAL, last_success_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO targets (name, address, created_at, updated_at) VALUES ('Zeta', '10.0.0.1', 'x', 'x'), ('Alfa', '10.0.0.2', 'x', 'x');`);
  old.close();
  const store = openDb(file);
  try {
    assert.deepEqual(store.listTargets().map((t) => t.name), ['Alfa', 'Zeta']);
    assert.equal(store.listTargets()[0].check_type, 'ping');
  } finally {
    store.close();
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(file + ext, { force: true });
  }
});
