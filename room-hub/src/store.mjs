// Durable hub state in one SQLite file (node:sqlite, no dependencies).
//
//   kv        small JSON documents: AC state, scene/restore plan
//   ircodes   learned IR codes for the AC, keyed by state ("off", "cool-24-auto", …)
//   schedules / push / notices   the scheduler (same shapes as the old Eclipse service)

import { DatabaseSync } from "node:sqlite";

export function openStore(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ircodes(key TEXT PRIMARY KEY, code TEXT NOT NULL, learnedAt TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY, requestId TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS push(token TEXT PRIMARY KEY, environment TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notices(scheduleId TEXT NOT NULL, token TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scheduleId, token));
  `);

  return {
    db,
    get(key, fallback = null) {
      const row = db.prepare("SELECT body FROM kv WHERE key=?").get(key);
      return row ? JSON.parse(row.body) : fallback;
    },
    set(key, value) {
      db.prepare("INSERT INTO kv(key, body) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET body=excluded.body").run(
        key,
        JSON.stringify(value),
      );
      return value;
    },
    irCode(key) {
      return db.prepare("SELECT code FROM ircodes WHERE key=?").get(key)?.code ?? null;
    },
    saveIrCode(key, code) {
      db.prepare(
        "INSERT INTO ircodes(key, code, learnedAt) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET code=excluded.code, learnedAt=excluded.learnedAt",
      ).run(key, code, new Date().toISOString());
    },
    irKeys() {
      return db.prepare("SELECT key, learnedAt FROM ircodes ORDER BY key").all().map((row) => ({ ...row }));
    },
    close: () => db.close(),
  };
}
