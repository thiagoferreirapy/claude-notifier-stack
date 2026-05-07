import {
    api, getPref, setPref, removePref,
    TOKEN_KEY, REFRESH_KEY, USER_KEY, SERVER_URL_KEY, SERVER_URL, RELAY_TARGET_LABEL_KEY,
    PushNotifications, ClaudeNotification, isNative, platform,
    escapeHtml, showConfirmModal, tryRefreshJwt
} from '../lib.js';
import { navigate } from '../routes.js';

// ── Module-level state (survives re-renders) ──────────────────────────────────

var _pushListenersRegistered        = false;
var _nativeActionListenerRegistered = false;
var _processedActionKeys            = new Set();
var _eventSource                    = null;
var _activeTimers                   = [];
var _pendingRelayPrompt             = null;  // { sentAt, statusEl, containerEl, awaitingFirstEvent }

// ── Module-level UI helpers (use document.getElementById, null-safe) ──────────

function setStatus(state, text) {
    var dot = document.getElementById('statusDot');
    if (!dot) return;
    dot.className = 'dot' + (state ? ' ' + state : '');
    var st = document.getElementById('statusText');
    if (st) st.textContent = text;
}

function eventFromPushData(data) {
    data = data || {};
    if (data.type === 'claude-waiting') {
        return { type: 'claude-waiting', cwd: data.cwd || null, message: data.message || '' };
    }
    if (data.type === 'claude-permission-request' || data.type === 'claude-asking') {
        return {
            type: data.type,
            id: data.id || null,
            cwd: data.cwd || null,
            toolName: data.toolName || '',
            toolPreview: data.toolPreview || '',
            receivedAt: data.receivedAt || null
        };
    }
    return { type: 'claude-stopped', cwd: data.cwd || null, reason: data.reason || 'end_turn', lastMessage: data.lastMessage || '' };
}

