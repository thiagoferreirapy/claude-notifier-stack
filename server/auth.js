// Claude Notifier — auth (bcrypt + JWT + refresh + lockout)

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const {
    createUser,
    findUserByEmail,
    findUserById,
    updatePasswordHash,
    updateUserNames,
    bumpTokenVersion,
    setLockout,
    markLoginSuccess,
    insertRefreshToken,
    findRefreshToken,
    revokeRefreshTokenById,
    revokeAllRefreshForUser
} = require('./db');

// ---------- Configuração ----------

const JWT_SECRET = process.env.JWT_SECRET || '';
const NODE_ENV = process.env.NODE_ENV || 'development';
const PROD = NODE_ENV === 'production';

if (!JWT_SECRET || JWT_SECRET.startsWith('troca-')) {
    if (PROD) {
        console.error('[FATAL] JWT_SECRET ausente ou usando default em produção. Aborta.');
        process.exit(1);
    }
    console.warn('[WARN] JWT_SECRET ausente/default — só aceitável em desenvolvimento.');
}
if (JWT_SECRET && JWT_SECRET.length < 32 && PROD) {
    console.error('[FATAL] JWT_SECRET muito curto em prod (mínimo 32 chars). Aborta.');
    process.exit(1);
}

const BCRYPT_ROUNDS = 12;
const BCRYPT_REHASH_THRESHOLD = 12;     // valores menores que isso fazem rehash no login
const ACCESS_TOKEN_TTL = '15m';
const REFRESH_TOKEN_TTL_DAYS = 30;
const REFRESH_TOKEN_TTL_MS = REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;

// Lockout
const LOCKOUT_MAX_FAILS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;   // 15 min

// Senha
const PASS_MIN_LEN = 8;

// ---------- Helpers ----------

function isValidEmail(email) {
    return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validatePassword(senha) {
    if (typeof senha !== 'string') return 'senha obrigatória';
    if (senha.length < PASS_MIN_LEN) return `senha precisa ter pelo menos ${PASS_MIN_LEN} caracteres`;
    if (!/[A-Za-z]/.test(senha)) return 'senha precisa ter ao menos uma letra';
    if (!/[0-9]/.test(senha)) return 'senha precisa ter ao menos um número';
    return null;
}

function hashRefreshToken(raw) {
    return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function generateRefreshToken() {
    return crypto.randomBytes(48).toString('hex');
}

function signAccessToken(user) {
    return jwt.sign(
        {
            sub: user.id,
            email: user.email,
            tv: user.token_version || 0
        },
        JWT_SECRET,
        { expiresIn: ACCESS_TOKEN_TTL }
    );
}

async function issueRefreshToken(userId) {
    const raw = generateRefreshToken();
    const hash = hashRefreshToken(raw);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS).toISOString();
    await insertRefreshToken(userId, hash, expiresAt);
    return { raw, expiresAt };
}

function userPublic(user, hookToken) {
    return {
        id: user.id,
        nome: user.nome,
        sobrenome: user.sobrenome,
        email: user.email,
        fcm_token: user.fcm_token || null,
        hook_token: hookToken || user.hook_token || null
    };
}

// ---------- Register / Login / Refresh / Logout ----------

async function register({ nome, sobrenome, email, senha, confirmarSenha }) {
    if (typeof nome !== 'string' || !nome.trim()) return { error: 'nome obrigatório' };
    if (typeof sobrenome !== 'string' || !sobrenome.trim()) return { error: 'sobrenome obrigatório' };
    if (!isValidEmail(email)) return { error: 'email inválido' };

    const passErr = validatePassword(senha);
    if (passErr) return { error: passErr };
    if (senha !== confirmarSenha) return { error: 'senhas não conferem' };

    if (await findUserByEmail(email.toLowerCase().trim())) {
        return { error: 'email já cadastrado' };
    }

    const senhaHash = await bcrypt.hash(senha, BCRYPT_ROUNDS);
    const { id: userId, hookToken } = await createUser({
        nome: nome.trim(),
        sobrenome: sobrenome.trim(),
        email: email.toLowerCase().trim(),
        senhaHash
    });
    return { ok: true, userId, hookToken };
}

async function login({ email, senha }) {
    if (!isValidEmail(email)) return { error: 'credenciais inválidas' };
    if (typeof senha !== 'string' || !senha) return { error: 'credenciais inválidas' };

    const user = await findUserByEmail(email.toLowerCase().trim());
    if (!user) {
        // Mesma mensagem pra anti-enumeração; faz bcrypt fake pra timing-equal
        await bcrypt.compare(senha, '$2b$12$fakehashfakehashfakehashfakehashfakehashfake');
        return { error: 'credenciais inválidas' };
    }

    // Lockout?
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
        const remainingMin = Math.ceil((new Date(user.locked_until) - new Date()) / 60000);
        return { error: `conta bloqueada — tente novamente em ${remainingMin} min` };
    }

    const valid = await bcrypt.compare(senha, user.senha_hash);
    if (!valid) {
        const fails = (user.failed_login_count || 0) + 1;
        if (fails >= LOCKOUT_MAX_FAILS) {
            const lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString();
            await setLockout(user.id, fails, lockedUntil);
            console.warn(`[AUTH] user_id=${user.id} bloqueado até ${lockedUntil} (${fails} falhas)`);
        } else {
            await setLockout(user.id, fails, null);
        }
        return { error: 'credenciais inválidas' };
    }

    // Sucesso: zera contador, atualiza last_login_at
    await markLoginSuccess(user.id);

    // Rehash se rounds estiver desatualizado
    try {
        const currentRounds = parseInt(user.senha_hash.split('$')[2] || '0', 10);
        if (currentRounds && currentRounds < BCRYPT_REHASH_THRESHOLD) {
            const newHash = await bcrypt.hash(senha, BCRYPT_ROUNDS);
            await updatePasswordHash(user.id, newHash);
            console.log(`[AUTH] user_id=${user.id} rehash bcrypt ${currentRounds} → ${BCRYPT_ROUNDS}`);
        }
    } catch { /* não-crítico */ }

    const accessToken = signAccessToken(user);
    const { raw: refreshToken, expiresAt: refreshExpiresAt } = await issueRefreshToken(user.id);

    return {
        ok: true,
        token: accessToken,
        refreshToken,
        refreshExpiresAt,
        accessTokenTtlSeconds: 15 * 60,
        hookToken: user.hook_token || null,
        user: userPublic(user)
    };
}

