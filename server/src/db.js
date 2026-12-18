const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { DatabaseSync } = require("node:sqlite");
const config = require("./config");

fs.mkdirSync(path.join(config.dataDir, "uploads"), { recursive: true });
fs.mkdirSync(path.join(config.dataDir, "gcode"), { recursive: true });

const db = new DatabaseSync(path.join(config.dataDir, "cnc.db"));
db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('user','admin')),
  locked        INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
CREATE TRIGGER IF NOT EXISTS revoke_sessions_on_account_change
AFTER UPDATE OF password_hash, role, locked ON users
WHEN OLD.password_hash <> NEW.password_hash OR OLD.role <> NEW.role OR OLD.locked <> NEW.locked
BEGIN
  DELETE FROM sessions WHERE user_id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS machines (
  id          TEXT PRIMARY KEY,           -- vd: cnc-01 (dùng trong topic MQTT)
  name        TEXT NOT NULL,
  token       TEXT NOT NULL,              -- mật khẩu MQTT của máy
  state       TEXT NOT NULL DEFAULT 'OFFLINE',
  online      INTEGER NOT NULL DEFAULT 0,
  last_seen   TEXT,
  work_width  REAL NOT NULL DEFAULT ${config.workArea.width},
  work_height REAL NOT NULL DEFAULT ${config.workArea.height},
  enabled     INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS drawings (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL,
  image_path  TEXT NOT NULL,
  gcode_path  TEXT NOT NULL,
  params      TEXT NOT NULL,              -- JSON tham số chuyển đổi
  stats       TEXT NOT NULL,              -- JSON: số nét, số dòng, chiều dài
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS jobs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  drawing_id   INTEGER NOT NULL REFERENCES drawings(id),
  machine_id   TEXT NOT NULL REFERENCES machines(id),
  user_id      INTEGER NOT NULL REFERENCES users(id),
  status       TEXT NOT NULL DEFAULT 'QUEUED',
  -- QUEUED → SENDING → READY → DRAWING ⇄ PAUSED → COMPLETED | CANCELLED | FAILED
  progress     REAL NOT NULL DEFAULT 0,
  error        TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  started_at   TEXT,
  finished_at  TEXT
);

CREATE TABLE IF NOT EXISTS job_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES jobs(id),
  event      TEXT NOT NULL,
  detail     TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

for (const [table, column, type] of [
  ["jobs", "request_key", "TEXT"],
  ["jobs", "cancel_requested", "INTEGER NOT NULL DEFAULT 0"],
  ["jobs", "control_action", "TEXT"],
  ["jobs", "control_deadline", "INTEGER"],
  ["jobs", "control_issue", "TEXT"],
  ["machines", "needs_inspection", "INTEGER NOT NULL DEFAULT 0"],
]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((field) => field.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS jobs_user_request ON jobs(user_id, request_key)");

function validPassword(password, min = 12) {
  return typeof password === "string" && password.length >= min && Buffer.byteLength(password) <= 72;
}

// Token của máy giả lập sim-01 cố định (đặt SIM_TOKEN để đổi), không bị tự đổi khi khởi động.
const SIM_TOKEN = process.env.SIM_TOKEN || "sim-01-token";

function provision() {
  const password = process.env.ADMIN_PASSWORD;
  const insertUser = db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)");
  if (!db.prepare("SELECT 1 FROM users LIMIT 1").get()) {
    if (!config.demoMode && !validPassword(password)) {
      throw new Error("Đặt ADMIN_PASSWORD (tối thiểu 12 ký tự, tối đa 72 byte) khi thiết lập máy chủ.");
    }
    db.exec("BEGIN");
    try {
      insertUser.run("admin", bcrypt.hashSync(config.demoMode ? "admin123" : password, 10), "admin");
      if (config.demoMode) insertUser.run("user", bcrypt.hashSync("user123", 10), "user");
      const insertMachine = db.prepare("INSERT INTO machines (id, name, token, work_width, work_height) VALUES (?, ?, ?, ?, ?)");
      insertMachine.run("cnc-01", "Máy vẽ thật #1", config.demoMode ? "cnc-01-token" : newToken(), config.workArea.width, config.workArea.height);
      insertMachine.run("sim-01", "Máy vẽ giả lập", SIM_TOKEN, config.workArea.width, config.workArea.height);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  db.prepare("UPDATE machines SET token = ? WHERE id = 'sim-01'").run(SIM_TOKEN);
  if (config.demoMode) return;

  if (process.env.PRESERVE_DEMO_PASSWORDS !== "true") {
    const account = db.prepare("SELECT id, password_hash FROM users WHERE username = ?");
    const admin = account.get("admin");
    const user = account.get("user");
    const defaultAdmin = admin && bcrypt.compareSync("admin123", admin.password_hash);
    if (defaultAdmin && !validPassword(password)) {
      throw new Error("CSDL còn mật khẩu admin mặc định. Đặt ADMIN_PASSWORD mới trước khi khởi động.");
    }
    if (defaultAdmin) {
      db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(bcrypt.hashSync(password, 10), admin.id);
    }
    if (user && bcrypt.compareSync("user123", user.password_hash)) {
      db.prepare("UPDATE users SET locked = 1, password_hash = ? WHERE id = ?").run(bcrypt.hashSync(newToken(), 10), user.id);
    }
  }
  const rotate = db.prepare("UPDATE machines SET token = ? WHERE id = ? AND token = ?");
  rotate.run(newToken(), "cnc-01", "cnc-01-token");
}
provision();
db.prepare(`UPDATE machines SET work_width = max(1, min(work_width, ?)), work_height = max(1, min(work_height, ?))
  WHERE work_width NOT BETWEEN 1 AND ? OR work_height NOT BETWEEN 1 AND ?`)
  .run(config.workArea.width, config.workArea.height, config.workArea.width, config.workArea.height);

// Migration 1 (một lần, đánh dấu bằng PRAGMA user_version): máy còn giữ vùng mặc định cũ
// 120 × 80 mm của cấu hình HTrang được nâng lên vùng đo thật trong machine-profile.json.
// Máy có vùng khác (quản trị viên tự đặt) giữ nguyên. Sau migration, đặt lại 120 × 80 vẫn được giữ.
if (db.prepare("PRAGMA user_version").get().user_version < 1) {
  db.prepare("UPDATE machines SET work_width = ?, work_height = ? WHERE work_width = 120 AND work_height = 80")
    .run(config.workArea.width, config.workArea.height);
  db.exec("PRAGMA user_version = 1");
}

function newToken() {
  return crypto.randomBytes(16).toString("hex");
}

module.exports = { db, newToken, validPassword };
