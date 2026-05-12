// Claude Notifier — servidor
//
// Endpoints:
//   POST /auth/register                    ← cria usuário (rate-limited)
//   POST /auth/login                       ← access JWT (15min) + refresh token (30d)
//   POST /auth/refresh                     ← troca refresh por novo access+refresh (rotação)
//   POST /auth/logout                      ← revoga refresh; { all: true } + JWT revoga tudo
//   GET  /auth/hook-token                  ← (JWT) lê hook_token do usuário
//   POST /auth/hook-token                  ← (JWT) rotaciona hook_token
//   POST /auth/update-fcm-token            ← (JWT) sincroniza FCM token do device
//   POST /claude-stopped?token=HOOK_TOKEN  ← Stop hook (per-user via hook_token)
//   POST /claude-pretool?token=HOOK_TOKEN  ← PreToolUse hook (segura conexão até /decide)
//   POST /decide                           ← (JWT) app responde Yes/No de permissão
//   GET  /events                           ← (JWT via Bearer ou ?access_token=) SSE debug
//   GET  /health                           ← status básico
//   GET  /*                                ← serve estático de ../front

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');

const {
    listFcmTokensForUser,
    removeBadFcmToken,
    updateUserFcm,
    findUserByHookToken,
    rotateHookTokenFor,
    purgeExpiredRefreshTokens,
    addAllowedTool,
    removeAllowedTool,
    listAllowedTools,
    isToolAllowed,
    isRelayAppEnabled,
    setRelayApp,
    countDevicesWithFcm
} = require('./db');
const auth = require('./auth');

const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const PROD = NODE_ENV === 'production';
const HOOK_TOKEN = process.env.HOOK_TOKEN || 'troca-este-do-hook';
const FRONT_DIR = path.resolve(__dirname, '..', 'front');

// Sanitiza email pra log (não imprime PII completa)
function logIdent(emailOrUser) {
    const email = typeof emailOrUser === 'string' ? emailOrUser : emailOrUser?.email;
    if (!email) return '?';
    const [u, d] = email.split('@');
    if (!d) return 'redacted';
    const userMasked = u.length <= 2 ? u : u.slice(0, 1) + '***' + u.slice(-1);
    return `${userMasked}@${d}`;
}

// PreToolUse: segura a resposta HTTP do hook até o app decidir.
// Map<id, { res, timer, toolName, toolInput, cwd, receivedAt }>
const pendingDecisions = new Map();
const DECISION_TIMEOUT_MS = 30_000;

// Tools que não precisam aprovação remota — respondemos {} pro hook (defer pro Claude),
// que vai aplicar as regras locais (allowlist) e seguir sem pingar o celular.
const SAFE_TOOLS = new Set([
    'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'TodoWrite'
]);

// ---------- Firebase Admin ----------

let firebaseReady = false;
if (process.env.FIREBASE) {
    try {
        const serviceAccount = JSON.parse(process.env.FIREBASE);
        admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
        firebaseReady = true;
        console.log(`[FIREBASE] inicializado (project: ${serviceAccount.project_id})`);
    } catch (err) {
        console.error('[FIREBASE] falha ao inicializar:', err.message);
    }
} else {
    console.warn('[FIREBASE] FIREBASE env var ausente — push FCM desabilitado');
}

const app = express();

// Trust X-Forwarded-* (necessário pra rate-limit por IP atrás de proxy/ngrok)
app.set('trust proxy', 1);

// Headers de segurança HTTP
app.use(helmet({
    // SSE precisa que o front faça XHR same-origin; CSP padrão do helmet quebra
    // alguns serviços inline. Mantemos default dele e relaxamos só se quebrar.
    contentSecurityPolicy: PROD ? undefined : false
}));

app.use(express.json({ limit: '1mb' }));

// Rate limit — auth: 5 tentativas / 15min por IP
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'muitas tentativas — tente novamente em 15 min' },
    skipSuccessfulRequests: true
});

// Rate limit — refresh: mais permissivo (renovação periódica é normal)
const refreshLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'muitas renovações — tente em 15 min' }
});

