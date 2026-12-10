'use strict';
const { EventEmitter } = require('node:events');

/**
 * Regras de status (função pura): recebe o alvo como está no banco e o resultado de um ping,
 * devolve os campos a gravar e os eventos a registrar.
 */
function applyResult(target, result, nowIso, failThreshold = 3) {
  const fields = {
    last_check_at: nowIso,
    last_check_ok: result.ok ? 1 : 0,
    last_check_error: result.ok ? null : result.error || 'Sem resposta',
  };
  const events = [];

  if (result.ok) {
    fields.consecutive_failures = 0;
    fields.last_latency_ms = result.latencyMs;
    fields.last_success_at = nowIso;
    if (target.status !== 'respondendo') {
      fields.status = 'respondendo';
      fields.status_changed_at = nowIso;
    }
    if (target.confirmed_state === 'sem_resposta') {
      events.push({ type: 'retorno', detail: `Voltou a responder (${formatMs(result.latencyMs)})` });
    }
    if (target.confirmed_state !== 'respondendo') fields.confirmed_state = 'respondendo';
    fields.down_since = null;
  } else {
    const failures = (target.consecutive_failures || 0) + 1;
    fields.consecutive_failures = failures;
    // 1 ou 2 falhas mantêm o estado anterior; a 3ª confirma "Sem resposta".
    if (failures >= failThreshold && target.status !== 'sem_resposta') {
      fields.status = 'sem_resposta';
      fields.status_changed_at = nowIso;
      if (target.confirmed_state !== 'sem_resposta') {
        fields.confirmed_state = 'sem_resposta';
        fields.down_since = nowIso;
        events.push({
          type: 'sem_resposta',
          detail: `${failures} testes consecutivos sem resposta (${fields.last_check_error})`,
        });
      }
      // Se já estava confirmado como "Sem resposta" (ex.: antes de reiniciar), mantém down_since e não repete o evento.
    }
  }
  return { fields, events };
}

function formatMs(ms) {
  if (ms === null || ms === undefined) return '? ms';
  return ms < 1 ? '<1 ms' : `${Math.round(ms)} ms`;
}

/** Status exibido no painel. */
function displayStatus(target, nowMs, staleMs) {
  if (target.paused) return 'pausado';
  if (target.status === 'sem_dados') return 'sem_dados';
  const last = target.last_check_at ? Date.parse(target.last_check_at) : NaN;
  if (!Number.isFinite(last) || nowMs - last > staleMs) return 'sem_dados';
  return target.status;
}

/**
 * Agendador: um ciclo independente por alvo. Cada mudança de ciclo de vida
 * (cadastro, troca de endereço, pausa, reativação) incrementa a "geração" do alvo,
 * descartando resultados de pings que ainda estavam em andamento.
 */
class Monitor extends EventEmitter {
  constructor({
    store, pinger, intervalMs, timeoutMs, failThreshold = 3, checkRetentionDays = 30, now = () => new Date(), log = console,
  }) {
    super();
    this.checkRetentionDays = checkRetentionDays;
    this.pruneTimer = null;
    this.setMaxListeners(0);
    this.store = store;
    this.pinger = pinger;
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.failThreshold = failThreshold;
    this.now = now;
    this.log = log;
    this.timers = new Map();
    this.generations = new Map();
    this.inFlight = new Set();
    this.running = false;
  }

  start() {
    this.running = true;
    this.store.resetRuntimeState();
    for (const t of this.store.listTargets()) {
      if (!t.paused) this.restart(t.id);
    }
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), 6 * 3600_000);
    this.pruneTimer.unref?.();
  }

  /** Apaga pings mais antigos que checkRetentionDays (0 = guardar para sempre). Eventos nunca são apagados. */
  prune() {
    if (!this.checkRetentionDays) return;
    try {
      const cutoff = new Date(this.now().getTime() - this.checkRetentionDays * 86400_000).toISOString();
      const n = this.store.pruneChecks(cutoff);
      if (n) this.log.info?.(`[monitor] ${n} registros de ping com mais de ${this.checkRetentionDays} dias removidos`);
    } catch (e) {
      this.log.error(`[monitor] erro ao limpar pings antigos:`, e);
    }
  }

  stop() {
    this.running = false;
    clearInterval(this.pruneTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Cancela o ciclo atual do alvo e agenda um teste imediato. */
  restart(id) {
    this.cancel(id);
    if (this.running) this.schedule(id, 0);
  }

  cancel(id) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.generations.set(id, (this.generations.get(id) || 0) + 1);
  }

  schedule(id, delayMs) {
    const gen = this.generations.get(id) || 0;
    const timer = setTimeout(() => this.check(id, gen), delayMs);
    this.timers.set(id, timer);
  }

  async check(id, gen) {
    if (!this.running || this.generations.get(id) !== gen) return;
    const target = this.store.getTarget(id);
    if (!target || target.paused) return;
    const started = Date.now();
    const key = `${id}:${gen}`;
    this.inFlight.add(key);
    let result;
    try {
      result = await this.pinger(target.address, this.timeoutMs, target);
    } catch (e) {
      result = { ok: false, latencyMs: null, error: e.message || 'Erro ao executar ping' };
    } finally {
      this.inFlight.delete(key);
    }
    // Descarta se o alvo foi editado/pausado/reativado enquanto o ping rodava.
    if (!this.running || this.generations.get(id) !== gen) return;
    try {
      const fresh = this.store.getTarget(id);
      if (!fresh || fresh.paused || fresh.address !== target.address || fresh.check_type !== target.check_type) return;
      this.record(fresh, result);
    } catch (e) {
      this.log.error(`[monitor] erro ao gravar resultado do alvo ${id}:`, e);
    }
    const elapsed = Date.now() - started;
    if (this.running && this.generations.get(id) === gen) {
      this.schedule(id, Math.max(0, this.intervalMs - elapsed));
    }
  }

  record(target, result) {
    const nowIso = this.now().toISOString();
    const { fields, events } = applyResult(target, result, nowIso, this.failThreshold);
    this.store.tx(() => {
      this.store.updateTarget(target.id, fields, nowIso);
      this.store.addCheck(target.id, nowIso, result.ok, result.latencyMs, fields.last_check_error, target.address);
      for (const ev of events) this.store.addEvent(target.id, ev.type, nowIso, target.address, ev.detail);
    });
    for (const ev of events) this.log.info?.(`[monitor] ${target.name} (${target.address}): ${ev.type} - ${ev.detail}`);
    // Mudança de status confirmada (usado pelos alertas). target = estado anterior (tem down_since).
    for (const ev of events) this.emit('status', { target, type: ev.type, detail: ev.detail, at: nowIso });
    this.notify(target.id, events.length ? 'status' : 'check');
  }

  /** Avisa os painéis conectados (tempo real) que algo mudou. */
  notify(targetId, reason) {
    this.emit('change', { targetId, reason, at: this.now().toISOString() });
  }

  /** Aguarda os pings em andamento (útil em testes). */
  idle() {
    return this.inFlight.size === 0;
  }
}

module.exports = { Monitor, applyResult, displayStatus };
