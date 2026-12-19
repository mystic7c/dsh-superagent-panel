/** Only understood local SQLite versions migrate here; legacy Engine JSON requires the separate explicit migration. */
export const KERNEL_SCHEMA_VERSION = 6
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

/** v3: durable trusted policy, per-run budget rows and artifact references for the independent control entry. */
function controlState(db) {
  db.exec(`CREATE TABLE kernel_policy (
      id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL CHECK(revision >= 1),
      config_digest TEXT NOT NULL, config_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE kernel_runs (
      run_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, task TEXT NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved', 'consumed', 'unknown', 'released')),
      tokens INTEGER CHECK(tokens IS NULL OR tokens >= 0), owner_epoch INTEGER NOT NULL,
      policy_revision INTEGER NOT NULL DEFAULT 0, policy_digest TEXT NOT NULL DEFAULT '',
      artifact_ref TEXT, artifact_sha256 TEXT, artifact_bytes INTEGER,
      created_at TEXT NOT NULL, settled_at TEXT);
    PRAGMA user_version = 3`)
}

/** v4: one explicit legacy Engine JSON migration snapshot recorded per independent directory. */
function migrationState(db) {
  db.exec(`CREATE TABLE kernel_migrations (
      migration_id TEXT PRIMARY KEY,
      source_root TEXT NOT NULL,
      snapshot_digest TEXT NOT NULL,
      manifest_sha256 TEXT NOT NULL,
      entry_count INTEGER NOT NULL CHECK(entry_count >= 0),
      total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0),
      summary_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('completed', 'rolled_back')),
      owner_epoch INTEGER NOT NULL,
      migrated_at TEXT NOT NULL,
      rolled_back_at TEXT,
      rollback_reason TEXT);
    PRAGMA user_version = 4`)
}

/** v5: legacy-bot role snapshots and the deterministic legacy ticket action ledger for the compatibility entry. */
function legacyCompatState(db) {
  db.exec(`CREATE TABLE kernel_legacy_roles (
      role_id TEXT PRIMARY KEY,
      legacy_bot_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      content_json TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      imported_at TEXT NOT NULL);
    CREATE TABLE kernel_legacy_actions (
      action_id TEXT PRIMARY KEY,
      action_kind TEXT NOT NULL CHECK(action_kind IN ('legacy-ticket')),
      ticket_id TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL,
      request_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('planned', 'completed', 'unknown')),
      result_json TEXT,
      owner_epoch INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      settled_at TEXT);
    PRAGMA user_version = 5`)
}

/** v6: immutable legacy `roles.json` role definitions and Agent instances imported from the verified snapshot. */
function legacyRolesState(db) {
  db.exec(`CREATE TABLE kernel_legacy_role_defs (
      role_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      legacy_bot_id TEXT,
      current_version INTEGER NOT NULL CHECK(current_version >= 0),
      content_digest TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      imported_at TEXT NOT NULL);
    CREATE TABLE kernel_legacy_instances (
      instance_id TEXT PRIMARY KEY,
      role_id TEXT NOT NULL,
      role_version INTEGER NOT NULL CHECK(role_version >= 0),
      scope_goal_id TEXT,
      scope_collaboration_id TEXT,
      status TEXT NOT NULL,
      effective_brief_json TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      raw_json TEXT NOT NULL,
      source_digest TEXT NOT NULL,
      imported_at TEXT NOT NULL);
    CREATE TRIGGER kernel_legacy_role_defs_immutable_insert BEFORE INSERT ON kernel_legacy_role_defs
      WHEN EXISTS (SELECT 1 FROM kernel_legacy_role_defs WHERE role_id = NEW.role_id)
      BEGIN SELECT RAISE(ABORT, 'kernel_legacy_role_defs is append-only'); END;
    CREATE TRIGGER kernel_legacy_role_defs_immutable_update BEFORE UPDATE ON kernel_legacy_role_defs
      BEGIN SELECT RAISE(ABORT, 'kernel_legacy_role_defs is append-only'); END;
    CREATE TRIGGER kernel_legacy_role_defs_immutable_delete BEFORE DELETE ON kernel_legacy_role_defs
      BEGIN SELECT RAISE(ABORT, 'kernel_legacy_role_defs is append-only'); END;
    CREATE TRIGGER kernel_legacy_instances_immutable_insert BEFORE INSERT ON kernel_legacy_instances
      WHEN EXISTS (SELECT 1 FROM kernel_legacy_instances WHERE instance_id = NEW.instance_id)
      BEGIN SELECT RAISE(ABORT, 'kernel_legacy_instances is append-only'); END;
    CREATE TRIGGER kernel_legacy_instances_immutable_update BEFORE UPDATE ON kernel_legacy_instances
      BEGIN SELECT RAISE(ABORT, 'kernel_legacy_instances is append-only'); END;
    CREATE TRIGGER kernel_legacy_instances_immutable_delete BEFORE DELETE ON kernel_legacy_instances
      BEGIN SELECT RAISE(ABORT, 'kernel_legacy_instances is append-only'); END;
    PRAGMA user_version = 6`)
}

/** Called within the same short transaction as ownership acquisition. */
export function initializeKernelSchema(db, mode) {
  db.exec(`CREATE TABLE runtime_metadata (id INTEGER PRIMARY KEY CHECK(id = 1), mode TEXT NOT NULL,
    owner_epoch INTEGER NOT NULL CHECK(owner_epoch >= 0), owner_id TEXT NOT NULL, started_at TEXT NOT NULL);
    PRAGMA application_id = ${KERNEL_APPLICATION_ID}`)
  db.prepare('INSERT INTO runtime_metadata VALUES (1, ?, 0, ?, ?)').run(mode, '', '')
  receipts(db)
  controlState(db)
  migrationState(db)
  legacyCompatState(db)
  legacyRolesState(db)
}

/** Explicit upgrades from any known older schema; never fall through from an unknown schema. */
export function upgradeKernelSchema(db, from) {
  if (from !== 1 && from !== 2 && from !== 3 && from !== 4 && from !== 5) throw new Error(`没有 schema ${from} 的升级路径`)
  if (from === 1) receipts(db)
  if (from === 1 || from === 2) controlState(db)
  if (from === 1 || from === 2 || from === 3) migrationState(db)
  if (from !== 5) legacyCompatState(db)
  legacyRolesState(db)
}
