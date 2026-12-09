'use strict';
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const { ping } = require('./pinger');

const CHECK_TYPES = ['ping', 'tcp', 'http'];

const elapsedMs = (start) => Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10;

function networkError(err) {
  switch (err && err.code) {
    case 'ECONNREFUSED': return 'Conexão recusada (porta fechada)';
    case 'ENOTFOUND':
    case 'EAI_AGAIN': return 'Hostname não resolvido';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH': return 'Destino inacessível';
    case 'ECONNRESET': return 'Conexão encerrada pelo destino';
    case 'ETIMEDOUT':
    case 'TIMEOUT': return 'Tempo limite excedido';
    default: return (err && (err.code || err.message)) || 'Falha na conexão';
  }
}

/** "host:porta" ou "[ipv6]:porta" -> { host, port } */
function splitHostPort(address) {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(address) || /^([^:]+):(\d+)$/.exec(address);
  if (!m) return null;
  return { host: m[1], port: Number(m[2]) };
}

/** Abre uma conexão TCP: OK se a porta aceitar a conexão dentro do tempo limite. */
function tcpCheck(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => finish({ ok: false, latencyMs: null, error: 'Tempo limite excedido' }), timeoutMs);
    sock.once('connect', () => finish({ ok: true, latencyMs: elapsedMs(start), error: null }));
    sock.once('error', (err) => finish({ ok: false, latencyMs: null, error: networkError(err) }));
  });
}

/**
 * Faz um GET na URL. OK se a aplicação responder com status abaixo de 500
 * (200, redirecionamento para login, 401/403/404 contam como "a aplicação respondeu").
 * Certificados não são validados: muitos sistemas internos usam HTTPS com IP ou certificado próprio.
 */
function httpCheck(url, timeoutMs) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(r);
    };
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.request(url, {
      method: 'GET',
      rejectUnauthorized: false,
      headers: { 'User-Agent': 'monitor-ping/0.1', Accept: '*/*', Connection: 'close' },
    }, (res) => {
      const status = res.statusCode;
      res.resume();
      if (status < 500) finish({ ok: true, latencyMs: elapsedMs(start), error: null, statusCode: status });
      else finish({ ok: false, latencyMs: null, error: `HTTP ${status}`, statusCode: status });
    });
    const timer = setTimeout(() => finish({ ok: false, latencyMs: null, error: 'Tempo limite excedido' }), timeoutMs);
    req.once('error', (err) => {
      let msg = networkError(err);
      if (/certificate|SSL|TLS|EPROTO/i.test(`${err.code} ${err.message}`)) msg = `Erro de HTTPS: ${err.code || err.message}`;
      finish({ ok: false, latencyMs: null, error: msg });
    });
    req.end();
  });
}

/** Executa a verificação do alvo conforme o tipo. Nunca rejeita. */
async function runCheck(target, { timeoutMs = 3000, httpTimeoutMs = 10000 } = {}) {
  try {
    switch (target.check_type || 'ping') {
      case 'tcp': {
        const hp = splitHostPort(target.address);
        if (!hp) return { ok: false, latencyMs: null, error: 'Endereço TCP inválido' };
        return await tcpCheck(hp.host, hp.port, timeoutMs);
      }
      case 'http':
        return await httpCheck(target.address, httpTimeoutMs);
      default:
        return await ping(target.address, timeoutMs);
    }
  } catch (e) {
    return { ok: false, latencyMs: null, error: e.message || 'Erro na verificação' };
  }
}

module.exports = { CHECK_TYPES, runCheck, tcpCheck, httpCheck, splitHostPort };