function logEvent(event) {
    var list = document.getElementById('eventList');
    if (!list) return;
    var empty = list.querySelector('.empty');
    if (empty) empty.remove();

    var isWaiting    = event.type === 'claude-waiting';
    var isPermission = event.type === 'claude-permission-request' || event.type === 'claude-asking';

    var li = document.createElement('li');
    li.className = 'event'
        + (isWaiting    ? ' event-waiting'    : '')
        + (isPermission ? ' event-permission' : '');
    if (isPermission && event.id) li.dataset.decisionId = event.id;

    var time = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    var cwd  = event.cwd ? event.cwd.split(/[\\/]/).pop() : '—';

    if (isPermission) {
        var toolName    = event.toolName    || '?';
        var toolPreview = event.toolPreview || '';
        var decisionId  = event.id         || null;
        var canDecide   = !!decisionId;

        var SERVER_TIMEOUT_MS = 30000;
        var elapsedMs   = event.receivedAt ? Math.max(0, Date.now() - new Date(event.receivedAt).getTime()) : 0;
        var remainingMs = Math.max(0, SERVER_TIMEOUT_MS - elapsedMs);
        var secondsLeft = Math.ceil(remainingMs / 1000);
        if (remainingMs <= 0) canDecide = false;

        li.innerHTML =
            '<div class="event-head">' +
                '<time>' + time + '</time>' +
                '<span class="path">' + escapeHtml(cwd) + '</span>' +
                '<span class="reason">permissão</span>' +
                (canDecide ? '<span class="perm-countdown">' + secondsLeft + 's</span>' : '') +
            '</div>' +
            '<div class="event-preview"><strong>' + escapeHtml(toolName) + '</strong>' +
                (toolPreview ? ': ' + escapeHtml(toolPreview) : '') +
            '</div>' +
            '<div class="permission-actions">' +
                '<button type="button" class="perm-btn perm-yes" data-action="approve"' + (canDecide ? '' : ' disabled') + '>Yes</button>' +
                '<button type="button" class="perm-btn perm-no"  data-action="deny"'    + (canDecide ? '' : ' disabled') + '>No</button>' +
                (canDecide ? '<button type="button" class="perm-btn perm-always" data-action="always">Aprovar sempre</button>' : '') +
            '</div>' +
            '<div class="permission-status" hidden></div>';

        var statusEl    = li.querySelector('.permission-status');
        var reasonEl    = li.querySelector('.reason');
        var countdownEl = li.querySelector('.perm-countdown');

        var expireTimer       = null;
        var countdownInterval = null;

        var clearTimers = function() {
            if (expireTimer)       { clearTimeout(expireTimer);        expireTimer       = null; }
            if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
            if (countdownEl)       countdownEl.hidden = true;
        };
        li._clearTimers = clearTimers;
        _activeTimers.push(clearTimers);

        var disableAll = function() { li.querySelectorAll('.perm-btn').forEach(function(b) { b.disabled = true; }); };
        var enableAll  = function() { li.querySelectorAll('.perm-btn').forEach(function(b) { b.disabled = false; }); };

        var sendDecide = async function(btn, decision, allowAlways) {
            disableAll();
            btn.classList.add('perm-btn-selected');
            statusEl.hidden = false;
            statusEl.textContent = 'Enviando…';
            try {
                var body = { id: decisionId, decision: decision };
                if (allowAlways) body.allowAlways = true;
                var r = await api('/decide', { method: 'POST', body: body });
                if (!r.ok || !r.data.ok) {
                    statusEl.textContent = 'Falha: ' + (r.data.error || 'erro');
                    enableAll();
                    btn.classList.remove('perm-btn-selected');
                    return;
                }
                clearTimers();
                statusEl.textContent = allowAlways ? 'Sempre aprovada' : (decision === 'approve' ? 'Aprovado' : 'Negado');
            } catch(err) {
                console.error('[DECIDE] erro:', err);
                statusEl.textContent = 'Falha de rede';
                enableAll();
                btn.classList.remove('perm-btn-selected');
            }
        };

        if (canDecide) {
            countdownInterval = setInterval(function() {
                secondsLeft--;
                if (countdownEl) {
                    countdownEl.textContent = secondsLeft + 's';
                    if (secondsLeft <= 3)      countdownEl.className = 'perm-countdown critical';
                    else if (secondsLeft <= 5) countdownEl.className = 'perm-countdown urgent';
                }
                if (secondsLeft <= 0) { clearInterval(countdownInterval); countdownInterval = null; }
            }, 1000);

            expireTimer = setTimeout(function() {
                clearTimers();
                disableAll();
                if (closeAlwaysModal) { closeAlwaysModal(); closeAlwaysModal = null; }
                li.classList.add('event-permission-expired');
                if (reasonEl) reasonEl.textContent = 'expirou';
                statusEl.hidden = false;
                statusEl.textContent = 'Tempo esgotado';
            }, remainingMs);
        }

        var closeAlwaysModal = null;

        li.querySelectorAll('.perm-btn').forEach(function(btn) {
            btn.addEventListener('click', async function() {
                var action = btn.getAttribute('data-action');
                if (!decisionId) return;
                if (action === 'always') {
                    closeAlwaysModal = showConfirmModal({
                        title: 'Aprovar sempre?',
                        body: '<strong>' + escapeHtml(toolName) + '</strong> será aprovada automaticamente em todas as próximas solicitações.',
                        confirmLabel: 'Aprovar sempre',
                        onConfirm: function() { closeAlwaysModal = null; sendDecide(btn, 'approve', true); }
                    });
                    return;
                }
                await sendDecide(btn, action === 'deny' ? 'deny' : 'approve', false);
            });
        });

    } else {
        var fullText    = isWaiting ? (event.message || '') : (event.lastMessage || '');
        var text        = fullText.trim();
        var firstLine   = text.split('\n')[0];
        var preview     = firstLine.length > 90 ? firstLine.slice(0, 89) + '…' : firstLine;
        var hasBody     = !isWaiting && !!text;
        var reasonLabel = isWaiting ? 'atenção' : (event.reason || '');

        li.innerHTML =
            '<div class="event-head">' +
                '<time>' + time + '</time>' +
                '<span class="path">' + escapeHtml(cwd) + '</span>' +
                '<span class="reason">' + escapeHtml(reasonLabel) + '</span>' +
                (hasBody ? '<span class="expand-icon" aria-hidden="true">▾</span>' : '') +
            '</div>' +
            (preview ? '<div class="event-preview">' + escapeHtml(preview) + '</div>' : '') +
            (hasBody  ? '<div class="event-body-wrap"><pre class="event-body">' + escapeHtml(text) + '</pre></div>' : '');

        if (hasBody) {
            li.classList.add('event-expandable');
            li.setAttribute('role', 'button');
            li.setAttribute('aria-expanded', 'false');
            li.tabIndex = 0;
            var icon     = li.querySelector('.expand-icon');
            var bodyWrap = li.querySelector('.event-body-wrap');
            var toggle = function() {
                var expanded = li.getAttribute('aria-expanded') === 'true';
                li.setAttribute('aria-expanded', String(!expanded));
                li.classList.toggle('expanded', !expanded);
                bodyWrap.classList.toggle('open', !expanded);
            };
            li.addEventListener('click', toggle);
            li.addEventListener('keydown', function(e) {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
            });
        }
    }

    list.prepend(li);
    while (list.children.length > 20) list.removeChild(list.lastChild);
    var lastEventEl = document.getElementById('lastEvent');
    if (lastEventEl) lastEventEl.textContent = 'Último evento às ' + time;

    // Atualiza estado do "último envio" do relay quando o Claude reage.
    if (_pendingRelayPrompt && _pendingRelayPrompt.statusEl) {
        if (event.type === 'claude-stopped') {
            _pendingRelayPrompt.statusEl.textContent = 'Claude respondeu ✓';
            if (_pendingRelayPrompt.containerEl) {
                _pendingRelayPrompt.containerEl.className = 'relay-last-sent relay-last-done';
            }
            _pendingRelayPrompt = null;
        } else if (_pendingRelayPrompt.awaitingFirstEvent) {
            _pendingRelayPrompt.awaitingFirstEvent = false;
            _pendingRelayPrompt.statusEl.textContent = 'Claude está processando…';
            if (_pendingRelayPrompt.containerEl) {
                _pendingRelayPrompt.containerEl.className = 'relay-last-sent relay-last-processing';
            }
        }
    }
}

