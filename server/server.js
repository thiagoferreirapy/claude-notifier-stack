// Claude Notifier — servidor (Fase 2: FCM + auth + SQLite)
//
// Endpoints:
//   POST /auth/register                    ← cria usuário
//   POST /auth/login                       ← retorna JWT
//   POST /auth/update-fcm-token            ← (Bearer JWT) sincroniza FCM token do device
//   POST /claude-stopped?token=HOOK_TOKEN  ← chamado pelo hook do Claude Code
//   GET  /events?token=APP_TOKEN           ← SSE pro debug no browser
//   GET  /health                           ← debug
//   GET  /config.js                        ← injeta APP_TOKEN no front
//   GET  /*                                ← serve estático de ../front
//
// Fluxo do push: app loga (JWT) → manda fcm_token via /auth/update-fcm-token →
// servidor compara com o do banco e atualiza se mudou. /claude-stopped lê todos
// os fcm_tokens do banco e dispara via FCM.

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const admin = require('firebase-admin');

const { listFcmTokens, removeBadFcmToken, updateUserFcm } = require('./db');
const auth = require('./auth');

const PORT = process.env.PORT || 3000;
const HOOK_TOKEN = process.env.HOOK_TOKEN || 'troca-este-do-hook';
const APP_TOKEN = process.env.APP_TOKEN || 'troca-este-do-app';
const FRONT_DIR = path.resolve(__dirname, '..', 'front');

// PreToolUse: segura a resposta HTTP do hook até o app decidir.
// Map<id, { res, timer, toolName, toolInput, cwd, receivedAt }>
const pendingDecisions = new Map();
const DECISION_TIMEOUT_MS = 10_000;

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
app.use(express.json({ limit: '1mb' }));

// Debug: dumpa toda requisição que chega (path, headers relevantes, body resumido)
app.use((req, res, next) => {
    const ts = new Date().toISOString();
    const ct = req.headers['content-type'] || '-';
    let bodyInfo = '';
    if (req.method === 'POST' && req.body && typeof req.body === 'object') {
        const keys = Object.keys(req.body);
        const eventName = req.body.hook_event_name || req.body.type || '(sem hook_event_name)';
        bodyInfo = ` event=${eventName} keys=[${keys.join(',')}]`;
    }
    console.log(`[REQ] ${ts} ${req.method} ${req.url} ct=${ct}${bodyInfo}`);
    next();
});

// SSE clients (browser/debug)
const clients = new Set();

// ---------- Middleware: token simples (hook + SSE legacy) ----------

function requireToken(expected, label) {
    return (req, res, next) => {
        if (!expected || expected.startsWith('troca-este')) {
            console.warn(`[WARN] ${label} usando token padrão. Defina via env var.`);
        }
        const provided = req.query.token || req.headers['x-auth-token'];
        if (provided !== expected) {
            return res.status(401).json({ error: 'unauthorized' });
        }
        next();
    };
}

// ---------- Auth: register / login ----------

app.post('/auth/register', async (req, res) => {
    try {
        const result = await auth.register(req.body || {});
        if (result.error) return res.status(400).json(result);
        console.log(`[AUTH] cadastro: ${(req.body && req.body.email) || '(sem email)'} → user ${result.userId}`);
        res.json(result);
    } catch (err) {
        console.error('[AUTH] erro no register:', err);
        res.status(500).json({ error: 'erro interno' });
    }
});

app.post('/auth/login', async (req, res) => {
    try {
        const result = await auth.login(req.body || {});
        if (result.error) return res.status(401).json(result);
        console.log(`[AUTH] login OK: ${result.user.email} (id ${result.user.id})`);
        res.json(result);
    } catch (err) {
        console.error('[AUTH] erro no login:', err);
        res.status(500).json({ error: 'erro interno' });
    }
});

// ---------- Atualização de FCM token (autenticado) ----------

