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
const ClaudeNotification = Plugins.ClaudeNotification;
const Preferences = Plugins.Preferences;

const isNative =
    typeof Capacitor.isNativePlatform === 'function' ? Capacitor.isNativePlatform() : false;
const platform =
    typeof Capacitor.getPlatform === 'function' ? Capacitor.getPlatform() : 'web';

const SERVER_URL = window.location.origin;

const TOKEN_KEY = 'auth_jwt';
const REFRESH_KEY = 'auth_refresh';
const USER_KEY = 'auth_user';
const SERVER_URL_KEY = 'server_url';
const THEME_KEY = 'app_theme';

let eventSource = null;
let pushListenersRegistered = false;
let nativeActionListenerRegistered = false;
const processedActionKeys = new Set();
const PROCESSED_KEYS_MAX = 100;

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

function showSuccess(elId, msg) {
    const el = $(elId);
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
}

function clearSuccess(elId) {
    const el = $(elId);
    if (el) el.hidden = true;
}

// ---------- Modal ----------

function showConfirmModal({ title, body, confirmLabel = 'Confirmar', onConfirm }) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
        <div class="modal-card">
            <p class="modal-title">${escapeHtml(title)}</p>
            <p class="modal-body">${body}</p>
            <div class="modal-actions">
                <button class="primary modal-confirm">${escapeHtml(confirmLabel)}</button>
                <button class="ghost modal-cancel">Cancelar</button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector('.modal-confirm').addEventListener('click', () => { close(); onConfirm(); });
    overlay.querySelector('.modal-cancel').addEventListener('click', close);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
}

// ---------- Theme ----------

async function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const btn = $('themeToggleBtn');
    if (btn) btn.textContent = theme === 'light' ? 'Claro' : 'Escuro';
    await setPref(THEME_KEY, theme);
}

async function loadTheme() {
    const saved = await getPref(THEME_KEY);
    await applyTheme(saved === 'light' ? 'light' : 'dark');
}

async function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'dark';
    await applyTheme(current === 'dark' ? 'light' : 'dark');
}

// ---------- Config screen ----------

async function loadAllowedTools() {
    const list = $('allowedToolsList');
    if (!list) return;
    try {
        const { ok, data } = await api('/auth/allowed-tools');
        if (!ok || !data.ok || !data.tools.length) {
            list.innerHTML = '<li class="empty">Nenhuma tool liberada ainda</li>';
            return;
        }
        list.innerHTML = '';
        for (const tool of data.tools) {
            const li = document.createElement('li');
            li.className = 'allowed-tool-item';
            li.innerHTML = `<span>${escapeHtml(tool)}</span><button class="ghost">Remover</button>`;
            li.querySelector('button').addEventListener('click', async () => {
                const { ok } = await api(`/auth/allowed-tools/${encodeURIComponent(tool)}`, { method: 'DELETE' });
                if (ok) loadAllowedTools();
            });
            list.appendChild(li);
        }
    } catch { /* offline ok */ }
}

async function openConfig() {
    const userJson = await getPref(USER_KEY);
    if (userJson) {
        try {
            const user = JSON.parse(userJson);
            const nomeEl = $('cfgNome');
            const sobrenomeEl = $('cfgSobrenome');
            if (nomeEl) nomeEl.value = user.nome || '';
            if (sobrenomeEl) sobrenomeEl.value = user.sobrenome || '';
        } catch { /* ignore */ }
    }
    ['cfgSenhaAtual', 'cfgNovaSenha', 'cfgConfirmarSenha'].forEach((id) => {
        const el = $(id);
        if (el) el.value = '';
    });
    ['profileError', 'profileSuccess', 'senhaError', 'senhaSuccess'].forEach(clearError);
    ['profileError', 'profileSuccess', 'senhaError', 'senhaSuccess'].forEach(clearSuccess);
    loadAllowedTools();
    showScreen('Config');
}

async function doSaveProfile() {
    clearError('profileError');
    clearSuccess('profileSuccess');
    const nome = $('cfgNome').value.trim();
    const sobrenome = $('cfgSobrenome').value.trim();
    if (!nome) { showError('profileError', 'nome obrigatório'); return; }
    $('saveProfileBtn').disabled = true;
    try {
        const { ok, data } = await api('/auth/profile', {
            method: 'PUT',
            body: { nome, sobrenome }
        });
        if (!ok || !data.ok) { showError('profileError', data.error || 'erro ao salvar'); return; }
        const stored = await getPref(USER_KEY);
        if (stored) {
            try {
                const user = { ...JSON.parse(stored), nome: data.user.nome, sobrenome: data.user.sobrenome };
                await setPref(USER_KEY, JSON.stringify(user));
                $('userName').textContent = `${user.nome} ${user.sobrenome}`;
            } catch { /* ignore */ }
        }
        showSuccess('profileSuccess', 'Perfil salvo!');
    } catch (err) {
        showError('profileError', 'falha de rede');
    } finally {
        $('saveProfileBtn').disabled = false;
    }
}