// ── Native action handling ────────────────────────────────────────────────────

function markPermissionDecidedInUI(decisionId, decision, statusText) {
    if (!decisionId) return;
    var li = document.querySelector('li.event-permission[data-decision-id="' + CSS.escape(decisionId) + '"]');
    if (!li) return;
    if (li._clearTimers) li._clearTimers();
    li.querySelectorAll('.perm-btn').forEach(function(b) {
        b.disabled = true;
        if (b.getAttribute('data-action') === decision) b.classList.add('perm-btn-selected');
    });
    var statusEl = li.querySelector('.permission-status');
    if (statusEl) { statusEl.hidden = false; statusEl.textContent = statusText; }
}

function rememberActionKey(key) {
    if (!key) return false;
    if (_processedActionKeys.has(key)) return false;
    _processedActionKeys.add(key);
    if (_processedActionKeys.size > 100) {
        var first = _processedActionKeys.values().next().value;
        _processedActionKeys.delete(first);
    }
    return true;
}

async function handleNativeAction(payload) {
    if (!payload || !payload.action) return;
    var key = payload.action + ':' + (payload.decisionId || payload.notificationId || '');
    if (!rememberActionKey(key)) { console.log('[NATIVE] duplicada, ignorada:', key); return; }
    console.log('[NATIVE] action:', payload);
    if (payload.action !== 'APPROVE' && payload.action !== 'DENY') return;
    if (!payload.decisionId) return;
    var decision = payload.action === 'APPROVE' ? 'approve' : 'deny';
    markPermissionDecidedInUI(payload.decisionId, decision, 'Enviando…');
    try {
        var r = await api('/decide', { method: 'POST', body: { id: payload.decisionId, decision: decision } });
        if (!r.ok || !r.data.ok) {
            markPermissionDecidedInUI(payload.decisionId, decision, 'Falha: ' + (r.data.error || 'erro'));
            return;
        }
        markPermissionDecidedInUI(payload.decisionId, decision, decision === 'approve' ? 'Aprovado' : 'Negado');
    } catch(err) {
        console.error('[NATIVE] /decide erro:', err);
        markPermissionDecidedInUI(payload.decisionId, decision, 'Falha de rede');
    }
}

