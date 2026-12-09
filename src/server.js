'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { ValidationError, validateFields, assertAllowed, TYPES } = require('./validation');
const { displayStatus } = require('./monitor');

function createApp({ store, monitor, config, allowList, lookup }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10kb' }));

  const nowIso = () => monitor.now().toISOString();

  function serialize(t) {
    return {
      id: t.id,
      name: t.name,
      address: t.address,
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

  // Cadastro restrito aos responsáveis: com ADMIN_TOKEN definido, toda alteração exige o cabeçalho X-Admin-Token.
  function requireAdmin(req, res, next) {
    if (!config.adminToken) return next();
    const given = Buffer.from(String(req.get('x-admin-token') || ''));
    const expected = Buffer.from(config.adminToken);
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return next();
    res.status(401).json({ error: 'Chave de administração ausente ou incorreta.', adminRequired: true });
  }

  const api = express.Router();

  api.get('/config', (req, res) => {
    res.json({
      adminRequired: !!config.adminToken,
      refreshMs: config.refreshMs,
      intervalMs: config.intervalMs,
      timeoutMs: config.timeoutMs,
      failThreshold: config.failThreshold,
      types: TYPES,
    });
  });

  api.get('/health', (req, res) => res.json({ ok: true, time: nowIso() }));

  api.get('/targets', (req, res) => {
    res.json({ serverTime: nowIso(), targets: store.listTargets().map(serialize) });
  });

  api.get('/events', (req, res) => {
    const targetId = req.query.targetId ? Number(req.query.targetId) : undefined;
    res.json({ events: store.listEvents({ targetId, limit: req.query.limit }) });
  });

  api.post('/targets', requireAdmin, async (req, res) => {
    const data = validateFields(req.body);
    assertUnique(data.address);
    await assertAllowed(data.address, allowList, lookup);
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

  api.put('/targets/:id', requireAdmin, async (req, res) => {
    const t = getOr404(req.params.id);
    const data = validateFields(req.body);
    const addressChanged = data.address !== t.address;
    const now = nowIso();
    const fields = { name: data.name, type: data.type };
    const changes = [];
    if (data.name !== t.name) changes.push(`nome "${t.name}" → "${data.name}"`);
    if ((data.type || null) !== (t.type || null)) changes.push(`tipo ${t.type || '—'} → ${data.type || '—'}`);
    if (addressChanged) {
      assertUnique(data.address, t.id);
      await assertAllowed(data.address, allowList, lookup);
      changes.push(`endereço ${t.address} → ${data.address}`);
      Object.assign(fields, {
        address: data.address,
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

  api.post('/targets/:id/pause', requireAdmin, (req, res) => {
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

  api.post('/targets/:id/resume', requireAdmin, (req, res) => {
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
