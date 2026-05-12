// Claude Notifier — banco de dados (Postgres via pg / Supabase)
//
// Schema mora em migrations/001_init.sql — rodar uma vez no Supabase SQL Editor.
// Aqui só fica o pool de conexão e as funções que o resto do servidor chama.

const crypto = require('crypto');
const { Pool } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
    console.error('[FATAL] DATABASE_URL ausente — aponta pro Supabase Connection Pooler.');
    process.exit(1);
}

const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30_000
});

pool.on('error', (err) => {
    console.error('[DB] pg pool error:', err.message);
});

// Smoke test no boot — falha rápido se a string tá errada
pool.query('SELECT 1').then(
    () => console.log('[DB] Postgres conectado'),
    (err) => {
        console.error('[FATAL] não consigo conectar no Postgres:', err.message);
        process.exit(1);
    }
);

function generateHookToken() {
    return crypto.randomBytes(32).toString('hex');
}

async function createUser({ nome, sobrenome, email, senhaHash }) {
    const hookToken = generateHookToken();
    const { rows } = await pool.query(
        `INSERT INTO usuarios (nome, sobrenome, email, senha_hash, hook_token, hook_token_updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         RETURNING id`,
        [nome, sobrenome, email, senhaHash, hookToken]
    );
    return { id: Number(rows[0].id), hookToken };
}

async function findUserByEmail(email) {
    const { rows } = await pool.query(`SELECT * FROM usuarios WHERE email = $1`, [email]);
    return rows[0] || null;
}

async function findUserById(id) {
    const { rows } = await pool.query(
        `SELECT id, nome, sobrenome, email, fcm_token, fcm_platform, hook_token,
                token_version, senha_hash
         FROM usuarios WHERE id = $1`,
        [id]
    );
    return rows[0] || null;
}

async function findUserByHookToken(token) {
    if (!token) return null;
    const { rows } = await pool.query(
        `SELECT id, email, fcm_token, fcm_platform
         FROM usuarios WHERE hook_token = $1`,
        [token]
    );
    return rows[0] || null;
}

async function updateUserFcm(userId, token, platform) {
    await pool.query(
        `UPDATE usuarios
         SET fcm_token = $1, fcm_platform = $2, fcm_updated_at = now()
         WHERE id = $3`,
        [token, platform || null, userId]
    );
}

async function listFcmTokensForUser(userId) {
    const { rows } = await pool.query(
        `SELECT id, email, fcm_token, fcm_platform
         FROM usuarios
         WHERE id = $1 AND fcm_token IS NOT NULL AND fcm_token <> ''`,
        [userId]
    );
    return rows;
}

async function removeBadFcmToken(token) {
    await pool.query(`UPDATE usuarios SET fcm_token = NULL WHERE fcm_token = $1`, [token]);
}

async function rotateHookTokenFor(userId) {
    const newToken = generateHookToken();
    await pool.query(
        `UPDATE usuarios
         SET hook_token = $1, hook_token_updated_at = now()
         WHERE id = $2`,
        [newToken, userId]
    );
    return newToken;
}

async function updatePasswordHash(userId, hash) {
    await pool.query(`UPDATE usuarios SET senha_hash = $1 WHERE id = $2`, [hash, userId]);
}

async function updateUserNames(userId, nome, sobrenome) {
    await pool.query(
        `UPDATE usuarios SET nome = $1, sobrenome = $2 WHERE id = $3`,
        [nome, sobrenome, userId]
    );
}

async function bumpTokenVersion(userId) {
    await pool.query(`UPDATE usuarios SET token_version = token_version + 1 WHERE id = $1`, [userId]);
}

async function setLockout(userId, failedCount, lockedUntilIso) {
    await pool.query(
        `UPDATE usuarios
         SET failed_login_count = $1, locked_until = $2
         WHERE id = $3`,
        [failedCount, lockedUntilIso, userId]
    );
}

async function markLoginSuccess(userId) {
    await pool.query(
        `UPDATE usuarios
         SET failed_login_count = 0, locked_until = NULL, last_login_at = now()
         WHERE id = $1`,
        [userId]
    );
}

async function insertRefreshToken(userId, tokenHash, expiresAtIso) {
    await pool.query(
        `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [userId, tokenHash, expiresAtIso]
    );
}

async function findRefreshToken(tokenHash) {
    const { rows } = await pool.query(
        `SELECT id, user_id, expires_at, revoked_at
         FROM refresh_tokens WHERE token_hash = $1`,
        [tokenHash]
    );
    return rows[0] || null;
}

async function revokeRefreshTokenById(id) {
    await pool.query(`UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1`, [id]);
}

async function revokeAllRefreshForUser(userId) {
    await pool.query(
        `UPDATE refresh_tokens SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId]
    );
}

async function purgeExpiredRefreshTokens() {
    await pool.query(
        `DELETE FROM refresh_tokens
         WHERE expires_at < now() OR revoked_at IS NOT NULL`
    );
}

async function addAllowedTool(userId, toolName) {
    await pool.query(
        `INSERT INTO allowed_tools (user_id, tool_name)
         VALUES ($1, $2)
         ON CONFLICT (user_id, tool_name) DO NOTHING`,
        [userId, toolName]
    );
}

async function removeAllowedTool(userId, toolName) {
    await pool.query(
        `DELETE FROM allowed_tools WHERE user_id = $1 AND tool_name = $2`,
        [userId, toolName]
    );
}

async function listAllowedTools(userId) {
    const { rows } = await pool.query(
        `SELECT tool_name FROM allowed_tools WHERE user_id = $1 ORDER BY tool_name`,
        [userId]
    );
    return rows.map(r => r.tool_name);
}

async function isToolAllowed(userId, toolName) {
    const { rows } = await pool.query(
        `SELECT 1 FROM allowed_tools WHERE user_id = $1 AND tool_name = $2 LIMIT 1`,
        [userId, toolName]
    );
    return rows.length > 0;
}

async function isRelayAppEnabled(userId) {
    const { rows } = await pool.query(
        `SELECT relay_enabled_app FROM usuarios WHERE id = $1`,
        [userId]
    );
    return !!(rows[0] && rows[0].relay_enabled_app);
}

async function setRelayApp(userId, enabled) {
    await pool.query(
        `UPDATE usuarios SET relay_enabled_app = $1 WHERE id = $2`,
        [!!enabled, userId]
    );
}

async function countDevicesWithFcm() {
    const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM usuarios WHERE fcm_token IS NOT NULL AND fcm_token <> ''`
    );
    return rows[0].n;
}

module.exports = {
    pool,
    generateHookToken,
    createUser,
    findUserByEmail,
    findUserById,
    findUserByHookToken,
    updateUserFcm,
    listFcmTokensForUser,
    removeBadFcmToken,
    rotateHookTokenFor,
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
    setRelayApp,
    countDevicesWithFcm
};