// Log de request (sem body, sem URL com query — tokens vão na query)
app.use((req, res, next) => {
    const ts = new Date().toISOString();
    const route = req.path; // sem querystring
    let bodyInfo = '';
    if (req.method === 'POST' && req.body && typeof req.body === 'object') {
        const keys = Object.keys(req.body).filter((k) => !/(senha|password|token|jwt)/i.test(k));
        const eventName = req.body.hook_event_name || req.body.type || '';
        bodyInfo = ` event=${eventName || '-'} keys=[${keys.join(',')}]`;
    }
    console.log(`[REQ] ${ts} ${req.method} ${route}${bodyInfo}`);
    next();
});

// Limpa refresh tokens expirados periodicamente
setInterval(async () => {
    try { await purgeExpiredRefreshTokens(); }
    catch (err) { console.warn('[DB] purge refresh tokens falhou:', err.message); }
}, 60 * 60 * 1000);

// SSE clients (browser/debug)
const clients = new Set();

// ---------- Middleware: hook token por usuário ----------
// Resolve ?token= contra usuarios.hook_token e popula req.hookUser.
// Fallback: aceita HOOK_TOKEN global por compatibilidade (dev/debug).

async function requireHookToken(req, res, next) {
    const provided = req.query.token || req.headers['x-auth-token'];
    if (!provided) return res.status(401).json({ error: 'token ausente' });

    try {
        const user = await findUserByHookToken(provided);
        if (user) {
            req.hookUser = user;
            return next();
        }

        if (HOOK_TOKEN && !HOOK_TOKEN.startsWith('troca-este') && provided === HOOK_TOKEN) {
            console.warn('[HOOK] usando HOOK_TOKEN global — sem usuário associado');
            req.hookUser = null;
            return next();
        }

        return res.status(401).json({ error: 'token inválido' });
    } catch (err) {
        console.error('[HOOK_TOKEN] erro:', err.message);
        return res.status(500).json({ error: 'erro interno' });
    }
}

// ---------- Auth: register / login ----------

app.post('/auth/register', authLimiter, async (req, res) => {
    try {
        const result = await auth.register(req.body || {});
        if (result.error) return res.status(400).json(result);
        console.log(`[AUTH] cadastro: ${logIdent(req.body && req.body.email)} → user_id=${result.userId}`);
        res.json(result);
    } catch (err) {
        console.error('[AUTH] erro no register:', err.message);
        res.status(500).json({ error: 'erro interno' });
    }
});

app.post('/auth/login', authLimiter, async (req, res) => {
    try {
        const result = await auth.login(req.body || {});
        if (result.error) return res.status(401).json(result);
        console.log(`[AUTH] login OK: user_id=${result.user.id} (${logIdent(result.user)})`);
        res.json(result);
    } catch (err) {
        console.error('[AUTH] erro no login:', err.message);
        res.status(500).json({ error: 'erro interno' });
    }
});

app.post('/auth/refresh', refreshLimiter, async (req, res) => {
    try {
        const result = await auth.refresh(req.body || {});
        if (result.error) return res.status(401).json(result);
        res.json(result);
    } catch (err) {
        console.error('[AUTH] erro no refresh:', err.message);
        res.status(500).json({ error: 'erro interno' });
    }
});

app.post('/auth/logout', async (req, res) => {
    const body = req.body || {};
    // Modo "all": exige JWT pra revogar todos os refresh tokens + bumpar tokenVersion
    if (body.all === true) {
        return auth.requireAuth(req, res, async () => {
            const result = await auth.logout({ all: true, userId: req.user.id });
            console.log(`[AUTH] logout-all user_id=${req.user.id}`);
            res.json(result);
        });
    }
    // Modo padrão: revoga só o refresh token informado (sem JWT necessário)
    const result = await auth.logout({ refreshToken: body.refreshToken });
    res.json(result);
});

// ---------- Hook token (autenticado) ----------
// GET  → devolve o hook_token atual do usuário (criado no register)
// POST { rotate: true } → gera um novo, invalida o antigo

