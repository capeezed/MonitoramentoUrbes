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
`;

function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return new Store(db);
}

const UPDATABLE = new Set([
  'name', 'address', 'type', 'paused', 'status', 'confirmed_state', 'consecutive_failures',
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
    return this.db.prepare('SELECT * FROM targets ORDER BY name COLLATE NOCASE, id').all();
  }
  getTarget(id) {
    return this.db.prepare('SELECT * FROM targets WHERE id = ?').get(id);
  }
  findByAddress(address) {
    return this.db.prepare('SELECT * FROM targets WHERE address = ?').get(address);
  }
  insertTarget({ name, address, type }, now) {
    const r = this.db
      .prepare(`INSERT INTO targets (name, address, type, status, created_at, updated_at)
                VALUES (?, ?, ?, 'sem_dados', ?, ?)`)
      .run(name, address, type || null, now, now);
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
        .prepare(`SELECT e.*, t.name AS target_name FROM events e JOIN targets t ON t.id = e.target_id
                  WHERE e.target_id = ? ORDER BY e.at DESC, e.id DESC LIMIT ?`)
        .all(targetId, lim);
    }
    return this.db
      .prepare(`SELECT e.*, t.name AS target_name FROM events e JOIN targets t ON t.id = e.target_id
                ORDER BY e.at DESC, e.id DESC LIMIT ?`)
      .all(lim);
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