app.post('/auth/update-fcm-token', auth.requireAuth, (req, res) => {
    const { token, platform } = req.body || {};
    if (!token || typeof token !== 'string') {
        return res.status(400).json({ error: 'token ausente ou inválido' });
    }
    const current = req.user.fcm_token;
    const changed = current !== token;
    if (changed) {
        updateUserFcm(req.user.id, token, platform || null);
        console.log(`[FCM] usuario ${req.user.email}: token ${current ? 'ATUALIZADO' : 'REGISTRADO'} (${platform || '?'})`);
    } else {
        console.log(`[FCM] usuario ${req.user.email}: token igual, mantém`);
    }
    res.json({ ok: true, changed });
});

// ---------- SSE stream (browser/debug) ----------

app.get('/events', requireToken(APP_TOKEN, 'APP_TOKEN'), (req, res) => {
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

app.post('/claude-pretool', requireToken(HOOK_TOKEN, 'HOOK_TOKEN'), async (req, res) => {
    const payload = req.body || {};
    const eventName = payload.hook_event_name || 'PreToolUse';
    const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : null;
    const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : null;
    const toolPreview = toolInput
        ? (toolInput.command || toolInput.file_path || toolInput.path || toolInput.url || toolInput.pattern || '')
        : '';
    const cwd = payload.cwd || null;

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

    // FCM push
    if (firebaseReady) {
        const rows = listFcmTokens();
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
                            removeBadFcmToken(tokens[idx]);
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
            console.log(`[PRETOOL] timeout id=${id} — devolvendo "ask" (CLI assume)`);
            pendingDecisions.delete(id);
            try {
                res.json({
                    hookSpecificOutput: {
                        hookEventName: 'PreToolUse',
                        permissionDecision: 'ask',
                        permissionDecisionReason: 'App não respondeu a tempo — pergunta na CLI'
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

app.post('/decide', auth.requireAuth, (req, res) => {
    const { id, decision, reason } = req.body || {};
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

    try {
        pending.res.json(hookResponse);
        console.log(`[DECIDE] id=${id} → ${decision} (user: ${req.user.email}, tool: ${pending.toolName || '?'})`);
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

app.post('/claude-stopped', requireToken(HOOK_TOKEN, 'HOOK_TOKEN'), async (req, res) => {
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

    // FCM push (lê tokens do DB)
    let fcmDelivered = 0;
    let fcmFailed = 0;
    let fcmRegistered = 0;
    if (firebaseReady) {
        const rows = listFcmTokens();
        fcmRegistered = rows.length;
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
                            removeBadFcmToken(tokens[idx]);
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

// ---------- Health ----------

app.get('/health', (req, res) => {
    res.json({
        ok: true,
        sseClients: clients.size,
        fcmRegistered: listFcmTokens().length,
        pendingDecisions: pendingDecisions.size,
        firebaseReady,
        uptime: process.uptime()
    });
});

// ---------- Config injetada no front ----------

app.get('/config.js', (req, res) => {
    res.type('application/javascript');
    res.set('Cache-Control', 'no-store');
    res.send(`window.__CLAUDE_CONFIG__ = ${JSON.stringify({ appToken: APP_TOKEN })};`);
});

// ---------- Webapp estático ----------

app.use(express.static(FRONT_DIR, { extensions: ['html'] }));

// ---------- Start ----------

app.listen(PORT, () => {
    console.log(`Claude Notifier server :${PORT}`);
    console.log(`  POST /auth/register | /auth/login | /auth/update-fcm-token`);
    console.log(`  POST /claude-stopped?token=...   (Stop hook)`);
    console.log(`  POST /claude-pretool?token=...   (PreToolUse hook — segura conexão)`);
    console.log(`  POST /decide                     (Bearer JWT, app responde permissão)`);
    console.log(`  GET  /events?token=...           (SSE, debug browser)`);
    console.log(`  GET  /                           (front: ${FRONT_DIR})`);
});
