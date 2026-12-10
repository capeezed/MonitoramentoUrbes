'use strict';
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { runCheck } = require('./checks');
const { Monitor } = require('./monitor');
const { createApp } = require('./server');
const { buildAllowList } = require('./validation');
const { Alerter } = require('./alerts');

// Data e hora em cada linha do log (para saber quando algo aconteceu).
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => orig(new Date().toLocaleString('pt-BR'), ...args);
}
process.on('uncaughtException', (err) => {
  console.error('[monitor-ping] erro inesperado, encerrando:', err && err.stack ? err.stack : err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  console.error('[monitor-ping] promessa rejeitada sem tratamento:', err && err.stack ? err.stack : err);
});

const config = loadConfig();
const allowList = buildAllowList(config.allowedNetworks);
const store = openDb(config.dbPath);
const monitor = new Monitor({
  store,
  pinger: (address, timeoutMs, target) =>
    runCheck(target, { timeoutMs: config.timeoutMs, httpTimeoutMs: config.httpTimeoutMs }),
  intervalMs: config.intervalMs,
  timeoutMs: config.timeoutMs,
  failThreshold: config.failThreshold,
  checkRetentionDays: config.checkRetentionDays,
});

const alerter = new Alerter({ store, monitor });
const app = createApp({ store, monitor, config, allowList, alerter });
const lastCheckBeforeStart = store.latestCheckAt(); // para dizer no alerta desde quando o monitor estava parado
alerter.start();
monitor.start();
alerter.notifyStart(lastCheckBeforeStart).catch((e) => console.error('[alertas] erro ao avisar início:', e));

const server = app.listen(config.port, config.host, () => {
  console.log(`[monitor-ping] painel em http://${config.host}:${config.port}  (banco: ${config.dbPath})`);
  console.log(`[monitor-ping] ping a cada ${config.intervalMs / 1000}s, timeout ${config.timeoutMs / 1000}s, redes autorizadas: ${config.allowedNetworks}`);
  if (!config.adminToken) {
    console.warn('[monitor-ping] ATENÇÃO: ADMIN_TOKEN não definido; qualquer pessoa com acesso ao painel pode cadastrar e alterar equipamentos.');
  }
});
server.on('error', (err) => {
  console.error(`[monitor-ping] não foi possível abrir a porta ${config.port}: ${err.message}`);
  process.exit(1);
});

function shutdown(sig) {
  console.log(`[monitor-ping] encerrando (${sig})`);
  monitor.stop();
  alerter.stop();
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