function registerNativeActionListener() {
    if (!ClaudeNotification || _nativeActionListenerRegistered) return;
    _nativeActionListenerRegistered = true;
    ClaudeNotification.addListener('actionPerformed', handleNativeAction);
    ClaudeNotification.addListener('decisionMade', function(payload) {
        if (!payload || !payload.decisionId || !payload.decision) return;
        var key = 'BROADCAST:' + payload.decision + ':' + payload.decisionId;
        if (!rememberActionKey(key)) return;
        markPermissionDecidedInUI(
            payload.decisionId,
            payload.decision,
            payload.decision === 'approve' ? 'Aprovado' : 'Negado'
        );
    });
}

async function checkInitialNativeAction() {
    if (!ClaudeNotification) return;
    try {
        var initial = await ClaudeNotification.getInitialAction();
        if (initial && initial.action) await handleNativeAction(initial);
    } catch(err) {
        console.warn('[NATIVE] getInitialAction falhou:', err);
    }
}

// ── SSE ───────────────────────────────────────────────────────────────────────

function showBrowserNotification(event) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    var cwd          = event.cwd ? event.cwd.split(/[\\/]/).pop() : null;
    var isWaiting    = event.type === 'claude-waiting';
    var isPermission = event.type === 'claude-permission-request' || event.type === 'claude-asking';
    var title, body;
    if (isPermission) {
        title = cwd ? ('Claude pede permissão — ' + cwd) : 'Claude pede permissão';
        body  = event.toolName ? (event.toolName + ': ' + (event.toolPreview || '')) : 'Aguardando autorização';
    } else if (isWaiting) {
        title = cwd ? ('Claude — ' + cwd) : 'Claude precisa da sua atenção';
        body  = event.message || 'Aguardando entrada';
    } else {
        title = cwd ? ('Claude — ' + cwd) : 'Claude terminou';
        body  = (event.lastMessage || '').trim().split('\n')[0] || ('Resposta concluída - ' + event.reason);
    }
    new Notification(title, { body: body });
}

async function connectSSE() {
    var jwt = await getPref(TOKEN_KEY);
    if (!jwt) { setStatus('error', 'Sem JWT — faça login'); return; }
    setStatus('connecting', 'Conectando…');
    if (_eventSource) _eventSource.close();

    _eventSource = new EventSource(SERVER_URL + '/events?access_token=' + encodeURIComponent(jwt));
    _eventSource.onopen = function() { setStatus('on', 'Conectado (SSE)'); };
    _eventSource.onmessage = function(msg) {
        try {
            var event = JSON.parse(msg.data);
            if (event.type === 'claude-stopped'   || event.type === 'claude-waiting' ||
                event.type === 'claude-permission-request' || event.type === 'claude-asking') {
                showBrowserNotification(event);
                logEvent(event);
            }
        } catch(e) { console.error('Evento inválido:', e, msg.data); }
    };
    _eventSource.onerror = async function() {
        setStatus('error', 'Reconectando…');
        var newJwt = await tryRefreshJwt();
        if (newJwt) {
            if (_eventSource) { _eventSource.close(); _eventSource = null; }
            setTimeout(connectSSE, 500);
        }
    };
}

// ── Push ──────────────────────────────────────────────────────────────────────