app.get('/auth/hook-token', auth.requireAuth, (req, res) => {
    res.json({ ok: true, hookToken: req.user.hook_token || null });
});

app.post('/auth/hook-token', auth.requireAuth, async (req, res) => {
    const rotate = !!(req.body && req.body.rotate);
    if (rotate || !req.user.hook_token) {
        const newToken = await rotateHookTokenFor(req.user.id);
        console.log(`[HOOK_TOKEN] ${rotate ? 'rotacionado' : 'gerado'} pra ${req.user.email}`);
        return res.json({ ok: true, hookToken: newToken, rotated: rotate });
    }
    res.json({ ok: true, hookToken: req.user.hook_token, rotated: false });
});

// ---------- Tools sempre permitidas (autenticado) ----------

app.get('/auth/allowed-tools', auth.requireAuth, async (req, res) => {
    res.json({ ok: true, tools: await listAllowedTools(req.user.id) });
});

app.delete('/auth/allowed-tools/:tool', auth.requireAuth, async (req, res) => {
    const tool = decodeURIComponent(req.params.tool);
    await removeAllowedTool(req.user.id, tool);
    console.log(`[ALLOWED] ${tool} removida para ${req.user.email}`);
    res.json({ ok: true });
});

// ---------- Perfil do usuário (autenticado) ----------

app.put('/auth/profile', auth.requireAuth, async (req, res) => {
    try {
        const result = await auth.updateProfile(req.user.id, req.body || {});
        if (result.error) return res.status(400).json(result);
        console.log(`[AUTH] profile updated: user_id=${req.user.id} (${logIdent(req.user)})`);
        res.json(result);
    } catch (err) {
        console.error('[AUTH] erro no updateProfile:', err.message);
        res.status(500).json({ error: 'erro interno' });
    }
});

// ---------- Atualização de FCM token (autenticado) ----------

app.post('/auth/update-fcm-token', auth.requireAuth, async (req, res) => {
    const { token, platform } = req.body || {};
    if (!token || typeof token !== 'string') {
        return res.status(400).json({ error: 'token ausente ou inválido' });
    }
    const current = req.user.fcm_token;
    const changed = current !== token;
    if (changed) {
        await updateUserFcm(req.user.id, token, platform || null);
        console.log(`[FCM] usuario ${req.user.email}: token ${current ? 'ATUALIZADO' : 'REGISTRADO'} (${platform || '?'})`);
    } else {
        console.log(`[FCM] usuario ${req.user.email}: token igual, mantém`);
    }
    res.json({ ok: true, changed });
});

// ---------- SSE stream (browser/debug) ----------

app.get('/events', auth.requireAuth, (req, res) => {
    res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    res.write(': connected\n\n');

    const client = { res, connectedAt: Date.now() };
    clients.add(client);
    console.log(`[SSE] conectado (total: ${clients.size})`);

    const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* close handler limpa */ }
    }, 25000);

    req.on('close', () => {
        clearInterval(ping);
        clients.delete(client);
        console.log(`[SSE] desconectado (total: ${clients.size})`);
    });
});

// ---------- PreToolUse hook: segura a conexão até o app decidir ----------
// O Claude Code respeita a resposta JSON desse hook e pula o prompt local
// se a gente devolver { hookSpecificOutput: { permissionDecision: "allow"|"deny" } }.

