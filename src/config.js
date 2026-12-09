'use strict';
const path = require('node:path');

function int(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Variável ${name} inválida: ${v}`);
  return n;
}

// Redes privadas e loopback. Ajuste ALLOWED_NETWORKS para restringir aos destinos autorizados pela TI.
const DEFAULT_NETWORKS =
  '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8,::1/128,fc00::/7,fe80::/10';

function loadConfig() {
  return {
    port: int('PORT', 3001),
    host: process.env.HOST || '0.0.0.0',
    dbPath: path.resolve(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'monitor.db')),
    intervalMs: int('PING_INTERVAL_MS', 60_000),
    timeoutMs: int('PING_TIMEOUT_MS', 3_000), // ping e porta TCP
    httpTimeoutMs: int('HTTP_TIMEOUT_MS', 10_000),
    staleMs: int('STALE_AFTER_MS', 120_000),
    failThreshold: int('FAIL_THRESHOLD', 3),
    refreshMs: int('PANEL_REFRESH_MS', 30_000),
    checkRetentionDays: int('CHECK_RETENTION_DAYS', 30),
    allowedNetworks: process.env.ALLOWED_NETWORKS || DEFAULT_NETWORKS,
    // Senha do monitor (tela de login). PANEL_PASSWORD tem prioridade; ADMIN_TOKEN continua aceito.
    adminToken: process.env.PANEL_PASSWORD || process.env.ADMIN_TOKEN || '',
  };
}

module.exports = { loadConfig, DEFAULT_NETWORKS };
