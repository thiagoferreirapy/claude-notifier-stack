// Claude Notifier — banco de dados (SQLite via node:sqlite builtin)
//
// Usa o `node:sqlite` que vem com Node 22.5+ — sem deps nativas pra compilar.
// Requer `--experimental-sqlite` no boot (já configurado no package.json scripts).
//
// Tabela `usuarios`:
//   id              INTEGER PRIMARY KEY
//   nome            TEXT
//   sobrenome       TEXT
//   email           TEXT UNIQUE
//   senha_hash      TEXT  (bcrypt)
//   fcm_token       TEXT  (atualizado a cada login se mudar)
//   fcm_platform    TEXT  ('android' | 'ios' | 'web')
//   fcm_updated_at  TEXT
//   created_at      TEXT

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const dbPath = path.join(DATA_DIR, 'app.db');
const db = new DatabaseSync(dbPath);

db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS usuarios (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nome TEXT NOT NULL,
        sobrenome TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        senha_hash TEXT NOT NULL,
        fcm_token TEXT,
        fcm_platform TEXT,
        fcm_updated_at TEXT,
        hook_token TEXT,
        hook_token_updated_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_usuarios_fcm
        ON usuarios(fcm_token) WHERE fcm_token IS NOT NULL;
`);

// Migrations idempotentes: adiciona colunas hook_token quando faltam (DB antigo).
function ensureColumn(name, ddl) {
    try {
        db.exec(`ALTER TABLE usuarios ADD COLUMN ${name} ${ddl}`);
        console.log(`[DB] coluna ${name} adicionada`);
    } catch (err) {
        if (!/duplicate column/i.test(err.message)) throw err;
    }
}
ensureColumn('hook_token', 'TEXT');
ensureColumn('hook_token_updated_at', 'TEXT');
ensureColumn('token_version', "INTEGER NOT NULL DEFAULT 0");
ensureColumn('failed_login_count', "INTEGER NOT NULL DEFAULT 0");
ensureColumn('locked_until', 'TEXT');
ensureColumn('last_login_at', 'TEXT');
ensureColumn('relay_enabled_app', 'INTEGER NOT NULL DEFAULT 0');

db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_usuarios_hook_token
        ON usuarios(hook_token) WHERE hook_token IS NOT NULL;

    CREATE TABLE IF NOT EXISTS allowed_tools (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(user_id, tool_name)
    );
    CREATE INDEX IF NOT EXISTS idx_allowed_tools_user ON allowed_tools(user_id);

    CREATE TABLE IF NOT EXISTS refresh_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL,
        revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_refresh_hash ON refresh_tokens(token_hash);
`);

// Backfill: gera hook_token pra qualquer usuário antigo sem.
function generateHookToken() {
    return crypto.randomBytes(32).toString('hex');
}
{
    const rows = db.prepare(`SELECT id FROM usuarios WHERE hook_token IS NULL OR hook_token = ''`).all();
    if (rows.length > 0) {
        const upd = db.prepare(`UPDATE usuarios SET hook_token = ?, hook_token_updated_at = datetime('now') WHERE id = ?`);
        for (const r of rows) upd.run(generateHookToken(), r.id);
        console.log(`[DB] hook_token gerado pra ${rows.length} usuário(s) antigos`);
    }
}

console.log(`[DB] SQLite pronto em ${dbPath}`);

const stmts = {
    insert: db.prepare(`
        INSERT INTO usuarios (nome, sobrenome, email, senha_hash, hook_token, hook_token_updated_at)
        VALUES (?, ?, ?, ?, ?, datetime('now'))
    `),
    findByEmail: db.prepare(`SELECT * FROM usuarios WHERE email = ?`),
    findById: db.prepare(`
        SELECT id, nome, sobrenome, email, fcm_token, fcm_platform, hook_token, token_version, senha_hash
        FROM usuarios WHERE id = ?
    `),
    updateNames: db.prepare(`
        UPDATE usuarios SET nome = ?, sobrenome = ? WHERE id = ?
    `),
    findByHookToken: db.prepare(`
        SELECT id, email, fcm_token, fcm_platform
        FROM usuarios WHERE hook_token = ?
    `),
    updateFcm: db.prepare(`
        UPDATE usuarios
        SET fcm_token = ?, fcm_platform = ?, fcm_updated_at = datetime('now')
        WHERE id = ?
    `),
    fcmTokensForUser: db.prepare(`
        SELECT id, email, fcm_token, fcm_platform
        FROM usuarios
        WHERE id = ? AND fcm_token IS NOT NULL AND fcm_token != ''
    `),
    clearFcmByToken: db.prepare(`
        UPDATE usuarios SET fcm_token = NULL WHERE fcm_token = ?
    `),
    rotateHookToken: db.prepare(`
        UPDATE usuarios
        SET hook_token = ?, hook_token_updated_at = datetime('now')
        WHERE id = ?
    `),
    updatePasswordHash: db.prepare(`
        UPDATE usuarios SET senha_hash = ? WHERE id = ?
    `),
    bumpTokenVersion: db.prepare(`
        UPDATE usuarios SET token_version = token_version + 1 WHERE id = ?
    `),
    setLockout: db.prepare(`
        UPDATE usuarios
        SET failed_login_count = ?, locked_until = ?
        WHERE id = ?
    `),
    setLoggedIn: db.prepare(`
        UPDATE usuarios
        SET failed_login_count = 0, locked_until = NULL, last_login_at = datetime('now')
        WHERE id = ?
    `),
    insertRefresh: db.prepare(`
        INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
        VALUES (?, ?, ?)
    `),
    findRefresh: db.prepare(`
        SELECT id, user_id, expires_at, revoked_at
        FROM refresh_tokens WHERE token_hash = ?
    `),
    revokeRefresh: db.prepare(`
        UPDATE refresh_tokens SET revoked_at = datetime('now') WHERE id = ?
    `),
    revokeAllRefreshForUser: db.prepare(`
        UPDATE refresh_tokens SET revoked_at = datetime('now')
        WHERE user_id = ? AND revoked_at IS NULL
    `),
    purgeExpiredRefresh: db.prepare(`
        DELETE FROM refresh_tokens
        WHERE datetime(expires_at) < datetime('now') OR revoked_at IS NOT NULL
    `),
    addAllowedTool: db.prepare(`INSERT OR IGNORE INTO allowed_tools (user_id, tool_name) VALUES (?, ?)`),
    removeAllowedTool: db.prepare(`DELETE FROM allowed_tools WHERE user_id = ? AND tool_name = ?`),
    listAllowedTools: db.prepare(`SELECT tool_name FROM allowed_tools WHERE user_id = ? ORDER BY tool_name`),
    isToolAllowed: db.prepare(`SELECT 1 FROM allowed_tools WHERE user_id = ? AND tool_name = ? LIMIT 1`),
    getRelayApp: db.prepare(`SELECT relay_enabled_app FROM usuarios WHERE id = ?`),
    setRelayApp: db.prepare(`UPDATE usuarios SET relay_enabled_app = ? WHERE id = ?`)
};

