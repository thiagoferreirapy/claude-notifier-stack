// Claude Notifier — app
//
// Fluxo:
//   1) Boot → checa JWT salvo no Preferences. Se válido, vai pra main.
//   2) Sem JWT → tela de login (com link pra cadastro).
//   3) Login OK → guarda JWT/user → tela main → registra push (nativo) ou SSE (browser).
//   4) Nativo: pega FCM token e POSTa em /auth/update-fcm-token. Server compara com o
//      armazenado no banco e atualiza só se mudou (a cada login).
//
// Storage: @capacitor/preferences (nativo) ou localStorage (web fallback).

const $ = (id) => document.getElementById(id);

const Capacitor = window.Capacitor || {};
const Plugins = Capacitor.Plugins || {};
const PushNotifications = Plugins.PushNotifications;
const LocalNotifications = Plugins.LocalNotifications;
const Preferences = Plugins.Preferences;

const isNative =
    typeof Capacitor.isNativePlatform === 'function' ? Capacitor.isNativePlatform() : false;
const platform =
    typeof Capacitor.getPlatform === 'function' ? Capacitor.getPlatform() : 'web';

const config = window.__CLAUDE_CONFIG__ || {};
const SERVER_URL = window.location.origin;
const APP_TOKEN = config.appToken;

const TOKEN_KEY = 'auth_jwt';
const USER_KEY = 'auth_user';

let eventSource = null;
let pushListenersRegistered = false;

// ---------- Storage ----------

async function getPref(key) {
    if (Preferences) {
        const { value } = await Preferences.get({ key });
        return value;
    }
    return localStorage.getItem(key);
}
async function setPref(key, value) {
    if (Preferences) await Preferences.set({ key, value });
    else localStorage.setItem(key, value);
}
async function removePref(key) {
    if (Preferences) await Preferences.remove({ key });
    else localStorage.removeItem(key);
}

// ---------- Helpers ----------

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function showScreen(name) {
    document.querySelectorAll('.screen').forEach((s) => (s.hidden = true));
    const target = $('screen' + name);
    if (target) target.hidden = false;
}

function showError(elId, msg) {
    const el = $(elId);
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
}

function clearError(elId) {
    const el = $(elId);
    if (el) el.hidden = true;
}

