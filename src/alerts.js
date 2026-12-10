'use strict';
const { ValidationError } = require('./validation');

/**
 * Alertas: quando um serviço fica "Sem resposta" (e quando volta), manda mensagem
 * para os canais configurados no painel: Telegram, Microsoft Teams (Workflows) e/ou
 * um webhook genérico (Slack, Google Chat, Discord, Mattermost, Rocket.Chat...).
 */

const DEFAULTS = {
  telegramToken: '',
  telegramChatId: '',
  teamsUrl: '',
  webhookUrl: '',
  delayMinutes: 0, // só alerta se continuar sem resposta por esse tempo (evita alerta de oscilação)
  notifyRecovery: true,
  notifyStart: true,
};
const SEND_TIMEOUT_MS = 10_000;

function loadSettings(store) {
  return { ...DEFAULTS, ...(store.getSetting('alerts', {}) || {}) };
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return ''; }
}

/** O que o painel pode ver: nunca devolve o token nem a URL completa (que funcionam como senha). */
function publicSettings(s) {
  return {
    telegram: { configured: !!(s.telegramToken && s.telegramChatId), chatId: s.telegramChatId || '' },
    teams: { configured: !!s.teamsUrl, host: hostOf(s.teamsUrl) },
    webhook: { configured: !!s.webhookUrl, host: hostOf(s.webhookUrl) },
    delayMinutes: s.delayMinutes,
    notifyRecovery: s.notifyRecovery,
    notifyStart: s.notifyStart,
  };
}

function checkUrl(field, value) {
  let u;
  try { u = new URL(value); } catch { throw new ValidationError(field, 'URL inválida. Cole o endereço completo, começando com https://'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ValidationError(field, 'A URL deve começar com https://');
  return u.toString();
}

/**
 * Aplica as alterações enviadas pelo painel.
 * Campo secreto ausente ou vazio = manter o atual; null = remover.
 */
function mergeSettings(current, body = {}) {
  const next = { ...current };
  const secret = (key, validate) => {
    if (!(key in body) || body[key] === undefined || body[key] === '') return;
    if (body[key] === null) { next[key] = ''; return; }
    next[key] = validate(String(body[key]).trim());
  };
  secret('telegramToken', (v) => {
    if (!/^\d{5,}:[\w-]{20,}$/.test(v)) throw new ValidationError('telegramToken', 'Token do bot inválido. Ele tem o formato 123456789:ABC... (fornecido pelo @BotFather).');
    return v;
  });
  if ('telegramChatId' in body) {
    const v = String(body.telegramChatId ?? '').trim();
    if (v && !/^(-?\d{3,}|@[A-Za-z]\w{3,})$/.test(v)) {
      throw new ValidationError('telegramChatId', 'Chat ID inválido. Use o número do grupo/conversa (ex.: -1001234567890) ou @nomedocanal.');
    }
    next.telegramChatId = v;
  }
  secret('teamsUrl', (v) => checkUrl('teamsUrl', v));
  secret('webhookUrl', (v) => checkUrl('webhookUrl', v));
  if ('delayMinutes' in body) {
    const n = Number(body.delayMinutes);
    if (!Number.isInteger(n) || n < 0 || n > 120) throw new ValidationError('delayMinutes', 'Informe de 0 a 120 minutos.');
    next.delayMinutes = n;
  }
  if ('notifyRecovery' in body) next.notifyRecovery = !!body.notifyRecovery;
  if ('notifyStart' in body) next.notifyStart = !!body.notifyStart;
  if (next.telegramToken && !next.telegramChatId) {
    throw new ValidationError('telegramChatId', 'Informe também o Chat ID do Telegram.');
  }
  return next;
}

const fmt = (iso) => new Date(iso).toLocaleString('pt-BR');
function duration(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'menos de 1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return m ? `${h} h ${m} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} d ${h % 24} h`;
}

/** Mensagem neutra (título + campos) convertida para o formato de cada canal. */
function toTelegram(msg) {
  return [msg.title, ...msg.facts.map(([k, v]) => `${k}: ${v}`)].join('\n');
}
function toTeams(msg) {
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard',
        version: '1.4',
        body: [
          { type: 'TextBlock', text: msg.title, weight: 'Bolder', size: 'Medium', wrap: true, color: msg.color },
          { type: 'FactSet', facts: msg.facts.map(([title, value]) => ({ title, value: String(value) })) },
        ],
      },
    }],
  };
}
function toWebhook(msg) {
  const text = toTelegram(msg);
  return { text, content: text, event: msg.event, at: msg.at, service: msg.service || null };
}

class Alerter {
  constructor({ store, monitor, fetchImpl = globalThis.fetch, log = console, now = () => new Date() }) {
    this.store = store;
    this.monitor = monitor;
    this.fetch = fetchImpl;
    this.log = log;
    this.now = now;
    this.pending = new Map(); // targetId -> timer (queda aguardando o tempo mínimo)
    this.lastResult = null;
    this.onStatus = (ev) => this.handle(ev).catch((e) => this.log.error('[alertas] erro:', e));
  }

  start() {
    this.monitor.on('status', this.onStatus);
  }

