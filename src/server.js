'use strict';
const path = require('node:path');
const express = require('express');
const { ValidationError, validateFields, assertAllowed, TYPES } = require('./validation');
const { displayStatus } = require('./monitor');
const { createAuth } = require('./auth');

function createApp({ store, monitor, config, allowList, lookup }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10kb' }));

  // Login: com senha configurada, todo o painel (página, API e tempo real) exige sessão.
  const auth = createAuth({ password: config.adminToken });
  app.use(auth.guard);
  app.post('/api/login', auth.login);
  app.post('/api/logout', auth.logout);

  const nowIso = () => monitor.now().toISOString();

  function serialize(t) {
    return {
      id: t.id,
      name: t.name,
      address: t.address,
      checkType: t.check_type || 'ping',
      type: t.type,
      paused: !!t.paused,
      status: displayStatus(t, monitor.now().getTime(), config.staleMs),
      consecutiveFailures: t.consecutive_failures,
      lastCheckAt: t.last_check_at,
      lastCheckOk: t.last_check_ok === null ? null : !!t.last_check_ok,
      lastCheckError: t.last_check_error,
      lastLatencyMs: t.last_latency_ms,
      lastSuccessAt: t.last_success_at,
      downSince: t.down_since,
      statusChangedAt: t.status_changed_at,
    };
  }

  function getOr404(id) {
    const t = store.getTarget(Number(id));
    if (!t) throw new ValidationError(null, 'Equipamento não encontrado.', 404);
    return t;
  }

  function assertUnique(address, exceptId) {
    const other = store.findByAddress(address);
    if (other && other.id !== exceptId) {
      throw new ValidationError('address', `O endereço ${address} já está cadastrado como "${other.name}".`, 409);
    }
  }

  const api = express.Router();

  api.get('/config', (req, res) => {
    res.json({
      loginEnabled: auth.enabled,
      refreshMs: config.refreshMs,
      intervalMs: config.intervalMs,
      timeoutMs: config.timeoutMs,
      httpTimeoutMs: config.httpTimeoutMs,
      failThreshold: config.failThreshold,
      types: TYPES,
    });
  });

  api.get('/health', (req, res) => res.json({ ok: true, time: nowIso() }));

  api.get('/targets', (req, res) => {
    res.json({ serverTime: nowIso(), targets: store.listTargets().map(serialize) });
  });

  // Latência para os gráficos: agrega os testes do período em até MAX_BUCKETS intervalos por alvo.
  const RANGES = { 15: true, 60: true, 360: true, 1440: true };
  const MAX_BUCKETS = 180;
  api.get('/latency', (req, res) => {
    const minutes = RANGES[Number(req.query.minutes)] ? Number(req.query.minutes) : 60;
    const toMs = monitor.now().getTime();
    const fromMs = toMs - minutes * 60_000;
    const bucketMs = Math.max(config.intervalMs, Math.ceil((minutes * 60_000) / MAX_BUCKETS));
    const series = new Map(); // targetId -> Map(bucketIndex -> agg)
    const onlyId = req.query.targetId ? Number(req.query.targetId) : null;
    for (const c of store.listChecksSince(new Date(fromMs).toISOString())) {
      if (onlyId && c.target_id !== onlyId) continue;
      const t = Date.parse(c.at);
      const i = Math.floor((t - fromMs) / bucketMs);
      if (!series.has(c.target_id)) series.set(c.target_id, new Map());
      const buckets = series.get(c.target_id);
      let b = buckets.get(i);
      if (!b) buckets.set(i, (b = { t: fromMs + i * bucketMs, n: 0, fail: 0, sum: 0, okN: 0, max: null }));
      b.n++;
      if (c.ok && c.latency_ms !== null) {
        b.okN++;
        b.sum += c.latency_ms;
        b.max = b.max === null ? c.latency_ms : Math.max(b.max, c.latency_ms);
      } else if (!c.ok) {
        b.fail++;
      }
    }
    const out = {};
    for (const [id, buckets] of series) {
      out[id] = [...buckets.values()]
        .sort((a, b) => a.t - b.t)
        .map((b) => ({
          t: new Date(b.t).toISOString(),
          avg: b.okN ? Math.round((b.sum / b.okN) * 10) / 10 : null,
          max: b.max,
          tests: b.n,
          fails: b.fail,
        }));
    }
    res.json({ from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), bucketMs, series: out });
  });

  api.get('/events', (req, res) => {
    const targetId = req.query.targetId ? Number(req.query.targetId) : undefined;
    const includeChecks = req.query.pings === '1' || req.query.pings === 'true';
    res.json({ events: store.listTimeline({ targetId, limit: req.query.limit, includeChecks }) });
  });

  api.post('/targets', async (req, res) => {
    const data = validateFields(req.body);
    assertUnique(data.address);
    await assertAllowed(data.host, allowList, lookup);
    const now = nowIso();
    const id = store.tx(() => {
      const newId = store.insertTarget(data, now);
      store.addEvent(newId, 'cadastro', now, data.address, `Cadastrado como "${data.name}"`);
      return newId;
    });
    monitor.restart(id);
    monitor.notify(id, 'cadastro');
    res.status(201).json(serialize(store.getTarget(id)));
  });

  api.put('/targets/:id', async (req, res) => {
    const t = getOr404(req.params.id);
    const data = validateFields(req.body);
    const addressChanged = data.address !== t.address || data.checkType !== (t.check_type || 'ping');
    const now = nowIso();
    const fields = { name: data.name, type: data.type };
    const changes = [];
    if (data.name !== t.name) changes.push(`nome "${t.name}" → "${data.name}"`);
    if ((data.type || null) !== (t.type || null)) changes.push(`tipo ${t.type || '—'} → ${data.type || '—'}`);
    if (addressChanged) {
      assertUnique(data.address, t.id);
      await assertAllowed(data.host, allowList, lookup);
      changes.push(`verificação ${t.check_type || 'ping'} ${t.address} → ${data.checkType} ${data.address}`);
      Object.assign(fields, {
        address: data.address,
        check_type: data.checkType,
        status: 'sem_dados',
        confirmed_state: null,
        consecutive_failures: 0,
        status_changed_at: now,
        down_since: null,
        last_check_at: null,
        last_check_ok: null,
        last_check_error: null,
        last_latency_ms: null,
        last_success_at: null,
      });
    }
    store.tx(() => {
      store.updateTarget(t.id, fields, now);
      if (changes.length) store.addEvent(t.id, 'edicao', now, data.address, `Alterado: ${changes.join('; ')}`);
    });
    if (addressChanged) {
      if (t.paused) monitor.cancel(t.id);
      else monitor.restart(t.id);
    }
    monitor.notify(t.id, 'edicao');
    res.json(serialize(store.getTarget(t.id)));
  });

  api.post('/targets/:id/pause', (req, res) => {
    const t = getOr404(req.params.id);
    if (!t.paused) {
      const now = nowIso();
      monitor.cancel(t.id);
      store.tx(() => {
        store.updateTarget(t.id, { paused: 1, consecutive_failures: 0 }, now);
        store.addEvent(t.id, 'pausa', now, t.address, 'Pausado pelo responsável');
      });
      monitor.notify(t.id, 'pausa');
    }
    res.json(serialize(store.getTarget(t.id)));
  });

  api.post('/targets/:id/resume', (req, res) => {
    const t = getOr404(req.params.id);
    if (t.paused) {
      const now = nowIso();
      store.tx(() => {
        store.updateTarget(t.id, { paused: 0, status: 'sem_dados', consecutive_failures: 0, status_changed_at: now }, now);
        store.addEvent(t.id, 'reativacao', now, t.address, 'Reativado; aguardando novo teste');
      });
      monitor.restart(t.id);
      monitor.notify(t.id, 'reativacao');
    }
    res.json(serialize(store.getTarget(t.id)));
  });

  // Tempo real (Server-Sent Events): o painel recebe um aviso a cada resultado de ping ou alteração.
  api.get('/stream', (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // evita buffer em proxy reverso (nginx)
    });
    res.flushHeaders();
    res.write('retry: 5000\n\n');
    const onChange = (ev) => res.write(`event: change\ndata: ${JSON.stringify(ev)}\n\n`);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
    monitor.on('change', onChange);
    req.on('close', () => {
      clearInterval(heartbeat);
      monitor.off('change', onChange);
    });
  });

  app.use('/api', api);
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

  // Tratamento de erros (Express 5 encaminha erros de handlers async).
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof ValidationError) {
      return res.status(err.status).json({ error: err.message, field: err.field });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Requisição inválida.' });
    }
    if (err && /UNIQUE constraint failed: targets.address/.test(err.message)) {
      return res.status(409).json({ error: 'Este endereço já está cadastrado.', field: 'address' });
    }
    console.error('[http] erro inesperado:', err);
    res.status(500).json({ error: 'Erro interno no monitor.' });
  });

  return app;
}

module.exports = { createApp };