async function doChangePassword() {
    clearError('senhaError');
    clearSuccess('senhaSuccess');
    const senha_atual = $('cfgSenhaAtual').value;
    const nova_senha = $('cfgNovaSenha').value;
    const confirmarSenha = $('cfgConfirmarSenha').value;
    if (!senha_atual || !nova_senha || !confirmarSenha) {
        showError('senhaError', 'preencha todos os campos de senha');
        return;
    }
    if (nova_senha !== confirmarSenha) {
        showError('senhaError', 'senhas não conferem');
        return;
    }
    $('saveSenhaBtn').disabled = true;
    try {
        const { ok, data } = await api('/auth/profile', {
            method: 'PUT',
            body: { senha_atual, nova_senha, confirmarSenha }
        });
        if (!ok || !data.ok) { showError('senhaError', data.error || 'erro ao alterar'); return; }
        // Server issued new tokens after invalidating other sessions
        if (data.token) await setPref(TOKEN_KEY, data.token);
        if (data.refreshToken) await setPref(REFRESH_KEY, data.refreshToken);
        ['cfgSenhaAtual', 'cfgNovaSenha', 'cfgConfirmarSenha'].forEach((id) => {
            const el = $(id);
            if (el) el.value = '';
        });
        showSuccess('senhaSuccess', 'Senha alterada! Outras sessões foram encerradas.');
    } catch (err) {
        showError('senhaError', 'falha de rede');
    } finally {
        $('saveSenhaBtn').disabled = false;
    }
}

async function rawFetch(path, { method = 'GET', body, jwt } = {}) {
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

let refreshInFlight = null;

async function tryRefreshJwt() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
        const refreshToken = await getPref(REFRESH_KEY);
        if (!refreshToken) return null;
        const r = await rawFetch('/auth/refresh', {
            method: 'POST',
            body: { refreshToken }
        });
        if (!r.ok || !r.data?.ok) {
            console.warn('[AUTH] refresh falhou:', r.data?.error || r.status);
            return null;
        }
        await setPref(TOKEN_KEY, r.data.token);
        await setPref(REFRESH_KEY, r.data.refreshToken);
        return r.data.token;
    })().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
}