async function refresh({ refreshToken }) {
    if (typeof refreshToken !== 'string' || !refreshToken) {
        return { error: 'refresh_token ausente' };
    }
    const hash = hashRefreshToken(refreshToken);
    const row = await findRefreshToken(hash);
    if (!row) return { error: 'refresh_token inválido' };
    if (row.revoked_at) return { error: 'refresh_token revogado' };
    if (new Date(row.expires_at) < new Date()) {
        await revokeRefreshTokenById(row.id);
        return { error: 'refresh_token expirado' };
    }

    const user = await findUserById(row.user_id);
    if (!user) {
        await revokeRefreshTokenById(row.id);
        return { error: 'usuário não encontrado' };
    }

    // Rotaciona: revoga o usado e emite um novo
    await revokeRefreshTokenById(row.id);
    const accessToken = signAccessToken(user);
    const { raw: newRefresh, expiresAt: refreshExpiresAt } = await issueRefreshToken(user.id);

    return {
        ok: true,
        token: accessToken,
        refreshToken: newRefresh,
        refreshExpiresAt,
        accessTokenTtlSeconds: 15 * 60
    };
}

async function logout({ refreshToken, all, userId }) {
    if (all && userId) {
        await revokeAllRefreshForUser(userId);
        await bumpTokenVersion(userId);
        return { ok: true, all: true };
    }
    if (refreshToken && typeof refreshToken === 'string') {
        const row = await findRefreshToken(hashRefreshToken(refreshToken));
        if (row && !row.revoked_at) await revokeRefreshTokenById(row.id);
    }
    return { ok: true };
}

async function updateProfile(userId, { nome, sobrenome, senha_atual, nova_senha, confirmarSenha }) {
    const user = await findUserById(userId);
    if (!user) return { error: 'usuário não encontrado' };

    // Password change requested
    if (nova_senha !== undefined && nova_senha !== '') {
        if (!senha_atual) return { error: 'senha_atual obrigatória' };
        const valid = await bcrypt.compare(senha_atual, user.senha_hash);
        if (!valid) return { error: 'senha atual incorreta' };
        const passErr = validatePassword(nova_senha);
        if (passErr) return { error: passErr };
        if (nova_senha !== confirmarSenha) return { error: 'senhas não conferem' };

        const hash = await bcrypt.hash(nova_senha, BCRYPT_ROUNDS);
        await updatePasswordHash(userId, hash);
        await bumpTokenVersion(userId);
        await revokeAllRefreshForUser(userId);

        // Issue fresh tokens so the current session stays valid
        const refreshed = await findUserById(userId);
        const newAccessToken = signAccessToken(refreshed);
        const { raw: newRefreshToken } = await issueRefreshToken(userId);

        if (nome !== undefined || sobrenome !== undefined) {
            const newNome = (nome !== undefined ? nome : user.nome).trim();
            const newSobrenome = (sobrenome !== undefined ? sobrenome : user.sobrenome).trim();
            if (!newNome) return { error: 'nome obrigatório' };
            await updateUserNames(userId, newNome, newSobrenome);
        }

        const updated = await findUserById(userId);
        return {
            ok: true,
            user: { id: updated.id, nome: updated.nome, sobrenome: updated.sobrenome, email: updated.email },
            token: newAccessToken,
            refreshToken: newRefreshToken
        };
    }

    // Profile fields only
    if (nome !== undefined || sobrenome !== undefined) {
        const newNome = (nome !== undefined ? nome : user.nome).trim();
        const newSobrenome = (sobrenome !== undefined ? sobrenome : user.sobrenome).trim();
        if (!newNome) return { error: 'nome obrigatório' };
        await updateUserNames(userId, newNome, newSobrenome);
    }

    const updated = await findUserById(userId);
    return {
        ok: true,
        user: { id: updated.id, nome: updated.nome, sobrenome: updated.sobrenome, email: updated.email }
    };
}

async function requireAuth(req, res, next) {
    const auth = req.headers.authorization || '';
    let token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token && req.query && typeof req.query.access_token === 'string') {
        token = req.query.access_token;
    }
    if (!token) return res.status(401).json({ error: 'não autenticado' });

    let payload;
    try {
        payload = jwt.verify(token, JWT_SECRET);
    } catch {
        return res.status(401).json({ error: 'token inválido ou expirado' });
    }

    try {
        const user = await findUserById(payload.sub);
        if (!user) return res.status(401).json({ error: 'usuário não encontrado' });

        // tokenVersion check — invalida tokens antigos quando a versão é incrementada
        const tv = typeof payload.tv === 'number' ? payload.tv : 0;
        if (tv !== (user.token_version || 0)) {
            return res.status(401).json({ error: 'sessão expirada' });
        }

        req.user = user;
        next();
    } catch (err) {
        console.error('[AUTH] requireAuth erro:', err.message);
        return res.status(500).json({ error: 'erro interno' });
    }
}

module.exports = {
    register,
    login,
    refresh,
    logout,
    updateProfile,
    requireAuth,
    REFRESH_TOKEN_TTL_DAYS
};