app.post('/claude-pretool', requireHookToken, async (req, res) => {
    const payload = req.body || {};
    const eventName = payload.hook_event_name || 'PreToolUse';
    const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : null;
    const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : null;
    const toolPreview = toolInput
        ? (toolInput.command || toolInput.file_path || toolInput.path || toolInput.url || toolInput.pattern || '')
        : '';
    const cwd = payload.cwd || null;

    // Tool que o usuário marcou como "sempre aprovar" — responde allow direto, sem push.
    if (req.hookUser && toolName && await isToolAllowed(req.hookUser.id, toolName)) {
        console.log(`[PRETOOL] ${toolName} → sempre permitida (${req.hookUser.email})`);
        return res.json({
            hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'allow',
                permissionDecisionReason: 'Aprovado permanentemente pelo usuário'
            }
        });
    }

    // Read-only / sempre seguro: responde {} (defer pro Claude) sem pingar o app.
    if (toolName && SAFE_TOOLS.has(toolName)) {
        return res.json({});
    }

    const id = crypto.randomBytes(8).toString('hex');
    const receivedAt = new Date().toISOString();

    console.log('\n[PRETOOL] ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`[PRETOOL] ${receivedAt} (${eventName}) id=${id}`);
    console.log(`[PRETOOL] cwd:    ${cwd || '(não informado)'}`);
    console.log(`[PRETOOL] tool:   ${toolName || '(?)'}`);
    console.log(`[PRETOOL] input:  ${toolPreview || '(?)'}`);

    const event = {
        type: 'claude-asking',
        id,
        toolName,
        toolInput,
        toolPreview,
        cwd,
        receivedAt
    };

    // SSE broadcast (browser/debug)
    const data = `data: ${JSON.stringify(event)}\n\n`;
    let sseDelivered = 0;
    for (const client of clients) {
        try { client.res.write(data); sseDelivered++; }
        catch { clients.delete(client); }
    }
    console.log(`[PRETOOL] SSE: ${sseDelivered}/${clients.size} clients`);

    // FCM push (filtra pelo usuário dono do hook_token)
    if (firebaseReady && req.hookUser) {
        const rows = await listFcmTokensForUser(req.hookUser.id);
        console.log(`[PRETOOL] usuário: ${req.hookUser.email} (${rows.length} device${rows.length === 1 ? '' : 's'})`);
        if (rows.length > 0) {
            const cwdShort = cwd ? cwd.split(/[\\/]/).pop() : null;
            const toolPreviewShort = toolPreview && toolPreview.length > 120
                ? toolPreview.slice(0, 119) + '…'
                : toolPreview;
            const title = cwdShort
                ? `Claude pede permissão — ${cwdShort}`
                : 'Claude pede permissão';
            const body = toolName
                ? (toolPreviewShort ? `${toolName}: ${toolPreviewShort}` : toolName)
                : 'Aguardando autorização';
            const fcmData = {
                useNativePlugin: 'true',
                title,
                body,
                type: 'claude-asking',
                id,
                cwd: cwd || '',
                toolName: toolName || '',
                toolPreview: toolPreviewShort || '',
                receivedAt
            };
            const tokens = rows.map(r => r.fcm_token);
            const message = {
                tokens,
                data: fcmData,
                android: { priority: 'high' }
            };
            try {
                const response = await admin.messaging().sendEachForMulticast(message);
                response.responses.forEach((r, idx) => {
                    if (!r.success) {
                        const code = r.error?.code;
                        if (code === 'messaging/registration-token-not-registered' ||
                            code === 'messaging/invalid-registration-token') {
                            removeBadFcmToken(tokens[idx]).catch(e => console.warn('[FCM] remove bad token falhou:', e.message));
                            console.log(`[FCM] removido token inválido (${code})`);
                        }
                    }
                });
                console.log(`[PRETOOL] FCM: ${response.successCount}/${rows.length}`);
            } catch (err) {
                console.error('[PRETOOL] FCM erro:', err.message);
            }
        }
    }

    // Timer de fallback: se o app não decidir, devolve permissionDecision: "ask"
    // — força o Claude Code a mostrar o prompt na CLI em vez de auto-aprovar
    // (que é o que `{}` causava em Bash sem allowlist específica).
    const timer = setTimeout(() => {
        if (pendingDecisions.has(id)) {
            console.log(`[PRETOOL] timeout id=${id} — devolvendo "ask" (CLI/IDE decide)`);
            pendingDecisions.delete(id);
            try {
                res.json({
                    hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'ask',
                        permissionDecisionReason: 'App não respondeu a tempo — aguardando decisão na CLI/IDE'
                    }
                });
            } catch { /* já fechou */ }
        }
    }, DECISION_TIMEOUT_MS);

    pendingDecisions.set(id, { res, timer, toolName, toolInput, cwd, receivedAt });
    console.log(`[PRETOOL] aguardando decisão (timeout ${DECISION_TIMEOUT_MS / 1000}s)`);
    console.log('[PRETOOL] ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    // res.json() acontece no /decide ou no timeout
});

