'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS targets (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,
  address          TEXT NOT NULL COLLATE NOCASE UNIQUE,
  type             TEXT,
  paused           INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'sem_dados',  -- respondendo | sem_resposta | sem_dados
  confirmed_state  TEXT,                               -- último estado confirmado (evita eventos repetidos)
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  status_changed_at TEXT,
  down_since       TEXT,
  last_check_at    TEXT,
  last_check_ok    INTEGER,
  last_check_error TEXT,
  last_latency_ms  REAL,
  last_success_at  TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id  INTEGER NOT NULL REFERENCES targets(id),
  type       TEXT NOT NULL,   -- sem_resposta | retorno | cadastro | edicao | pausa | reativacao
  at         TEXT NOT NULL,
  address    TEXT,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_target_at ON events(target_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at DESC);
-- Resultado de cada ping (histórico detalhado; apagado após CHECK_RETENTION_DAYS)
CREATE TABLE IF NOT EXISTS checks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id  INTEGER NOT NULL REFERENCES targets(id),
  at         TEXT NOT NULL,
  ok         INTEGER NOT NULL,
  latency_ms REAL,
  error      TEXT,
  address    TEXT
);
CREATE INDEX IF NOT EXISTS idx_checks_target_at ON checks(target_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_checks_at ON checks(at DESC);
-- Grupos criados pelos usuários para organizar os blocos do painel
CREATE TABLE IF NOT EXISTS groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL COLLATE NOCASE UNIQUE,
  position   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- Configurações alteradas pelo painel (ex.: alertas), em JSON
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  return new Store(db);
}

/** Migrações simples para bancos criados por versões anteriores. */
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(targets)').all().map((c) => c.name);
  if (!cols.includes('check_type')) {
    db.exec("ALTER TABLE targets ADD COLUMN check_type TEXT NOT NULL DEFAULT 'ping'");
  }
  if (!cols.includes('group_id')) {
    db.exec('ALTER TABLE targets ADD COLUMN group_id INTEGER REFERENCES groups(id)');
  }
  if (!cols.includes('position')) {
    // Ordem dos blocos dentro do grupo (definida arrastando). Começa em ordem alfabética.
    db.exec('ALTER TABLE targets ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
    const ids = db.prepare('SELECT id FROM targets ORDER BY name COLLATE NOCASE, id').all();
    const upd = db.prepare('UPDATE targets SET position = ? WHERE id = ?');
    ids.forEach((r, i) => upd.run(i + 1, r.id));
  }
}

const UPDATABLE = new Set([
  'name', 'address', 'check_type', 'group_id', 'position', 'type', 'paused', 'status', 'confirmed_state', 'consecutive_failures',
  'status_changed_at', 'down_since', 'last_check_at', 'last_check_ok', 'last_check_error',
  'last_latency_ms', 'last_success_at',
]);