async function registerForPush() {
    if (!PushNotifications) { setStatus('error', 'Plugin PushNotifications ausente'); return; }

    var perm = await PushNotifications.checkPermissions();
    if (perm.receive !== 'granted') perm = await PushNotifications.requestPermissions();
    if (perm.receive !== 'granted') { setStatus('error', 'Sem permissão de push'); return; }

    registerNativeActionListener();
    setStatus('connecting', 'Registrando no FCM…');

    if (!_pushListenersRegistered) {
        _pushListenersRegistered = true;

        PushNotifications.addListener('registration', async function(token) {
            console.log('[FCM] token:', token.value.slice(0, 24) + '…');
            try {
                var r = await api('/auth/update-fcm-token', {
                    method: 'POST',
                    body: { token: token.value, platform: platform }
                });
                if (!r.ok || !r.data.ok) {
                    setStatus('error', 'Falha no registro: ' + (r.data.error || 'erro'));
                    return;
                }
                setStatus('on', r.data.changed ? 'Push pronto (token atualizado)' : 'Push pronto');
            } catch(err) {
                console.error('[FCM] erro:', err);
                setStatus('error', 'Falha ao falar com servidor');
            }
        });

        PushNotifications.addListener('registrationError', function(err) {
            console.error('[FCM] registrationError:', err);
            setStatus('error', 'Erro no FCM');
        });

        PushNotifications.addListener('pushNotificationReceived', function(notification) {
            console.log('[PUSH] foreground:', notification);
            logEvent(eventFromPushData(notification.data));
        });

        PushNotifications.addListener('pushNotificationActionPerformed', function(action) {
            console.log('[PUSH] tap (default path):', action);
            logEvent(eventFromPushData(action.notification ? action.notification.data : {}));
        });
    }

    await PushNotifications.register();
}

// ── Render ────────────────────────────────────────────────────────────────────

