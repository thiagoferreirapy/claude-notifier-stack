// Claude Notifier — auth (bcrypt + JWT)

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { createUser, findUserByEmail, findUserById } = require('./db');

const JWT_SECRET = process.env.JWT_SECRET || 'troca-este-jwt-secret';
if (JWT_SECRET.startsWith('troca-')) {
    console.warn('[WARN] JWT_SECRET usando default. Defina JWT_SECRET no .env.');
}

const BCRYPT_ROUNDS = 10;
const JWT_EXPIRES_IN = '30d';

function isValidEmail(email) {
    return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function register({ nome, sobrenome, email, senha, confirmarSenha }) {
    if (typeof nome !== 'string' || !nome.trim()) return { error: 'nome obrigatório' };
    if (typeof sobrenome !== 'string' || !sobrenome.trim()) return { error: 'sobrenome obrigatório' };
    if (!isValidEmail(email)) return { error: 'email inválido' };
    if (typeof senha !== 'string' || senha.length < 6) return { error: 'senha precisa ter pelo menos 6 caracteres' };
    if (senha !== confirmarSenha) return { error: 'senhas não conferem' };

    if (findUserByEmail(email.toLowerCase().trim())) {
        return { error: 'email já cadastrado' };
    }

    const senhaHash = await bcrypt.hash(senha, BCRYPT_ROUNDS);
    const userId = createUser({
        nome: nome.trim(),
        sobrenome: sobrenome.trim(),
        email: email.toLowerCase().trim(),
        senhaHash
    });
    return { ok: true, userId };
}

async function login({ email, senha }) {
    if (!isValidEmail(email)) return { error: 'email inválido' };
    if (typeof senha !== 'string' || !senha) return { error: 'senha obrigatória' };

    const user = findUserByEmail(email.toLowerCase().trim());
    if (!user) return { error: 'credenciais inválidas' };

    const valid = await bcrypt.compare(senha, user.senha_hash);
    if (!valid) return { error: 'credenciais inválidas' };

    const token = jwt.sign(
        { sub: user.id, email: user.email },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
    );
    return {
        ok: true,
        token,
        user: {
            id: user.id,
            nome: user.nome,
            sobrenome: user.sobrenome,
            email: user.email,
            fcm_token: user.fcm_token || null
        }
    };
}

function requireAuth(req, res, next) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'não autenticado' });

    try {
        const payload = jwt.verify(token, JWT_SECRET);
        const user = findUserById(payload.sub);
        if (!user) return res.status(401).json({ error: 'usuário não encontrado' });
        req.user = user;
        next();
    } catch {
        return res.status(401).json({ error: 'token inválido ou expirado' });
    }
}

module.exports = { register, login, requireAuth };