// ---------- App decide a permissão ----------

app.post('/decide', auth.requireAuth, async (req, res) => {
    const { id, decision, reason, allowAlways } = req.body || {};
    if (!id || typeof id !== 'string') {
        return res.status(400).json({ error: 'id obrigatório' });
    }
    if (!['approve', 'deny'].includes(decision)) {
        return res.status(400).json({ error: 'decision precisa ser approve ou deny' });
    }
    const pending = pendingDecisions.get(id);
    if (!pending) {
        return res.status(404).json({ error: 'decisão expirada ou inexistente' });
    }
    clearTimeout(pending.timer);
    pendingDecisions.delete(id);

    const hookResponse = {
        hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: decision === 'approve' ? 'allow' : 'deny',
            permissionDecisionReason: reason || (decision === 'approve'
                ? 'Aprovado pelo usuário via app'
                : 'Negado pelo usuário via app')
        }
    };

    if (decision === 'approve' && allowAlways && pending.toolName) {
        await addAllowedTool(req.user.id, pending.toolName);
        console.log(`[DECIDE] ${pending.toolName} adicionada em always-allowed para ${req.user.email}`);
    }

    try {
        pending.res.json(hookResponse);
        console.log(`[DECIDE] id=${id} → ${decision}${allowAlways ? ' (always)' : ''} (user: ${req.user.email}, tool: ${pending.toolName || '?'})`);
    } catch (err) {
        console.error('[DECIDE] erro ao responder hook pendente:', err.message);
        return res.status(500).json({ error: 'falha ao responder o hook' });
    }
    res.json({ ok: true, decision });
});

// ---------- Hook do Claude Code ----------
// Aceita dois eventos do Claude Code, distinguidos por payload.hook_event_name:
//   "Stop"          → fim de resposta. Carrega last_assistant_message.
//   "Notification"  → Claude pediu permissão / ficou idle 60s. Carrega payload.message.
// A URL é a mesma; o settings.json mapeia ambos os hooks pra cá.