async function api(path, opts = {}) {
    let jwt = opts.jwt;
    if (jwt === undefined && opts.auth !== false) {
        jwt = await getPref(TOKEN_KEY);
    }
    let r = await rawFetch(path, { ...opts, jwt });
    if (r.status === 401 && jwt && opts.auth !== false && !opts.__retry) {
        const newJwt = await tryRefreshJwt();
        if (newJwt) {
            r = await rawFetch(path, { ...opts, jwt: newJwt, __retry: true });
        } else {
            // refresh falhou: força logout sem chamar servidor
            await removePref(TOKEN_KEY);
            await removePref(REFRESH_KEY);
            await removePref(USER_KEY);
            if (typeof showScreen === 'function') showScreen('Login');
        }
    }
    return r;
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
    if (isPermission && event.id) {
        li.dataset.decisionId = event.id;
    }

    const time = new Date().toLocaleTimeString('pt-BR', {
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    const cwd = event.cwd ? event.cwd.split(/[\\/]/).pop() : '—';

    if (isPermission) {
        const toolName = event.toolName || '?';
        const toolPreview = event.toolPreview || '';
        const decisionId = event.id || null;
        const canDecide = !!decisionId;

        // Calcula tempo restante sincronizado com o timeout do servidor (10s)
        const SERVER_TIMEOUT_MS = 10000;
        const elapsedMs = event.receivedAt
            ? Math.max(0, Date.now() - new Date(event.receivedAt).getTime())
            : 0;
        const remainingMs = Math.max(1000, SERVER_TIMEOUT_MS - elapsedMs);
        let secondsLeft = Math.ceil(remainingMs / 1000);

        li.innerHTML = `
            <div class="event-head">
                <time>${time}</time>
                <span class="path">${escapeHtml(cwd)}</span>
                <span class="reason">permissão</span>
                ${canDecide ? `<span class="perm-countdown">${secondsLeft}s</span>` : ''}
            </div>
            <div class="event-preview"><strong>${escapeHtml(toolName)}</strong>${toolPreview ? ': ' + escapeHtml(toolPreview) : ''}</div>
            <div class="permission-actions">
                <button type="button" class="perm-btn perm-yes" data-action="approve"${canDecide ? '' : ' disabled'}>Yes</button>
                <button type="button" class="perm-btn perm-no" data-action="deny"${canDecide ? '' : ' disabled'}>No</button>
                ${canDecide ? `<button type="button" class="perm-btn perm-always" data-action="always">Aprovar sempre</button>` : ''}
            </div>
            <div class="permission-status" hidden></div>
        `;
        const statusEl = li.querySelector('.permission-status');
        const reasonEl = li.querySelector('.reason');
        const countdownEl = li.querySelector('.perm-countdown');

        const disableAll = () => li.querySelectorAll('.perm-btn').forEach(b => b.disabled = true);
        const enableAll  = () => li.querySelectorAll('.perm-btn').forEach(b => b.disabled = false);

        let expireTimer = null;
        let countdownInterval = null;

        const clearTimers = () => {
            if (expireTimer) { clearTimeout(expireTimer); expireTimer = null; }
            if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
            if (countdownEl) countdownEl.hidden = true;
        };
        li._clearTimers = clearTimers;

        const sendDecide = async (btn, decision, allowAlways = false) => {
            disableAll();
            btn.classList.add('perm-btn-selected');
            statusEl.hidden = false;
            statusEl.textContent = 'Enviando…';
            try {
                const { ok, data } = await api('/decide', {
                    method: 'POST',
                    body: { id: decisionId, decision, ...(allowAlways ? { allowAlways: true } : {}) }
                });
                if (!ok || !data.ok) {
                    statusEl.textContent = `Falha: ${data.error || 'erro'}`;
                    enableAll();
                    btn.classList.remove('perm-btn-selected');
                    return;
                }
                clearTimers();
                if (allowAlways) statusEl.textContent = 'Sempre aprovada';
                else statusEl.textContent = decision === 'approve' ? 'Aprovado ✓' : 'Negado ✗';
            } catch (err) {
                console.error('[DECIDE] erro:', err);
                statusEl.textContent = 'Falha de rede';
                enableAll();
                btn.classList.remove('perm-btn-selected');
            }
        };

        if (canDecide) {
            countdownInterval = setInterval(() => {
                secondsLeft--;
                if (countdownEl) {
                    countdownEl.textContent = `${secondsLeft}s`;
                    if (secondsLeft <= 3)       countdownEl.className = 'perm-countdown critical';
                    else if (secondsLeft <= 5)  countdownEl.className = 'perm-countdown urgent';
                }
                if (secondsLeft <= 0) { clearInterval(countdownInterval); countdownInterval = null; }
            }, 1000);

            expireTimer = setTimeout(() => {
                clearTimers();
                disableAll();
                li.classList.add('event-permission-expired');
                if (reasonEl) reasonEl.textContent = 'expirou';
                statusEl.hidden = false;
                statusEl.textContent = 'Tempo esgotado';
            }, remainingMs);
        }

        li.querySelectorAll('.perm-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const action = btn.getAttribute('data-action');
                if (!decisionId) return;

                if (action === 'always') {
                    showConfirmModal({
                        title: 'Aprovar sempre?',
                        body: `<strong>${escapeHtml(toolName)}</strong> será aprovada automaticamente em todas as próximas solicitações.`,
                        confirmLabel: 'Aprovar sempre',
                        onConfirm: () => sendDecide(btn, 'approve', true)
                    });
                    return;
                }

                await sendDecide(btn, action === 'deny' ? 'deny' : 'approve');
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
                ${hasBody ? '<span class="expand-icon" aria-hidden="true">▾</span>' : ''}
            </div>
            ${preview ? `<div class="event-preview">${escapeHtml(preview)}</div>` : ''}
            ${hasBody ? `<pre class="event-body" hidden>${escapeHtml(text)}</pre>` : ''}
        `;

        if (hasBody) {
            li.classList.add('event-expandable');
            li.setAttribute('role', 'button');
            li.setAttribute('aria-expanded', 'false');
            li.tabIndex = 0;
            const icon = li.querySelector('.expand-icon');
            const body = li.querySelector('.event-body');
            const toggle = () => {
                const expanded = li.getAttribute('aria-expanded') === 'true';
                li.setAttribute('aria-expanded', String(!expanded));
                li.classList.toggle('expanded', !expanded);
                if (icon) icon.textContent = expanded ? '▾' : '▴';
                body.hidden = expanded;
            };
            li.addEventListener('click', toggle);
            li.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggle();
                }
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
            body: { email, senha },
            auth: false
        });
        if (!ok || !data.ok) {
            showError('loginError', data.error || 'erro ao logar');
            return;
        }
        await setPref(TOKEN_KEY, data.token);
        if (data.refreshToken) await setPref(REFRESH_KEY, data.refreshToken);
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
        const { ok, data } = await api('/auth/register', { method: 'POST', body, auth: false });
        if (!ok || !data.ok) {
            showError('registerError', data.error || 'erro no cadastro');
            return;
        }
        // Auto-login após registrar
        const login = await api('/auth/login', {
            method: 'POST',
            body: { email: body.email, senha: body.senha },
            auth: false
        });
        if (!login.ok || !login.data.ok) {
            // Se por algum motivo o auto-login falhar, manda pra tela de login
            showScreen('Login');
            return;
        }
        await setPref(TOKEN_KEY, login.data.token);
        if (login.data.refreshToken) await setPref(REFRESH_KEY, login.data.refreshToken);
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
    // Tenta revogar o refresh no servidor (best-effort)
    try {
        const refreshToken = await getPref(REFRESH_KEY);
        if (refreshToken) {
            await api('/auth/logout', { method: 'POST', body: { refreshToken }, auth: false });
        }
    } catch { /* offline ok */ }
    await removePref(TOKEN_KEY);
    await removePref(REFRESH_KEY);
    await removePref(USER_KEY);
    setStatus('', 'Desconectado');
    showScreen('Login');
}

async function onLoggedIn(user) {
    $('userName').textContent = `${user.nome} ${user.sobrenome}`;
    $('userEmail').textContent = user.email;
    showScreen('Main');

    // Persiste server_url pra o ClaudeActionReceiver nativo conseguir fazer
    // POST /decide direto (sem abrir o app) quando o usuário toca em Yes/No
    // direto na notificação.
    await setPref(SERVER_URL_KEY, SERVER_URL);

    if (isNative) {
        await registerForPush();
        // Cold start: a ação que abriu o app pode ter chegado antes do listener registrar.
        // Espera 1s pro WebView terminar de subir e busca a ação pendente.
        setTimeout(() => { checkInitialNativeAction(); }, 1000);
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

    registerNativeActionListener();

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

        // pushNotificationReceived só dispara quando o app está em foreground.
        // O ClaudeMessagingService nativo já interceptou e desenhou a notificação;
        // aqui só registra o evento na lista da UI.
        PushNotifications.addListener('pushNotificationReceived', (notification) => {
            console.log('[PUSH] foreground:', notification);
            const data = notification.data || {};
            logEvent(eventFromPushData(data));
        });

        // Tap no corpo da notificação quando ela vem do caminho default do FCM
        // (não devia acontecer com useNativePlugin=true, mas mantemos por segurança).
        PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
            console.log('[PUSH] tap (default path):', action);
            const data = action.notification?.data || {};
            logEvent(eventFromPushData(data));
        });
    }

    await PushNotifications.register();
}

// ---------- Plugin nativo: ações de notificação ----------

function rememberActionKey(key) {
    if (!key) return false;
    if (processedActionKeys.has(key)) return false;
    processedActionKeys.add(key);
    if (processedActionKeys.size > PROCESSED_KEYS_MAX) {
        const first = processedActionKeys.values().next().value;
        processedActionKeys.delete(first);
    }
    return true;
}

function markPermissionDecidedInUI(decisionId, decision, statusText) {
    if (!decisionId) return;
    const li = document.querySelector(`li.event-permission[data-decision-id="${CSS.escape(decisionId)}"]`);
    if (!li) return;
    if (li._clearTimers) li._clearTimers();
    li.querySelectorAll('.perm-btn').forEach(b => {
        b.disabled = true;
        if (b.getAttribute('data-action') === decision) {
            b.classList.add('perm-btn-selected');
        }
    });
    const statusEl = li.querySelector('.permission-status');
    if (statusEl) {
        statusEl.hidden = false;
        statusEl.textContent = statusText;
    }
}

async function handleNativeAction(payload) {
    if (!payload || !payload.action) return;
    const key = `${payload.action}:${payload.decisionId || payload.notificationId || ''}`;
    if (!rememberActionKey(key)) {
        console.log('[NATIVE] ação duplicada, ignorada:', key);
        return;
    }
    console.log('[NATIVE] action:', payload);

    if (payload.action === 'APPROVE' || payload.action === 'DENY') {
        if (!payload.decisionId) return;
        const decision = payload.action === 'APPROVE' ? 'approve' : 'deny';
        markPermissionDecidedInUI(payload.decisionId, decision, 'Enviando…');
        try {
            const jwt = await getPref(TOKEN_KEY);
            const { ok, data } = await api('/decide', {
                method: 'POST',
                jwt,
                body: { id: payload.decisionId, decision }
            });
            if (!ok || !data.ok) {
                console.warn('[NATIVE] /decide falhou:', data.error || 'erro');
                markPermissionDecidedInUI(payload.decisionId, decision, `Falha: ${data.error || 'erro'}`);
                return;
            }
            markPermissionDecidedInUI(
                payload.decisionId,
                decision,
                decision === 'approve' ? 'Aprovado ✓' : 'Negado ✗'
            );
        } catch (err) {
            console.error('[NATIVE] /decide erro:', err);
            markPermissionDecidedInUI(payload.decisionId, decision, 'Falha de rede');
        }
    }
}

function registerNativeActionListener() {
    if (!ClaudeNotification || nativeActionListenerRegistered) return;
    nativeActionListenerRegistered = true;
    ClaudeNotification.addListener('actionPerformed', handleNativeAction);
    // Decisão tomada via botão da notificação (sem abrir o app):
    // o ClaudeActionReceiver fez o POST direto e mandou broadcast in-process.
    ClaudeNotification.addListener('decisionMade', (payload) => {
        if (!payload || !payload.decisionId || !payload.decision) return;
        const key = `BROADCAST:${payload.decision}:${payload.decisionId}`;
        if (!rememberActionKey(key)) return;
        markPermissionDecidedInUI(
            payload.decisionId,
            payload.decision,
            payload.decision === 'approve' ? 'Aprovado ✓' : 'Negado ✗'
        );
    });
}

async function checkInitialNativeAction() {
    if (!ClaudeNotification) return;
    try {
        const initial = await ClaudeNotification.getInitialAction();
        if (initial && initial.action) await handleNativeAction(initial);
    } catch (err) {
        console.warn('[NATIVE] getInitialAction falhou:', err);
    }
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
        title = cwd ? `Claude pede permissão — ${cwd}` : 'Claude pede permissão';
        body = event.toolName
            ? `${event.toolName}: ${event.toolPreview || ''}`
            : 'Aguardando autorização';
    } else if (isWaiting) {
        title = cwd ? `Claude — ${cwd}` : 'Claude precisa da sua atenção';
        body = event.message || 'Aguardando entrada';
    } else {
        title = cwd ? `Claude — ${cwd}` : 'Claude terminou';
        body = (event.lastMessage || '').trim().split('\n')[0] || `Resposta concluída • ${event.reason}`;
    }
    new Notification(title, { body });
}

async function connectSSE() {
    let jwt = await getPref(TOKEN_KEY);
    if (!jwt) {
        setStatus('error', 'Sem JWT — faça login');
        return;
    }
    setStatus('connecting', 'Conectando…');
    if (eventSource) eventSource.close();

    const url = `${SERVER_URL}/events?access_token=${encodeURIComponent(jwt)}`;
    eventSource = new EventSource(url);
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
    eventSource.onerror = async () => {
        setStatus('error', 'Reconectando…');
        // EventSource não suporta header Authorization; em 401 ele só fecha
        // sem distinção. Tentamos refresh — se conseguir, reabre com token novo.
        const newJwt = await tryRefreshJwt();
        if (newJwt) {
            // EventSource reabre sozinho; não dá pra trocar a URL — fecha e recria.
            if (eventSource) { eventSource.close(); eventSource = null; }
            setTimeout(() => connectSSE(), 500);
        }
    };
}

// ---------- Bind UI ----------

function bindUI() {
    $('loginBtn').addEventListener('click', doLogin);
    $('registerBtn').addEventListener('click', doRegister);
    $('logoutBtn').addEventListener('click', doLogout);
    $('configBtn').addEventListener('click', openConfig);
    $('configBackBtn').addEventListener('click', () => showScreen('Main'));
    $('saveProfileBtn').addEventListener('click', doSaveProfile);
    $('saveSenhaBtn').addEventListener('click', doChangePassword);
    $('themeToggleBtn').addEventListener('click', toggleTheme);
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
    ['cfgNome', 'cfgSobrenome'].forEach((id) => {
        $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') doSaveProfile(); });
    });
}

// ---------- Init ----------

(async function init() {
    await loadTheme();
    bindUI();
    console.log('Claude Notifier app pronto.', { platform, isNative });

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