function createUser({ nome, sobrenome, email, senhaHash }) {
    const hookToken = generateHookToken();
    const result = stmts.insert.run(nome, sobrenome, email, senhaHash, hookToken);
    return { id: Number(result.lastInsertRowid), hookToken };
}

function findUserByEmail(email) {
    return stmts.findByEmail.get(email);
}

function findUserById(id) {
    return stmts.findById.get(id);
}

function findUserByHookToken(token) {
    if (!token) return null;
    return stmts.findByHookToken.get(token);
}

function updateUserFcm(userId, token, platform) {
    stmts.updateFcm.run(token, platform || null, userId);
}

function listFcmTokensForUser(userId) {
    return stmts.fcmTokensForUser.all(userId);
}

function removeBadFcmToken(token) {
    stmts.clearFcmByToken.run(token);
}

function rotateHookTokenFor(userId) {
    const newToken = generateHookToken();
    stmts.rotateHookToken.run(newToken, userId);
    return newToken;
}

function updatePasswordHash(userId, hash) {
    stmts.updatePasswordHash.run(hash, userId);
}

function updateUserNames(userId, nome, sobrenome) {
    stmts.updateNames.run(nome, sobrenome, userId);
}

function bumpTokenVersion(userId) {
    stmts.bumpTokenVersion.run(userId);
}

function setLockout(userId, failedCount, lockedUntilIso) {
    stmts.setLockout.run(failedCount, lockedUntilIso, userId);
}

function markLoginSuccess(userId) {
    stmts.setLoggedIn.run(userId);
}

function insertRefreshToken(userId, tokenHash, expiresAtIso) {
    stmts.insertRefresh.run(userId, tokenHash, expiresAtIso);
}

function findRefreshToken(tokenHash) {
    return stmts.findRefresh.get(tokenHash);
}

function revokeRefreshTokenById(id) {
    stmts.revokeRefresh.run(id);
}

function revokeAllRefreshForUser(userId) {
    stmts.revokeAllRefreshForUser.run(userId);
}

function purgeExpiredRefreshTokens() {
    stmts.purgeExpiredRefresh.run();
}

function addAllowedTool(userId, toolName) {
    stmts.addAllowedTool.run(userId, toolName);
}

function removeAllowedTool(userId, toolName) {
    stmts.removeAllowedTool.run(userId, toolName);
}

function listAllowedTools(userId) {
    return stmts.listAllowedTools.all(userId).map(r => r.tool_name);
}

function isToolAllowed(userId, toolName) {
    return !!stmts.isToolAllowed.get(userId, toolName);
}

function isRelayAppEnabled(userId) {
    const row = stmts.getRelayApp.get(userId);
    return !!(row && row.relay_enabled_app);
}

function setRelayApp(userId, enabled) {
    stmts.setRelayApp.run(enabled ? 1 : 0, userId);
}

module.exports = {
    db,
    createUser,
    findUserByEmail,
    findUserById,
    findUserByHookToken,
    updateUserFcm,
    listFcmTokensForUser,
    removeBadFcmToken,
    rotateHookTokenFor,
    generateHookToken,
    updatePasswordHash,
    updateUserNames,
    bumpTokenVersion,
    setLockout,
    markLoginSuccess,
    insertRefreshToken,
    findRefreshToken,
    revokeRefreshTokenById,
    revokeAllRefreshForUser,
    purgeExpiredRefreshTokens,
    addAllowedTool,
    removeAllowedTool,
    listAllowedTools,
    isToolAllowed,
    isRelayAppEnabled,
    setRelayApp
};