class Store {
  constructor(db) {
    this.db = db;
  }
  close() {
    this.db.close();
  }
  listTargets() {
    return this.db.prepare('SELECT * FROM targets ORDER BY position, name COLLATE NOCASE, id').all();
  }
  getTarget(id) {
    return this.db.prepare('SELECT * FROM targets WHERE id = ?').get(id);
  }
  findByAddress(address) {
    return this.db.prepare('SELECT * FROM targets WHERE address = ?').get(address);
  }
  insertTarget({ name, address, type, checkType = 'ping', groupId = null }, now) {
    const r = this.db
      .prepare(`INSERT INTO targets (name, address, type, check_type, group_id, position, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM targets), 'sem_dados', ?, ?)`)
      .run(name, address, type || null, checkType, groupId ?? null, now, now);
    return Number(r.lastInsertRowid);
  }
  updateTarget(id, fields, now) {
    const keys = Object.keys(fields).filter((k) => UPDATABLE.has(k));
    if (!keys.length) return;
    const sql = `UPDATE targets SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`;
    this.db.prepare(sql).run(...keys.map((k) => fields[k] ?? null), now, id);
  }
  /** Ao iniciar: todo alvo aguarda um teste novo antes de exibir status. */
  resetRuntimeState() {
    this.db.exec(`UPDATE targets SET status = 'sem_dados', consecutive_failures = 0`);
  }
  addEvent(targetId, type, at, address, detail) {
    this.db
      .prepare('INSERT INTO events (target_id, type, at, address, detail) VALUES (?, ?, ?, ?, ?)')
      .run(targetId, type, at, address ?? null, detail ?? null);
  }
  listEvents({ targetId, limit = 200 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    if (targetId) {
      return this.db
        .prepare(`SELECT e.*, t.name AS target_name, t.check_type FROM events e JOIN targets t ON t.id = e.target_id
                  WHERE e.target_id = ? ORDER BY e.at DESC, e.id DESC LIMIT ?`)
        .all(targetId, lim);
    }
    return this.db
      .prepare(`SELECT e.*, t.name AS target_name, t.check_type FROM events e JOIN targets t ON t.id = e.target_id
                ORDER BY e.at DESC, e.id DESC LIMIT ?`)
      .all(lim);
  }
  addCheck(targetId, at, ok, latencyMs, error, address) {
    this.db
      .prepare('INSERT INTO checks (target_id, at, ok, latency_ms, error, address) VALUES (?, ?, ?, ?, ?, ?)')
      .run(targetId, at, ok ? 1 : 0, latencyMs ?? null, error ?? null, address ?? null);
  }
  /**
   * Linha do tempo única: eventos (mudanças de status, cadastro, edição...) e, se pedido, cada ping.
   * Pings aparecem com type = 'ping_ok' ou 'ping_falha'.
   */
  listTimeline({ targetId, limit = 200, includeChecks = false } = {}) {
    if (!includeChecks) return this.listEvents({ targetId, limit });
    const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const where = targetId ? 'WHERE target_id = ?' : '';
    const args = targetId ? [targetId, lim, targetId, lim, lim] : [lim, lim, lim];
    // Cada lado limitado antes da união para usar os índices.
    return this.db
      .prepare(`
        SELECT x.*, t.name AS target_name, t.check_type FROM (
          SELECT * FROM (SELECT 'e' AS kind, id, target_id, type, at, address, detail, NULL AS latency_ms
                         FROM events ${where} ORDER BY at DESC, id DESC LIMIT ?)
          UNION ALL
          SELECT * FROM (SELECT 'c' AS kind, id, target_id,
                                CASE ok WHEN 1 THEN 'ping_ok' ELSE 'ping_falha' END AS type,
                                at, address, error AS detail, latency_ms
                         FROM checks ${where} ORDER BY at DESC, id DESC LIMIT ?)
        ) x JOIN targets t ON t.id = x.target_id
        ORDER BY x.at DESC,
          -- no mesmo instante: mudança de status depois do teste; cadastro/edição/reativação antes
          CASE WHEN x.type IN ('cadastro', 'edicao', 'reativacao') THEN 0 WHEN x.kind = 'c' THEN 1 ELSE 2 END DESC,
          x.id DESC LIMIT ?`)
      .all(...args);
  }
  /** Resultados de verificação desde fromIso, em ordem de tempo (para os gráficos). */
  listChecksSince(fromIso) {
    return this.db
      .prepare('SELECT target_id, at, ok, latency_ms FROM checks WHERE at >= ? ORDER BY at')
      .all(fromIso);
  }
  pruneChecks(beforeIso) {
    return Number(this.db.prepare('DELETE FROM checks WHERE at < ?').run(beforeIso).changes);
  }
  nextPosition() {
    return this.db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM targets').get().p;
  }

  // ---------- Grupos ----------
  listGroups() {
    return this.db.prepare('SELECT * FROM groups ORDER BY position, id').all();
  }
  getGroup(id) {
    return this.db.prepare('SELECT * FROM groups WHERE id = ?').get(id);
  }
  findGroupByName(name) {
    return this.db.prepare('SELECT * FROM groups WHERE name = ?').get(name);
  }
  insertGroup(name, now) {
    const { next } = this.db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM groups').get();
    const r = this.db.prepare('INSERT INTO groups (name, position, created_at) VALUES (?, ?, ?)').run(name, next, now);
    return Number(r.lastInsertRowid);
  }
  renameGroup(id, name) {
    this.db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(name, id);
  }
  /** Troca a posição do grupo com o vizinho de cima (-1) ou de baixo (+1). */
  moveGroup(id, direction) {
    const list = this.listGroups();
    const i = list.findIndex((g) => g.id === id);
    const j = i + (direction < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    const upd = this.db.prepare('UPDATE groups SET position = ? WHERE id = ?');
    this.tx(() => list.forEach((g, pos) => upd.run(pos + 1, g.id)));
  }
  /**
   * Coloca o equipamento no grupo (null = sem grupo), antes de "beforeId" (ou no fim),
   * e renumera a ordem do grupo de destino.
   */
  moveTarget(id, groupId, beforeId, now) {
    this.tx(() => {
      const inGroup = this.listTargets().filter((t) => (t.group_id ?? null) === groupId && t.id !== id);
      let at = beforeId ? inGroup.findIndex((t) => t.id === beforeId) : -1;
      if (at < 0) at = inGroup.length;
      const ordered = [...inGroup.slice(0, at).map((t) => t.id), id, ...inGroup.slice(at).map((t) => t.id)];
      const upd = this.db.prepare('UPDATE targets SET position = ?, group_id = ?, updated_at = ? WHERE id = ?');
      // A posição só é comparada dentro do mesmo grupo, então cada grupo pode usar 1, 2, 3...
      ordered.forEach((tid, i) => upd.run(i + 1, groupId, now, tid));
    });
  }
  /** Define quais equipamentos ficam no grupo: os da lista entram, os que saíram ficam "Sem grupo". */
  setGroupMembers(id, targetIds, now) {
    const ids = new Set(targetIds);
    this.tx(() => {
      for (const t of this.listTargets()) {
        const inGroup = t.group_id === id;
        if (ids.has(t.id) && !inGroup) this.updateTarget(t.id, { group_id: id, position: this.nextPosition() }, now); // entra no fim
        else if (!ids.has(t.id) && inGroup) this.updateTarget(t.id, { group_id: null }, now);
      }
    });
  }
  /** Exclui o grupo; os equipamentos dele ficam "Sem grupo". */
  deleteGroup(id) {
    this.tx(() => {
      this.db.prepare('UPDATE targets SET group_id = NULL WHERE group_id = ?').run(id);
      this.db.prepare('DELETE FROM groups WHERE id = ?').run(id);
    });
  }

  // ---------- Configurações ----------
  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }
  setSetting(key, value) {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  // ---------- Relatório ----------
  /** Eventos de um alvo até "toIso", em ordem de tempo (para calcular quedas e pausas). */
  listEventsUntil(targetId, toIso) {
    return this.db
      .prepare('SELECT type, at, detail FROM events WHERE target_id = ? AND at < ? ORDER BY at, id')
      .all(targetId, toIso);
  }
  /** Testes por alvo no período: total, OK e latência média dos OK. */
  checkStats(fromIso, toIso) {
    return this.db
      .prepare(`SELECT target_id, COUNT(*) AS tests, SUM(ok) AS ok_tests,
                       AVG(CASE WHEN ok = 1 THEN latency_ms END) AS avg_latency
                FROM checks WHERE at >= ? AND at < ? GROUP BY target_id`)
      .all(fromIso, toIso);
  }
  oldestCheckAt() {
    const row = this.db.prepare('SELECT MIN(at) AS at FROM checks').get();
    return row ? row.at : null;
  }
  latestCheckAt() {
    const row = this.db.prepare('SELECT MAX(at) AS at FROM checks').get();
    return row ? row.at : null;
  }

  /** Executa fn dentro de uma transação. */
  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

module.exports = { openDb };