app.post('/claude-stopped', requireHookToken, async (req, res) => {
    const payload = req.body || {};
    const eventName = payload.hook_event_name || 'Stop';
    const isWaiting = eventName === 'Notification';
    const isPermissionRequest = eventName === 'PermissionRequest';

    const lastMessage = typeof payload.last_assistant_message === 'string'
        ? payload.last_assistant_message
        : null;

    const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : null;
    const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : null;
    const toolPreview = toolInput
        ? (toolInput.command || toolInput.file_path || toolInput.path || toolInput.url || toolInput.pattern || '')
        : '';

    let event;
    if (isPermissionRequest) {
        event = {
            type: 'claude-permission-request',
            toolName,
            toolInput,
            toolPreview,
            permissionMode: payload.permission_mode || null,
            suggestions: Array.isArray(payload.permission_suggestions) ? payload.permission_suggestions : [],
            cwd: payload.cwd || null,
            receivedAt: new Date().toISOString()
        };
    } else if (isWaiting) {
        event = {
            type: 'claude-waiting',
            message: typeof payload.message === 'string' && payload.message
                ? payload.message
                : 'Claude precisa da sua atenção',
            cwd: payload.cwd || null,
            receivedAt: new Date().toISOString()
        };
    } else {
        event = {
            type: 'claude-stopped',
            reason: payload.stop_hook_reason || 'end_turn',
            cwd: payload.cwd || null,
            lastMessage,
            receivedAt: new Date().toISOString()
        };
    }

    console.log('\n[HOOK] ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`[HOOK] ${event.receivedAt} (${eventName})`);
    console.log(`[HOOK] cwd:    ${event.cwd ?? '(não informado)'}`);
    if (isPermissionRequest) {
        console.log(`[HOOK] tool:   ${toolName || '(?)'}`);
        console.log(`[HOOK] input:  ${toolPreview || '(?)'}`);
        console.log(`[HOOK] mode:   ${event.permissionMode || '(?)'}`);
    } else if (isWaiting) {
        console.log(`[HOOK] msg:    ${event.message}`);
    } else {
        console.log(`[HOOK] reason: ${event.reason}`);
        console.log(`[HOOK] msg:    ${lastMessage ? lastMessage.length + ' chars' : '(sem mensagem)'}`);
    }
    console.log(`[HOOK] payload keys: [${Object.keys(payload).join(', ') || '(vazio)'}]`);
    console.log('[HOOK] ── raw payload ──');
    console.log(JSON.stringify(payload, null, 2));
    console.log('[HOOK] ── event enviado ──');
    console.log(JSON.stringify(event, null, 2));
    console.log('[HOOK] ─────────────────');

    // SSE broadcast (browser)
    const data = `data: ${JSON.stringify(event)}\n\n`;
    let sseDelivered = 0;
    for (const client of clients) {
        try { client.res.write(data); sseDelivered++; }
        catch { clients.delete(client); }
    }
    console.log(`[HOOK] SSE: ${sseDelivered}/${clients.size} clients`);

    // FCM push (filtra pelo usuário dono do hook_token)
    let fcmDelivered = 0;
    let fcmFailed = 0;
    let fcmRegistered = 0;
    if (firebaseReady && req.hookUser) {
        const rows = await listFcmTokensForUser(req.hookUser.id);
        fcmRegistered = rows.length;
        console.log(`[HOOK] usuário: ${req.hookUser.email} (${rows.length} device${rows.length === 1 ? '' : 's'})`);
        if (rows.length > 0) {
            const cwdShort = event.cwd ? event.cwd.split(/[\\/]/).pop() : null;
            const FCM_MAX_MSG = 3500;
            const lastMessageForFcm = lastMessage
                ? (lastMessage.length > FCM_MAX_MSG ? lastMessage.slice(0, FCM_MAX_MSG) + '…' : lastMessage)
                : '';
            const firstLine = lastMessage ? lastMessage.trim().split('\n')[0] : '';
            const bodyPreview = firstLine.length > 140 ? firstLine.slice(0, 139) + '…' : firstLine;

            let title;
            let body;
            let fcmData;
            if (isPermissionRequest) {
                const toolPreviewShort = toolPreview && toolPreview.length > 120
                    ? toolPreview.slice(0, 119) + '…'
                    : toolPreview;
                title = cwdShort
                    ? `Claude pede permissão — ${cwdShort}`
                    : 'Claude pede permissão';
                body = toolName
                    ? (toolPreviewShort ? `${toolName}: ${toolPreviewShort}` : toolName)
                    : 'Aguardando autorização de tool';
                fcmData = {
                    useNativePlugin: 'true',
                    title,
                    body,
                    type: event.type,
                    cwd: event.cwd || '',
                    toolName: toolName || '',
                    toolPreview: toolPreviewShort || '',
                    permissionMode: event.permissionMode || '',
                    suggestions: JSON.stringify(event.suggestions || []),
                    receivedAt: event.receivedAt
                };
            } else if (isWaiting) {
                title = cwdShort ? `Claude — ${cwdShort}` : 'Claude precisa da sua atenção';
                body = event.message;
                fcmData = {
                    useNativePlugin: 'true',
                    title,
                    body,
                    type: event.type,
                    cwd: event.cwd || '',
                    message: event.message || '',
                    receivedAt: event.receivedAt
                };
            } else {
                title = cwdShort ? `Claude — ${cwdShort}` : 'Claude terminou';
                body = bodyPreview || `Resposta concluída • ${event.reason}`;
                fcmData = {
                    useNativePlugin: 'true',
                    title,
                    body,
                    type: event.type,
                    cwd: event.cwd || '',
                    reason: event.reason,
                    receivedAt: event.receivedAt,
                    lastMessage: lastMessageForFcm
                };
            }

            const tokens = rows.map(r => r.fcm_token);
            const message = {
                tokens,
                data: fcmData,
                android: { priority: 'high' }
            };
            try {
                const response = await admin.messaging().sendEachForMulticast(message);
                fcmDelivered = response.successCount;
                fcmFailed = response.failureCount;
                response.responses.forEach((r, idx) => {
                    if (!r.success) {
                        const code = r.error?.code;
                        if (code === 'messaging/registration-token-not-registered' ||
                            code === 'messaging/invalid-registration-token') {
                            removeBadFcmToken(tokens[idx]).catch(e => console.warn('[FCM] remove bad token falhou:', e.message));
                            console.log(`[FCM] removido token inválido do DB (${code})`);
                        } else {
                            console.warn(`[FCM] falha: ${code || 'desconhecido'}`);
                        }
                    }
                });
            } catch (err) {
                console.error('[FCM] erro no sendEachForMulticast:', err.message);
            }
        }
    }

    if (firebaseReady && fcmRegistered > 0) {
        console.log(`[HOOK] FCM: ${fcmDelivered} enviados, ${fcmFailed} falharam (DB tem ${fcmRegistered})`);
    } else if (!firebaseReady) {
        console.log('[HOOK] FCM: pulado (firebase não inicializado)');
    } else {
        console.log('[HOOK] FCM: 0 usuários com token registrado');
    }
    console.log('[HOOK] ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    res.json({
        ok: true,
        sse: { delivered: sseDelivered, connected: clients.size },
        fcm: { delivered: fcmDelivered, failed: fcmFailed, registered: fcmRegistered }
    });
});