async function api(path, { method = 'GET', body, jwt } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (jwt) headers['Authorization'] = `Bearer ${jwt}`;
    const res = await fetch(`${SERVER_URL}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined
    });
    let data;
    try { data = await res.json(); } catch { data = {}; }
    return { ok: res.ok, status: res.status, data };
}

// ---------- UI: status / eventos ----------

function setStatus(state, text) {
    const dot = $('statusDot');
    if (!dot) return;
    dot.className = 'dot' + (state ? ' ' + state : '');
    $('statusText').textContent = text;
}

function logEvent(event) {
    const list = $('eventList');
    const empty = list.querySelector('.empty');
    if (empty) empty.remove();

    const isWaiting = event.type === 'claude-waiting';
    const isPermission = event.type === 'claude-permission-request' || event.type === 'claude-asking';

    const li = document.createElement('li');
    li.className = 'event'
        + (isWaiting ? ' event-waiting' : '')
        + (isPermission ? ' event-permission' : '');

    const time = new Date().toLocaleTimeString('pt-BR', {
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    const cwd = event.cwd ? event.cwd.split(/[\\/]/).pop() : '—';

    if (isPermission) {
        const toolName = event.toolName || '?';
        const toolPreview = event.toolPreview || '';
        const decisionId = event.id || null;
        const canDecide = !!decisionId; // só PreToolUse (claude-asking) tem id; legacy claude-permission-request não
        li.innerHTML = `
            <div class="event-head">
                <time>${time}</time>
                <span class="path">${escapeHtml(cwd)}</span>
                <span class="reason">permissão</span>
            </div>
            <div class="event-preview"><strong>${escapeHtml(toolName)}</strong>${toolPreview ? ': ' + escapeHtml(toolPreview) : ''}</div>
            <div class="permission-actions">
                <button type="button" class="perm-btn perm-yes" data-action="approve"${canDecide ? '' : ' disabled'}>Yes</button>
                <button type="button" class="perm-btn perm-no" data-action="deny"${canDecide ? '' : ' disabled'}>No</button>
            </div>
            <div class="permission-status" hidden></div>
        `;
        const statusEl = li.querySelector('.permission-status');
        li.querySelectorAll('.perm-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const action = btn.getAttribute('data-action');
                if (!decisionId) return;
                li.querySelectorAll('.perm-btn').forEach(b => b.disabled = true);
                btn.classList.add('perm-btn-selected');
                statusEl.hidden = false;
                statusEl.textContent = 'Enviando…';
                try {
                    const jwt = await getPref(TOKEN_KEY);
                    const decision = action === 'deny' ? 'deny' : 'approve';
                    const { ok, data } = await api('/decide', {
                        method: 'POST',
                        jwt,
                        body: { id: decisionId, decision }
                    });
                    if (!ok || !data.ok) {
                        statusEl.textContent = `Falha: ${data.error || 'erro'}`;
                        li.querySelectorAll('.perm-btn').forEach(b => b.disabled = false);
                        btn.classList.remove('perm-btn-selected');
                        return;
                    }
                    statusEl.textContent = decision === 'approve' ? 'Aprovado ✓' : 'Negado ✗';
                } catch (err) {
                    console.error('[DECIDE] erro:', err);
                    statusEl.textContent = 'Falha de rede';
                    li.querySelectorAll('.perm-btn').forEach(b => b.disabled = false);
                    btn.classList.remove('perm-btn-selected');
                }
            });
        });
    } else {
        // Stop: corpo expansível com last_assistant_message
        // Notification: só mostra a `message` (tipicamente curta, ex: "Claude needs permission to use Bash")
        const fullText = isWaiting ? (event.message || '') : (event.lastMessage || '');
        const text = fullText.trim();
        const firstLine = text.split('\n')[0];
        const preview = firstLine.length > 90 ? firstLine.slice(0, 89) + '…' : firstLine;
        const hasBody = !isWaiting && !!text;
        const reasonLabel = isWaiting ? '⚠️ atenção' : (event.reason || '');

        li.innerHTML = `
            <div class="event-head">
                <time>${time}</time>
                <span class="path">${escapeHtml(cwd)}</span>
                <span class="reason">${escapeHtml(reasonLabel)}</span>
                ${hasBody ? '<button class="expand-btn" type="button" aria-expanded="false" aria-label="Expandir">▾</button>' : ''}
            </div>
            ${preview ? `<div class="event-preview">${escapeHtml(preview)}</div>` : ''}
            ${hasBody ? `<pre class="event-body" hidden>${escapeHtml(text)}</pre>` : ''}
        `;

        if (hasBody) {
            const btn = li.querySelector('.expand-btn');
            const body = li.querySelector('.event-body');
            btn.addEventListener('click', () => {
                const expanded = btn.getAttribute('aria-expanded') === 'true';
                btn.setAttribute('aria-expanded', String(!expanded));
                btn.textContent = expanded ? '▾' : '▴';
                body.hidden = expanded;
            });
        }
    }

    list.prepend(li);
    while (list.children.length > 20) list.removeChild(list.lastChild);
    $('lastEvent').textContent = `Último evento às ${time}`;
}

// ---------- Auth ----------

async function doLogin() {
    clearError('loginError');
    const email = $('loginEmail').value.trim();
    const senha = $('loginSenha').value;
    if (!email || !senha) {
        showError('loginError', 'preencha email e senha');
        return;
    }
    $('loginBtn').disabled = true;
    try {
        const { ok, data } = await api('/auth/login', {
            method: 'POST',
            body: { email, senha }
        });
        if (!ok || !data.ok) {
            showError('loginError', data.error || 'erro ao logar');
            return;
        }
        await setPref(TOKEN_KEY, data.token);
        await setPref(USER_KEY, JSON.stringify(data.user));
        $('loginSenha').value = '';
        await onLoggedIn(data.user);
    } catch (err) {
        console.error(err);
        showError('loginError', 'falha de rede');
    } finally {
        $('loginBtn').disabled = false;
    }
}

async function doRegister() {
    clearError('registerError');
    const body = {
        nome: $('regNome').value.trim(),
        sobrenome: $('regSobrenome').value.trim(),
        email: $('regEmail').value.trim(),
        senha: $('regSenha').value,
        confirmarSenha: $('regConfirmar').value
    };
    $('registerBtn').disabled = true;
    try {
        const { ok, data } = await api('/auth/register', { method: 'POST', body });
        if (!ok || !data.ok) {
            showError('registerError', data.error || 'erro no cadastro');
            return;
        }
        // Auto-login após registrar
        const login = await api('/auth/login', {
            method: 'POST',
            body: { email: body.email, senha: body.senha }
        });
        if (!login.ok || !login.data.ok) {
            // Se por algum motivo o auto-login falhar, manda pra tela de login
            showScreen('Login');
            return;
        }
        await setPref(TOKEN_KEY, login.data.token);
        await setPref(USER_KEY, JSON.stringify(login.data.user));
        await onLoggedIn(login.data.user);
    } catch (err) {
        console.error(err);
        showError('registerError', 'falha de rede');
    } finally {
        $('registerBtn').disabled = false;
    }
}

async function doLogout() {
    if (eventSource) {
        eventSource.close();
        eventSource = null;
    }
    await removePref(TOKEN_KEY);
    await removePref(USER_KEY);
    setStatus('', 'Desconectado');
    showScreen('Login');
}

async function onLoggedIn(user) {
    $('userName').textContent = `${user.nome} ${user.sobrenome}`;
    $('userEmail').textContent = user.email;
    showScreen('Main');

    if (isNative) {
        await registerForPush();
    } else {
        await ensureBrowserNotificationPermission();
        connectSSE();
    }
}

// ---------- Push (nativo) ----------

async function registerForPush() {
    if (!PushNotifications) {
        setStatus('error', 'Plugin PushNotifications ausente');
        return;
    }

    let perm = await PushNotifications.checkPermissions();
    if (perm.receive !== 'granted') {
        perm = await PushNotifications.requestPermissions();
    }
    if (perm.receive !== 'granted') {
        setStatus('error', 'Sem permissão de push');
        return;
    }

    // Local notifications: usadas pra exibir manualmente quando o push chega em foreground
    // (Android suprime auto-display de FCM com app aberto). No Android, compartilha a
    // mesma POST_NOTIFICATIONS já concedida pro push, então só checa.
    if (LocalNotifications) {
        try {
            const localPerm = await LocalNotifications.checkPermissions();
            if (localPerm.display !== 'granted') {
                await LocalNotifications.requestPermissions();
            }
            await LocalNotifications.registerActionTypes({
                types: [{
                    id: 'PERMISSION_REQUEST',
                    actions: [
                        { id: 'yes', title: 'Yes' },
                        { id: 'yes_all', title: 'Yes, allow for all projects' },
                        { id: 'no', title: 'No', destructive: true }
                    ]
                }]
            });
            LocalNotifications.addListener('localNotificationActionPerformed', (event) => {
                console.log('[LOCAL] action:', event.actionId, 'extra:', event.notification?.extra);
            });
        } catch (err) {
            console.warn('[LOCAL] falha ao verificar permissão:', err);
        }
    }

    setStatus('connecting', 'Registrando no FCM…');

    if (!pushListenersRegistered) {
        pushListenersRegistered = true;

        PushNotifications.addListener('registration', async (token) => {
            console.log('[FCM] token (truncado):', token.value.slice(0, 24) + '…');
            try {
                const currentJwt = await getPref(TOKEN_KEY);
                const { ok, data } = await api('/auth/update-fcm-token', {
                    method: 'POST',
                    jwt: currentJwt,
                    body: { token: token.value, platform }
                });
                if (!ok || !data.ok) {
                    setStatus('error', `Falha no registro: ${data.error || 'erro'}`);
                    return;
                }
                setStatus('on', data.changed ? 'Push pronto (token atualizado)' : 'Push pronto');
            } catch (err) {
                console.error('[FCM] erro:', err);
                setStatus('error', 'Falha ao falar com servidor');
            }
        });

        PushNotifications.addListener('registrationError', (err) => {
            console.error('[FCM] registrationError:', err);
            setStatus('error', 'Erro no FCM');
        });

        PushNotifications.addListener('pushNotificationReceived', async (notification) => {
            console.log('[PUSH] foreground:', notification);
            const data = notification.data || {};
            logEvent(eventFromPushData(data));

            // App em foreground: Android não exibe automaticamente o push do FCM.
            // Disparamos uma local notification espelhando o título/body pra aparecer na bandeja.
            if (LocalNotifications) {
                try {
                    const isPermission = data.type === 'claude-permission-request';
                    await LocalNotifications.schedule({
                        notifications: [{
                            id: Math.floor(Math.random() * 2_000_000_000),
                            title: notification.title || '🤖 Claude',
                            body: notification.body || '',
                            schedule: { at: new Date(Date.now() + 50) },
                            extra: data,
                            ...(isPermission ? { actionTypeId: 'PERMISSION_REQUEST' } : {})
                        }]
                    });
                } catch (err) {
                    console.error('[LOCAL] erro ao schedulizar:', err);
                }
            }
        });

        PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
            console.log('[PUSH] tap:', action);
            const data = action.notification?.data || {};
            logEvent(eventFromPushData(data));
        });
    }

    await PushNotifications.register();
}

// ---------- SSE (browser/debug) ----------

async function ensureBrowserNotificationPermission() {
    if (!('Notification' in window)) return false;
    if (Notification.permission === 'granted') return true;
    if (Notification.permission === 'denied') return false;
    const result = await Notification.requestPermission();
    return result === 'granted';
}

// Reconstrói um event a partir do payload `data` do FCM (todos os campos vêm como string).
function eventFromPushData(data) {
    if (data.type === 'claude-waiting') {
        return {
            type: 'claude-waiting',
            cwd: data.cwd || null,
            message: data.message || ''
        };
    }
    if (data.type === 'claude-permission-request' || data.type === 'claude-asking') {
        return {
            type: data.type,
            id: data.id || null,
            cwd: data.cwd || null,
            toolName: data.toolName || '',
            toolPreview: data.toolPreview || '',
            message: data.toolName ? `${data.toolName}: ${data.toolPreview || ''}` : 'Permissão solicitada'
        };
    }
    return {
        type: 'claude-stopped',
        cwd: data.cwd || null,
        reason: data.reason || 'end_turn',
        lastMessage: data.lastMessage || ''
    };
}

function showBrowserNotification(event) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const cwd = event.cwd ? event.cwd.split(/[\\/]/).pop() : null;
    const isWaiting = event.type === 'claude-waiting';
    const isPermission = event.type === 'claude-permission-request' || event.type === 'claude-asking';
    let title;
    let body;
    if (isPermission) {
        title = cwd ? `🔒 Claude pede permissão — ${cwd}` : '🔒 Claude pede permissão';
        body = event.toolName
            ? `${event.toolName}: ${event.toolPreview || ''}`
            : 'Aguardando autorização';
    } else if (isWaiting) {
        title = cwd ? `🔔 Claude — ${cwd}` : '🔔 Claude precisa da sua atenção';
        body = event.message || 'Aguardando entrada';
    } else {
        title = cwd ? `🤖 Claude — ${cwd}` : '🤖 Claude terminou';
        body = (event.lastMessage || '').trim().split('\n')[0] || `Resposta concluída • ${event.reason}`;
    }
    new Notification(title, { body });
}

function connectSSE() {
    if (!APP_TOKEN) {
        setStatus('error', 'Sem token (verifique /config.js)');
        return;
    }
    setStatus('connecting', 'Conectando…');
    const eventsUrl = `${SERVER_URL}/events?token=${encodeURIComponent(APP_TOKEN)}`;
    if (eventSource) eventSource.close();
    eventSource = new EventSource(eventsUrl);

    eventSource.onopen = () => setStatus('on', 'Conectado (SSE)');
    eventSource.onmessage = (msg) => {
        try {
            const event = JSON.parse(msg.data);
            if (event.type === 'claude-stopped' || event.type === 'claude-waiting'
                || event.type === 'claude-permission-request' || event.type === 'claude-asking') {
                showBrowserNotification(event);
                logEvent(event);
            }
        } catch (e) {
            console.error('Evento inválido:', e, msg.data);
        }
    };
    eventSource.onerror = () => setStatus('error', 'Reconectando…');
}

// ---------- Bind UI ----------

function bindUI() {
    $('loginBtn').addEventListener('click', doLogin);
    $('registerBtn').addEventListener('click', doRegister);
    $('logoutBtn').addEventListener('click', doLogout);
    $('goToRegister').addEventListener('click', (e) => {
        e.preventDefault();
        clearError('registerError');
        showScreen('Register');
    });
    $('goToLogin').addEventListener('click', (e) => {
        e.preventDefault();
        clearError('loginError');
        showScreen('Login');
    });

    // Enter pra submeter
    ['loginEmail', 'loginSenha'].forEach((id) => {
        $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
    });
    ['regNome', 'regSobrenome', 'regEmail', 'regSenha', 'regConfirmar'].forEach((id) => {
        $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') doRegister(); });
    });
}

// ---------- Init ----------

(async function init() {
    bindUI();
    console.log('Claude Notifier app pronto.', { platform, isNative, hasToken: !!APP_TOKEN });

    const jwt = await getPref(TOKEN_KEY);
    const userJson = await getPref(USER_KEY);

    if (jwt && userJson) {
        try {
            const user = JSON.parse(userJson);
            await onLoggedIn(user);
            return;
        } catch {
            // Se o cache tá corrompido, cai pra login
        }
    }
    showScreen('Login');
})();
