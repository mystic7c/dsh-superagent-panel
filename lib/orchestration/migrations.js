/** Only understood local SQLite versions migrate here; legacy Engine JSON requires a separate, explicit handoff. */
export const KERNEL_SCHEMA_VERSION = 2
export const KERNEL_APPLICATION_ID = 0x53555041

function receipts(db) {
  db.exec(`CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
    principal_id TEXT NOT NULL, scope TEXT NOT NULL, owner_epoch INTEGER NOT NULL,
    kind TEXT NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE INDEX events_scope_seq ON events(scope, seq);
    CREATE TABLE receipts (
      principal_id TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL,
      request_digest TEXT NOT NULL, request_json TEXT NOT NULL,
      result_digest TEXT NOT NULL, result_json TEXT NOT NULL,
      event_seq INTEGER NOT NULL REFERENCES events(seq), created_at TEXT NOT NULL,
      PRIMARY KEY(principal_id, scope, request_id)) WITHOUT ROWID;
    PRAGMA user_version = 2`)
}

/** Called within the same short transaction as ownership acquisition. */
export function initializeKernelSchema(db, mode) {
  db.exec(`CREATE TABLE runtime_metadata (id INTEGER PRIMARY KEY CHECK(id = 1), mode TEXT NOT NULL,
    owner_epoch INTEGER NOT NULL CHECK(owner_epoch >= 0), owner_id TEXT NOT NULL, started_at TEXT NOT NULL);
    PRAGMA application_id = ${KERNEL_APPLICATION_ID}`)
  db.prepare('INSERT INTO runtime_metadata VALUES (1, ?, 0, ?, ?)').run(mode, '', '')
  receipts(db)
}

/** Additive v1 -> v2, explicitly authorized by the caller; never fall through from an unknown schema. */
export function upgradeKernelSchema(db, from) {
  if (from !== 1) throw new Error(`没有 schema ${from} 的升级路径`)
  receipts(db)
}