// ---------- Relay reverso (long-poll) ----------
// Extensão VS Code mantém uma conexão aberta em GET /relay/poll.
// App envia prompt via POST /relay/prompt → servidor acorda a extensão.
// Só funciona quando o usuário habilitou relay no app (DB flag).

// Map<userId, Array<{ resolve: (text: string) => void, done: boolean }>>
const relayWaiters = new Map();
const RELAY_POLL_TIMEOUT_MS = 30_000;

function addRelayWaiter(userId, waiter) {
    let list = relayWaiters.get(userId);
    if (!list) { list = []; relayWaiters.set(userId, list); }
    list.push(waiter);
}

function removeRelayWaiter(userId, waiter) {
    const list = relayWaiters.get(userId);
    if (!list) return;
    const idx = list.indexOf(waiter);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) relayWaiters.delete(userId);
}

// GET /relay/status — retorna estado atual do relay para o usuário
app.get('/relay/status', auth.requireAuth, async (req, res) => {
    const appEnabled = await isRelayAppEnabled(req.user.id);
    const extensionConnected = (relayWaiters.get(req.user.id) || []).length > 0;
    res.json({ ok: true, app_enabled: appEnabled, extension_connected: extensionConnected });
});

// POST /relay/toggle — app habilita/desabilita relay no lado app
app.post('/relay/toggle', auth.requireAuth, async (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') {
        return res.status(400).json({ error: 'enabled deve ser boolean' });
    }
    await setRelayApp(req.user.id, enabled);
    console.log(`[RELAY] app relay ${enabled ? 'ON' : 'OFF'} para ${req.user.email}`);
    const extensionConnected = (relayWaiters.get(req.user.id) || []).length > 0;
    res.json({ ok: true, app_enabled: enabled, extension_connected: extensionConnected });
});