export async function render(container, params) {
    params = params || {};

    var user = params.user;
    if (!user) {
        try {
            var userJson = await getPref(USER_KEY);
            user = userJson ? JSON.parse(userJson) : { nome: '—', sobrenome: '', email: '—' };
        } catch(e) {
            user = { nome: '—', sobrenome: '', email: '—' };
        }
    }

    var displayName = (user.nome || '') + (user.sobrenome ? ' ' + user.sobrenome : '');
    var fadeIn = !!params.fadeIn;

    container.innerHTML =
        '<header>' +
            '<h1>Claude Notifier</h1>' +
            '<p class="tagline">Avisa quando o Claude termina de responder no seu computador.</p>' +
        '</header>' +
        '<section class="card">' +
            '<div class="user-row">' +
                '<div>' +
                    '<div class="user-name" id="userName">' + escapeHtml(displayName) + '</div>' +
                    '<div class="user-email" id="userEmail">' + escapeHtml(user.email || '') + '</div>' +
                '</div>' +
                '<div style="display:flex;gap:8px;">' +
                    '<button id="configBtn" class="ghost">Config</button>' +
                    '<button id="logoutBtn" class="ghost">Sair</button>' +
                '</div>' +
            '</div>' +
        '</section>' +
        '<section class="card">' +
            '<h2>Status</h2>' +
            '<div class="status-row">' +
                '<span class="dot" id="statusDot"></span>' +
                '<span id="statusText">Conectando…</span>' +
            '</div>' +
            '<div id="lastEvent" class="last-event"></div>' +
        '</section>' +
        '<section class="card">' +
            '<h2>Eventos recentes</h2>' +
            '<ul id="eventList" class="event-list">' +
                '<li class="empty">Nada por aqui ainda…</li>' +
            '</ul>' +
        '</section>' +
        '<section class="card" id="relayCard" style="display:none">' +
            '<h2>Relay de Prompts</h2>' +
            '<div class="status-row" style="margin-bottom:12px">' +
                '<span class="dot" id="relayDot"></span>' +
                '<span id="relayStatusText" style="font-size:13px;color:var(--text-dim)">Verificando…</span>' +
            '</div>' +
            '<div id="relayTargetRow" class="relay-target-row" style="display:none">' +
                '<label for="relayTargetSelect">Janela:</label>' +
                '<select id="relayTargetSelect"></select>' +
                '<button id="relayRefreshBtn" type="button" class="relay-refresh-btn" title="Recarregar janelas">↻</button>' +
            '</div>' +
            '<textarea id="relayInput" class="relay-input" placeholder="Digite um prompt para o Claude Code no PC…" rows="3"></textarea>' +
            '<p id="relayFeedback" class="relay-feedback" hidden></p>' +
            '<div class="actions">' +
                '<button id="relaySendBtn" class="primary" disabled>Enviar para Claude</button>' +
            '</div>' +
            '<div id="relayLastSent" class="relay-last-sent" hidden>' +
                '<div class="relay-last-meta">' +
                    '<time id="relayLastTime"></time>' +
                    '<span class="relay-last-sep">•</span>' +
                    '<span id="relayLastStatus" class="relay-last-status">Enviando…</span>' +
                '</div>' +
                '<div id="relayLastText" class="relay-last-text"></div>' +
            '</div>' +
        '</section>';

    container.querySelector('#configBtn').addEventListener('click', async function() {
        var mod = await import('./config.js');
        mod.show();
    });

    container.querySelector('#logoutBtn').addEventListener('click', async function() {
        if (_eventSource) { _eventSource.close(); _eventSource = null; }
        try {
            var refreshToken = await getPref(REFRESH_KEY);
            if (refreshToken) {
                await api('/auth/logout', { method: 'POST', body: { refreshToken: refreshToken }, auth: false });
            }
        } catch(e) { /* offline ok */ }
        await removePref(TOKEN_KEY);
        await removePref(REFRESH_KEY);
        await removePref(USER_KEY);
        await navigate('auth');
    });

    if (fadeIn) {
        container.style.opacity = '0';
        requestAnimationFrame(function() {
            container.style.transition = 'opacity 0.25s ease';
            container.style.opacity = '1';
            var onEnd = function() {
                container.removeEventListener('transitionend', onEnd);
                container.style.transition = '';
            };
            container.addEventListener('transitionend', onEnd);
        });
    }

    await setPref(SERVER_URL_KEY, SERVER_URL);

    // Relay card
    async function refreshRelayClients() {
        var targetRow = document.getElementById('relayTargetRow');
        var select = document.getElementById('relayTargetSelect');
        if (!targetRow || !select) return [];
        try {
            var r = await api('/relay/clients');
            if (!r.ok || !Array.isArray(r.data.clients)) return [];
            var clients = r.data.clients;
            if (clients.length === 0) {
                targetRow.style.display = 'none';
                select.innerHTML = '';
                return clients;
            }
            // 1+ janelas: mostra dropdown e popula
            var saved = await getPref(RELAY_TARGET_LABEL_KEY);
            var savedAvailable = saved && clients.some(function(c) { return c.label === saved; });
            select.innerHTML = clients.map(function(c) {
                var sel = (savedAvailable ? c.label === saved : c === clients[0]) ? ' selected' : '';
                var suffix = c.count > 1 ? ' (' + c.count + ')' : '';
                return '<option value="' + escapeHtml(c.label) + '"' + sel + '>' + escapeHtml(c.label) + suffix + '</option>';
            }).join('');
            targetRow.style.display = '';
            // Se nada salvo, persiste o primeiro pra ficar consistente
            if (!savedAvailable) await setPref(RELAY_TARGET_LABEL_KEY, select.value);
            return clients;
        } catch(e) { return []; }
    }

    async function initRelayCard() {
        var card = document.getElementById('relayCard');
        var dot = document.getElementById('relayDot');
        var statusText = document.getElementById('relayStatusText');
        var input = document.getElementById('relayInput');
        var sendBtn = document.getElementById('relaySendBtn');
        var feedback = document.getElementById('relayFeedback');
        var select = document.getElementById('relayTargetSelect');
        var refreshBtn = document.getElementById('relayRefreshBtn');
        if (!card) return;

        try {
            var rs = await api('/relay/status');
            if (!rs.ok || !rs.data.app_enabled) { card.style.display = 'none'; return; }
            card.style.display = '';

            var ready = rs.data.extension_connected;
            if (dot) dot.className = 'dot' + (ready ? ' on' : '');
            if (statusText) statusText.textContent = ready ? 'Extensão conectada' : 'Extensão não conectada — habilite o relay na extensão VS Code';
            if (sendBtn) {
                sendBtn.disabled = !ready;
                sendBtn.dataset.ready = ready ? '1' : '0';
            }

            await refreshRelayClients();

            if (select && !select.dataset.bound) {
                select.dataset.bound = '1';
                select.addEventListener('change', async function() {
                    if (select.value) await setPref(RELAY_TARGET_LABEL_KEY, select.value);
                });
            }
            if (refreshBtn && !refreshBtn.dataset.bound) {
                refreshBtn.dataset.bound = '1';
                refreshBtn.addEventListener('click', async function() {
                    refreshBtn.disabled = true;
                    try { await refreshRelayClients(); }
                    finally { refreshBtn.disabled = false; }
                });
            }

            if (sendBtn && input && feedback && !sendBtn.dataset.bound) {
                sendBtn.dataset.bound = '1';
                sendBtn.addEventListener('click', async function() {
                    var text = input.value.trim();
                    if (!text) return;
                    sendBtn.disabled = true;
                    feedback.hidden = true;

                    var lastSent = document.getElementById('relayLastSent');
                    var lastTime = document.getElementById('relayLastTime');
                    var lastStatus = document.getElementById('relayLastStatus');
                    var lastText = document.getElementById('relayLastText');
                    var preview = text.length > 140 ? text.slice(0, 139) + '…' : text;
                    var nowStr = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
                    if (lastSent) {
                        lastSent.hidden = false;
                        lastSent.className = 'relay-last-sent relay-last-sending';
                        if (lastTime)   lastTime.textContent   = nowStr;
                        if (lastStatus) lastStatus.textContent = 'Enviando…';
                        if (lastText)   lastText.textContent   = preview;
                    }

                    try {
                        var selectEl = document.getElementById('relayTargetSelect');
                        var targetRowEl = document.getElementById('relayTargetRow');
                        var targetLabel = (selectEl && targetRowEl && targetRowEl.style.display !== 'none' && selectEl.value)
                            ? selectEl.value
                            : undefined;
                        var bodyToSend = targetLabel ? { text: text, targetLabel: targetLabel } : { text: text };
                        var r = await api('/relay/prompt', { method: 'POST', body: bodyToSend });
                        if (r.ok && r.data.ok) {
                            input.value = '';
                            if (lastSent)   lastSent.className   = 'relay-last-sent relay-last-delivered';
                            if (lastStatus) lastStatus.textContent = 'Entregue ao Claude — aguardando resposta…';
                            _pendingRelayPrompt = {
                                sentAt: Date.now(),
                                statusEl: lastStatus,
                                containerEl: lastSent,
                                awaitingFirstEvent: true
                            };
                            // Auto-cleanup após 5 min se nenhum evento chegar
                            setTimeout(function() {
                                if (_pendingRelayPrompt && Date.now() - _pendingRelayPrompt.sentAt >= 5 * 60 * 1000) {
                                    _pendingRelayPrompt = null;
                                }
                            }, 5 * 60 * 1000 + 100);
                        } else {
                            var errMsg = r.data.error || 'Erro ao enviar';
                            if (lastSent)   lastSent.className   = 'relay-last-sent relay-last-error';
                            if (lastStatus) lastStatus.textContent = errMsg;
                            _pendingRelayPrompt = null;
                        }
                    } catch(e) {
                        if (lastSent)   lastSent.className   = 'relay-last-sent relay-last-error';
                        if (lastStatus) lastStatus.textContent = 'Falha de rede';
                        _pendingRelayPrompt = null;
                    } finally {
                        sendBtn.disabled = sendBtn.dataset.ready !== '1';
                    }
                });
            }
        } catch(e) { /* offline: hide card */ }
    }
    initRelayCard();
    window.addEventListener('relayConfigChanged', initRelayCard);

    if (isNative) {
        await registerForPush();
        setTimeout(checkInitialNativeAction, 1000);
    } else {
        if ('Notification' in window && Notification.permission === 'default') {
            await Notification.requestPermission();
        }
        await connectSSE();
    }

    return function cleanup() {
        _activeTimers.forEach(function(fn) { try { fn(); } catch(e) {} });
        _activeTimers = [];
        if (_eventSource) { _eventSource.close(); _eventSource = null; }
        window.removeEventListener('relayConfigChanged', initRelayCard);
    };
}
