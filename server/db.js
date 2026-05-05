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
        created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_usuarios_fcm
        ON usuarios(fcm_token) WHERE fcm_token IS NOT NULL;
`);

console.log(`[DB] SQLite pronto em ${dbPath}`);

const stmts = {
    insert: db.prepare(`
        INSERT INTO usuarios (nome, sobrenome, email, senha_hash)
        VALUES (?, ?, ?, ?)
    `),
    findByEmail: db.prepare(`SELECT * FROM usuarios WHERE email = ?`),
    findById: db.prepare(`
        SELECT id, nome, sobrenome, email, fcm_token, fcm_platform
        FROM usuarios WHERE id = ?
    `),
    updateFcm: db.prepare(`
        UPDATE usuarios
        SET fcm_token = ?, fcm_platform = ?, fcm_updated_at = datetime('now')
        WHERE id = ?
    `),
    allFcmTokens: db.prepare(`
        SELECT id, email, fcm_token, fcm_platform
        FROM usuarios
        WHERE fcm_token IS NOT NULL AND fcm_token != ''
    `),
    clearFcmByToken: db.prepare(`
        UPDATE usuarios SET fcm_token = NULL WHERE fcm_token = ?
    `)
};

function createUser({ nome, sobrenome, email, senhaHash }) {
    const result = stmts.insert.run(nome, sobrenome, email, senhaHash);
    // node:sqlite retorna lastInsertRowid como BigInt — converte pra Number
    return Number(result.lastInsertRowid);
}

function findUserByEmail(email) {
    return stmts.findByEmail.get(email);
}

function findUserById(id) {
    return stmts.findById.get(id);
}

function updateUserFcm(userId, token, platform) {
    stmts.updateFcm.run(token, platform || null, userId);
}

function listFcmTokens() {
    return stmts.allFcmTokens.all();
}

function removeBadFcmToken(token) {
    stmts.clearFcmByToken.run(token);
}

module.exports = {
    db,
    createUser,
    findUserByEmail,
    findUserById,
    updateUserFcm,
    listFcmTokens,
    removeBadFcmToken
};