// GET /relay/poll — extensão VS Code mantém esta conexão aberta (long-poll)
// Quando um prompt chega via /relay/prompt, a resposta é enviada aqui.
// Timeout de 30s: extensão recebe 204 e poll imediatamente de novo.
// Query opcional `?label=<workspace-host>` identifica a janela; o app pode
// selecionar pra qual enviar via /relay/clients + targetLabel em /relay/prompt.
app.get('/relay/poll', auth.requireAuth, (req, res) => {
    res.setTimeout(0); // desabilita timeout do express pra long-poll

    const rawLabel = typeof req.query.label === 'string' ? req.query.label.trim() : '';
    const label = (rawLabel || 'default').slice(0, 200);

    let done = false;

    const waiter = {
        label,
        resolve: (text) => {
            if (done) return;
            done = true;
            removeRelayWaiter(req.user.id, waiter);
            clearTimeout(timer);
            try { res.json({ type: 'prompt', text }); } catch { /* client gone */ }
        }
    };

    const timer = setTimeout(() => {
        if (done) return;
        done = true;
        removeRelayWaiter(req.user.id, waiter);
        try { res.status(204).end(); } catch { /* client gone */ }
    }, RELAY_POLL_TIMEOUT_MS);

    req.on('close', () => {
        if (done) return;
        done = true;
        removeRelayWaiter(req.user.id, waiter);
        clearTimeout(timer);
    });

    addRelayWaiter(req.user.id, waiter);
});

// GET /relay/clients — lista janelas conectadas (label + count)
app.get('/relay/clients', auth.requireAuth, (req, res) => {
    const list = relayWaiters.get(req.user.id) || [];
    const counts = new Map();
    for (const w of list) counts.set(w.label, (counts.get(w.label) || 0) + 1);
    const clients = [];
    for (const [label, count] of counts) clients.push({ label, count });
    res.json({ ok: true, clients });
});

// POST /relay/prompt — app envia prompt → servidor acorda a extensão.
// Aceita { text, targetLabel? }. Sem targetLabel: broadcast (legado).
// Com targetLabel: só waiters com label correspondente; 503 se nenhum bater.
app.post('/relay/prompt', auth.requireAuth, async (req, res) => {
    const { text, targetLabel } = req.body || {};
    if (!text || typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'text obrigatório' });
    }
    if (!(await isRelayAppEnabled(req.user.id))) {
        return res.status(403).json({ error: 'relay não habilitado no app' });
    }
    const waiters = relayWaiters.get(req.user.id) || [];
    if (waiters.length === 0) {
        return res.status(503).json({ error: 'extensão não conectada', notReady: true });
    }
    let recipients = waiters;
    if (typeof targetLabel === 'string' && targetLabel) {
        recipients = waiters.filter(w => w.label === targetLabel);
        if (recipients.length === 0) {
            return res.status(503).json({
                error: `nenhuma extensão conectada com label "${targetLabel}"`,
                notReady: true
            });
        }
    }
    const snapshot = [...recipients];
    for (const w of snapshot) w.resolve(text.trim());
    console.log(`[RELAY] prompt entregue para ${snapshot.length} waiter(s) (${req.user.email})${targetLabel ? ` [label=${targetLabel}]` : ''}`);
    res.json({ ok: true, delivered: snapshot.length, targetLabel: targetLabel || null });
});

// ---------- Health ----------

app.get('/health', async (req, res) => {
    let totalDevices = 0;
    try { totalDevices = await countDevicesWithFcm(); }
    catch (err) { console.warn('[HEALTH] countDevicesWithFcm falhou:', err.message); }
    res.json({
        ok: true,
        sseClients: clients.size,
        fcmRegistered: totalDevices,
        pendingDecisions: pendingDecisions.size,
        firebaseReady,
        uptime: process.uptime()
    });
});

// ---------- Webapp estático ----------

app.use(express.static(FRONT_DIR, { extensions: ['html'] }));

// ---------- Start ----------

app.listen(PORT, () => {
    console.log(`Claude Notifier server :${PORT}`);
    console.log(`  POST /auth/register | /auth/login | /auth/refresh | /auth/logout`);
    console.log(`  POST /auth/update-fcm-token | /auth/hook-token`);
    console.log(`  POST /claude-stopped | /claude-pretool   (per-user hook_token)`);
    console.log(`  POST /decide                     (Bearer JWT, app responde permissão)`);
    console.log(`  GET  /events                     (SSE, Bearer JWT ou ?access_token=)`);
    console.log(`  GET  /                           (front: ${FRONT_DIR})`);
    if (PROD) console.log('[ENV] production');
});