  stop() {
    this.monitor.off('status', this.onStatus);
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  settings() {
    return loadSettings(this.store);
  }

  channels(s = this.settings()) {
    const list = [];
    if (s.telegramToken && s.telegramChatId) list.push('telegram');
    if (s.teamsUrl) list.push('teams');
    if (s.webhookUrl) list.push('webhook');
    return list;
  }

  serviceInfo(target) {
    const group = target.group_id ? this.store.getGroup(target.group_id) : null;
    return { id: target.id, name: target.name, address: target.address, group: group ? group.name : null };
  }

  downMessage(target, detail, at) {
    const service = this.serviceInfo(target);
    return {
      event: 'sem_resposta', at, service, color: 'Attention',
      title: `🔴 SEM RESPOSTA: ${target.name}`,
      facts: [
        ['Endereço', target.address],
        ...(service.group ? [['Grupo', service.group]] : []),
        ['Desde', fmt(target.down_since || at)],
        ['Motivo', detail || 'Sem resposta'],
      ],
    };
  }

  async handle({ target, type, detail, at }) {
    const s = this.settings();
    if (!this.channels(s).length) return;
    if (type === 'sem_resposta') {
      const fire = () => {
        this.pending.delete(target.id);
        const fresh = this.store.getTarget(target.id);
        if (!fresh || fresh.paused || fresh.confirmed_state !== 'sem_resposta') return Promise.resolve();
        return this.send(this.downMessage({ ...fresh, down_since: fresh.down_since || at }, detail, at), s);
      };
      if (s.delayMinutes > 0) {
        clearTimeout(this.pending.get(target.id));
        const timer = setTimeout(() => fire().catch((e) => this.log.error('[alertas] erro:', e)), s.delayMinutes * 60_000);
        timer.unref?.();
        this.pending.set(target.id, timer);
        return;
      }
      await fire();
    } else if (type === 'retorno') {
      if (this.pending.has(target.id)) {
        // Voltou antes do tempo mínimo: não manda nada (nem a queda, nem o retorno).
        clearTimeout(this.pending.get(target.id));
        this.pending.delete(target.id);
        return;
      }
      if (!s.notifyRecovery) return;
      const service = this.serviceInfo(target);
      const since = target.down_since;
      await this.send({
        event: 'retorno', at, service, color: 'Good',
        title: `🟢 VOLTOU: ${target.name}`,
        facts: [
          ['Endereço', target.address],
          ...(service.group ? [['Grupo', service.group]] : []),
          ...(since ? [['Ficou fora', `${duration(Date.parse(at) - Date.parse(since))} (desde ${fmt(since)})`]] : []),
          ['Situação', detail || 'Voltou a responder'],
        ],
      }, s);
    }
  }

  /** Aviso de que o monitor (re)iniciou; diz desde quando estava parado, se souber. */
  async notifyStart(lastCheckAt) {
    const s = this.settings();
    if (!s.notifyStart || !this.channels(s).length) return;
    const at = this.now().toISOString();
    const facts = [['Iniciado em', fmt(at)]];
    if (lastCheckAt) {
      facts.push(['Último teste antes de parar', fmt(lastCheckAt)]);
      facts.push(['Tempo parado', duration(Date.parse(at) - Date.parse(lastCheckAt))]);
    }
    await this.send({ event: 'monitor_iniciado', at, color: 'Accent', title: '🔵 Monitoramento de Serviços iniciado', facts }, s);
  }

  async sendTest() {
    const s = this.settings();
    if (!this.channels(s).length) throw new ValidationError(null, 'Nenhum canal configurado. Preencha e salve um canal antes de testar.');
    const at = this.now().toISOString();
    return this.send({
      event: 'teste', at, color: 'Accent',
      title: '✅ Teste de alerta do Monitoramento de Serviços',
      facts: [['Enviado em', fmt(at)], ['Situação', 'Se você recebeu esta mensagem, os alertas estão funcionando.']],
    }, s);
  }

  async post(url, payload) {
    const res = await this.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      let why = '';
      try { const body = await res.json(); why = body.description || body.error?.message || body.message || ''; } catch { /* sem corpo */ }
      throw new Error(`HTTP ${res.status}${why ? `: ${why}` : ''}`);
    }
  }

  /** Envia para todos os canais configurados; um canal com erro não impede os outros. */
  async send(msg, s = this.settings()) {
    const jobs = {
      telegram: () => this.post(`https://api.telegram.org/bot${s.telegramToken}/sendMessage`, {
        chat_id: s.telegramChatId, text: toTelegram(msg), disable_web_page_preview: true,
      }),
      teams: () => this.post(s.teamsUrl, toTeams(msg)),
      webhook: () => this.post(s.webhookUrl, toWebhook(msg)),
    };
    const names = this.channels(s);
    const results = await Promise.allSettled(names.map((n) => jobs[n]()));
    const out = names.map((channel, i) => ({
      channel,
      ok: results[i].status === 'fulfilled',
      error: results[i].status === 'rejected' ? cleanError(results[i].reason, s) : null,
    }));
    for (const r of out) {
      if (!r.ok) this.log.error(`[alertas] falha ao enviar para ${r.channel}: ${r.error}`);
    }
    this.lastResult = { at: this.now().toISOString(), event: msg.event, title: msg.title, results: out };
    return this.lastResult;
  }
}

/** Mensagem de erro sem o token (a URL do Telegram contém o token). */
function cleanError(err, s) {
  let m = err && err.name === 'TimeoutError' ? 'tempo limite excedido' : String((err && err.message) || err);
  if (err && err.cause && err.cause.code) m += ` (${err.cause.code})`;
  for (const secret of [s.telegramToken, s.teamsUrl, s.webhookUrl]) {
    if (secret) m = m.split(secret).join('***');
  }
  return m;
}

module.exports = { Alerter, loadSettings, mergeSettings, publicSettings, duration, toTeams };
