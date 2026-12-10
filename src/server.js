'use strict';
const path = require('node:path');
const express = require('express');
const { ValidationError, validateFields, assertAllowed, TYPES } = require('./validation');
const { displayStatus } = require('./monitor');
const { createAuth } = require('./auth');
const { loadSettings, mergeSettings, publicSettings } = require('./alerts');
const { computeAvailability } = require('./report');

function createApp({ store, monitor, config, allowList, lookup, alerter = null }) {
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
      groupId: t.group_id ?? null,
      position: t.position ?? 0,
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

  /** groupId vindo do formulário: vazio = sem grupo; senão precisa existir. */
  function parseGroupId(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const g = store.getGroup(Number(raw));
    if (!g) throw new ValidationError('groupId', 'Grupo não encontrado. Recarregue a página.');
    return g.id;
  }

  function validateGroupName(raw, exceptId) {
    const name = String(raw ?? '').trim();
    if (!name) throw new ValidationError('name', 'Informe o nome do grupo.');
    if (name.length > 60) throw new ValidationError('name', 'O nome do grupo deve ter no máximo 60 caracteres.');
    const other = store.findGroupByName(name);
    if (other && other.id !== exceptId) throw new ValidationError('name', `Já existe um grupo chamado "${other.name}".`, 409);
    return name;
  }

  function getGroupOr404(id) {
    const g = store.getGroup(Number(id));
    if (!g) throw new ValidationError(null, 'Grupo não encontrado.', 404);
    return g;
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
      alertsAvailable: !!alerter,
    });
  });

  // Saúde do monitor (sem login, para o vigia externo): 503 se os testes pararam de rodar.
  api.get('/health', (req, res) => {
    const active = store.listTargets().filter((t) => !t.paused);
    const last = active.reduce((m, t) => (t.last_check_at && t.last_check_at > m ? t.last_check_at : m), '');
    const stale = active.length > 0 && (!last || monitor.now().getTime() - Date.parse(last) > config.staleMs);
    // Logo após iniciar ainda não há testes: dá um tempo antes de acusar problema.
    const warmingUp = process.uptime() * 1000 < config.staleMs;
    const ok = !stale || warmingUp;
    res.status(ok ? 200 : 503).json({ ok, time: nowIso(), lastCheckAt: last || null, activeTargets: active.length });
  });

  // ---------- Grupos ----------
  api.get('/groups', (req, res) => res.json({ groups: store.listGroups() }));

  api.post('/groups', (req, res) => {
    const name = validateGroupName(req.body?.name);
    const id = store.insertGroup(name, nowIso());
    monitor.notify(null, 'grupos');
    res.status(201).json(store.getGroup(id));
  });

  api.put('/groups/:id', (req, res) => {
    const g = getGroupOr404(req.params.id);
    store.renameGroup(g.id, validateGroupName(req.body?.name, g.id));
    monitor.notify(null, 'grupos');
    res.json(store.getGroup(g.id));
  });

  api.post('/groups/:id/move', (req, res) => {
    const g = getGroupOr404(req.params.id);
    store.moveGroup(g.id, req.body?.direction === 'up' ? -1 : 1);
    monitor.notify(null, 'grupos');
    res.json({ groups: store.listGroups() });
  });

  api.put('/groups/:id/members', (req, res) => {
    const g = getGroupOr404(req.params.id);
    const raw = req.body?.targetIds;
    if (!Array.isArray(raw) || raw.length > 1000) throw new ValidationError(null, 'Lista de serviços inválida.');
    const ids = raw.map(Number);
    if (ids.some((id) => !store.getTarget(id))) throw new ValidationError(null, 'Algum serviço da lista não existe mais. Recarregue a página.');
    store.setGroupMembers(g.id, ids, nowIso());
    monitor.notify(null, 'grupos');
    res.json({ ok: true });
  });

  api.delete('/groups/:id', (req, res) => {
    const g = getGroupOr404(req.params.id);
    store.deleteGroup(g.id);
    monitor.notify(null, 'grupos');
    res.json({ ok: true });
  });

  // ---------- Alertas ----------
  api.get('/alerts', (req, res) => {
    if (!alerter) return res.json({ available: false });
    res.json({ available: true, settings: publicSettings(loadSettings(store)), lastResult: alerter.lastResult });
  });

  api.put('/alerts', (req, res) => {
    if (!alerter) throw new ValidationError(null, 'Alertas indisponíveis nesta instalação.', 404);
    const next = mergeSettings(loadSettings(store), req.body || {});
    store.setSetting('alerts', next);
    res.json({ available: true, settings: publicSettings(next), lastResult: alerter.lastResult });
  });

  api.post('/alerts/test', async (req, res) => {
    if (!alerter) throw new ValidationError(null, 'Alertas indisponíveis nesta instalação.', 404);
    res.json(await alerter.sendTest());
  });

  // ---------- Relatório de disponibilidade ----------
  api.get('/report', (req, res) => {
    const nowMs = monitor.now().getTime();
    const fromMs = Date.parse(req.query.from);
    let toMs = Date.parse(req.query.to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
      throw new ValidationError(null, 'Período inválido.');
    }
    if (toMs - fromMs > 400 * 86400_000) throw new ValidationError(null, 'Escolha um período de até 1 ano.');
    toMs = Math.min(toMs, nowMs);
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(Math.max(toMs, fromMs)).toISOString();
    const stats = new Map(store.checkStats(fromIso, toIso).map((r) => [r.target_id, r]));
    const groups = new Map(store.listGroups().map((g) => [g.id, g]));
    const rows = store.listTargets()
      .filter((t) => Date.parse(t.created_at) < toMs)
      .map((t) => {
        const a = computeAvailability(store.listEventsUntil(t.id, toIso), t.created_at, fromMs, Math.max(toMs, fromMs));
        const c = stats.get(t.id);
        const g = t.group_id ? groups.get(t.group_id) : null;
        return {
          id: t.id,
          name: t.name,
          address: t.address,
          checkType: t.check_type || 'ping',
          groupId: g ? g.id : null,
          group: g ? g.name : null,
          groupPosition: g ? g.position : Number.MAX_SAFE_INTEGER,
          position: t.position ?? 0,
          paused: !!t.paused,
          ...a,
          tests: c ? c.tests : 0,
          okTests: c ? c.ok_tests : 0,
          avgLatencyMs: c && c.avg_latency !== null ? Math.round(c.avg_latency * 10) / 10 : null,
        };
      })
      .sort((x, y) => x.groupPosition - y.groupPosition || x.position - y.position || x.name.localeCompare(y.name, 'pt-BR'));
    res.json({ from: fromIso, to: toIso, groups: store.listGroups().map((x) => ({ id: x.id, name: x.name })), checksSince: store.oldestCheckAt(), retentionDays: config.checkRetentionDays, rows });
  });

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
    data.groupId = parseGroupId(req.body?.groupId);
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
    const groupId = 'groupId' in (req.body || {}) ? parseGroupId(req.body.groupId) : (t.group_id ?? null);
    const fields = { name: data.name, type: data.type, group_id: groupId };
    const changes = [];
    if (groupId !== (t.group_id ?? null)) {
      fields.position = store.nextPosition(); // trocou de grupo pelo formulário: entra no fim
      const gName = (id) => (id ? store.getGroup(id)?.name || '?' : 'sem grupo');
      changes.push(`grupo ${gName(t.group_id)} → ${gName(groupId)}`);
    }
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

  // Arrastar no painel: põe o serviço no grupo (null = sem grupo), antes de "beforeId" ou no fim.
  api.post('/targets/:id/group', (req, res) => {
    const t = getOr404(req.params.id);
    const groupId = parseGroupId(req.body?.groupId);
    let beforeId = req.body?.beforeId ? Number(req.body.beforeId) : null;
    if (beforeId === t.id) beforeId = null;
    if (beforeId) {
      const b = store.getTarget(beforeId);
      if (!b || (b.group_id ?? null) !== groupId) beforeId = null; // referência inválida: vai para o fim
    }
    store.moveTarget(t.id, groupId, beforeId, nowIso());
    monitor.notify(t.id, 'grupos');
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
