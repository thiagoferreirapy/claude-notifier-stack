// Utilitários compartilhados — importados por todas as views

export const SERVER_URL            = window.location.origin;
export const TOKEN_KEY             = 'auth_jwt';
export const REFRESH_KEY           = 'auth_refresh';
export const USER_KEY              = 'auth_user';
export const SERVER_URL_KEY        = 'server_url';
export const THEME_KEY             = 'app_theme';
export const RELAY_TARGET_LABEL_KEY = 'relay_target_label';

const _Cap     = window.Capacitor || {};
const _Plugins = _Cap.Plugins || {};

export const PushNotifications  = _Plugins.PushNotifications  || null;
export const ClaudeNotification = _Plugins.ClaudeNotification || null;
const _Prefs = _Plugins.Preferences || null;

export const isNative = typeof _Cap.isNativePlatform === 'function' ? _Cap.isNativePlatform() : false;
export const platform = typeof _Cap.getPlatform      === 'function' ? _Cap.getPlatform()      : 'web';

// ---------- Storage ----------

export async function getPref(key) {
    if (_Prefs) { const { value } = await _Prefs.get({ key }); return value; }
    return localStorage.getItem(key);
}
export async function setPref(key, value) {
    if (_Prefs) await _Prefs.set({ key, value });
    else localStorage.setItem(key, value);
}
export async function removePref(key) {
    if (_Prefs) await _Prefs.remove({ key });
    else localStorage.removeItem(key);
}

// ---------- Utils ----------

export function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
}

var _SVG_EYE     = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
var _SVG_EYE_OFF = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>';

export function addPasswordToggle(input) {
    var wrapper = document.createElement('div');
    wrapper.className = 'pwd-wrap';
    input.parentNode.insertBefore(wrapper, input);
    wrapper.appendChild(input);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pwd-toggle';
    btn.setAttribute('aria-label', 'Mostrar senha');
    btn.innerHTML = _SVG_EYE;
    wrapper.appendChild(btn);
    var visible = false;
    btn.addEventListener('click', function(e) {
        e.preventDefault();
        visible = !visible;
        input.type = visible ? 'text' : 'password';
        btn.innerHTML = visible ? _SVG_EYE_OFF : _SVG_EYE;
    });
}

function _openModal(innerHtml) {
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = '<div class="modal-card">' + innerHtml + '</div>';
    document.body.appendChild(overlay);
    var card = overlay.querySelector('.modal-card');
    var closing = false;

    var close = function(fromSwipe) {
        if (closing) return;
        closing = true;
        if (fromSwipe) {
            card.style.transition    = 'transform 0.22s ease, opacity 0.22s ease';
            card.style.transform     = 'translateY(100%)';
            card.style.opacity       = '0';
            overlay.style.transition = 'opacity 0.22s ease';
            overlay.style.opacity    = '0';
        } else {
            card.style.transition = '';
            card.style.transform  = '';
            overlay.style.opacity = '';
            overlay.classList.add('modal-closing');
        }
        setTimeout(function() { overlay.remove(); }, 220);
    };

    var dragStartY = 0, dragDelta = 0, dragging = false;
    var DISMISS_THRESHOLD = 120;

    card.addEventListener('touchstart', function(e) {
        if (closing) return;
        dragStartY = e.touches[0].clientY; dragDelta = 0; dragging = true;
        card.style.transition = 'none';
    }, { passive: true });

    card.addEventListener('touchmove', function(e) {
        if (!dragging || closing) return;
        var delta = e.touches[0].clientY - dragStartY;
        if (delta > 0) {
            e.preventDefault();
            dragDelta = delta;
            card.style.transform  = 'translateY(' + dragDelta + 'px)';
            overlay.style.opacity = String(1 - Math.min(dragDelta / 260, 1) * 0.7);
        }
    }, { passive: false });

    card.addEventListener('touchend', function() {
        if (!dragging) return;
        dragging = false;
        if (dragDelta > DISMISS_THRESHOLD) {
            close(true);
        } else {
            card.style.transition = 'transform 0.3s cubic-bezier(0.25,0.46,0.45,0.94), opacity 0.3s ease';
            card.style.transform  = '';
            overlay.style.opacity = '';
            setTimeout(function() { card.style.transition = ''; }, 300);
        }
        dragDelta = 0;
    }, { passive: true });

    overlay.addEventListener('click', function(e) { if (e.target === overlay) close(); });
    return { card: card, close: close };
}

export function showConfirmModal({ title, body, confirmLabel, onConfirm }) {
    confirmLabel = confirmLabel || 'Confirmar';
    var inner =
        '<p class="modal-title">' + escapeHtml(title) + '</p>' +
        '<p class="modal-body">' + body + '</p>' +
        '<div class="modal-actions">' +
            '<button class="primary modal-confirm">' + escapeHtml(confirmLabel) + '</button>' +
            '<button class="secondary modal-cancel">Cancelar</button>' +
        '</div>';
    var m = _openModal(inner);
    m.card.querySelector('.modal-confirm').addEventListener('click', function() { m.close(); onConfirm(); });
    m.card.querySelector('.modal-cancel').addEventListener('click', function() { m.close(); });
    return m.close;
}

export function showModal(title, bodyHtml) {
    var inner = '<p class="modal-title">' + escapeHtml(title) + '</p>' + bodyHtml;
    return _openModal(inner);
}

// ---------- Theme ----------

export async function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    await setPref(THEME_KEY, theme);
}

export async function loadTheme() {
    const saved = await getPref(THEME_KEY);
    await applyTheme(saved === 'light' ? 'light' : 'dark');
}

export function currentTheme() {
    return document.documentElement.getAttribute('data-theme') || 'dark';
}

// ---------- HTTP ----------

var _refreshInFlight = null;

export async function tryRefreshJwt() {
    if (_refreshInFlight) return _refreshInFlight;
    _refreshInFlight = (async function() {
        const refreshToken = await getPref(REFRESH_KEY);
        if (!refreshToken) return null;
        const r = await rawFetch('/auth/refresh', { method: 'POST', body: { refreshToken } });
        if (!r.ok || !r.data || !r.data.ok) {
            console.warn('[AUTH] refresh falhou:', r.status);
            return null;
        }
        await setPref(TOKEN_KEY, r.data.token);
        await setPref(REFRESH_KEY, r.data.refreshToken);
        return r.data.token;
    })().finally(function() { _refreshInFlight = null; });
    return _refreshInFlight;
}

export async function rawFetch(path, opts) {
    opts = opts || {};
    var method = opts.method || 'GET';
    var body   = opts.body;
    var jwt    = opts.jwt;
    var headers = { 'Content-Type': 'application/json' };
    if (jwt) headers['Authorization'] = 'Bearer ' + jwt;
    var res = await fetch(SERVER_URL + path, {
        method: method,
        headers: headers,
        body: body ? JSON.stringify(body) : undefined
    });
    var data;
    try { data = await res.json(); } catch(e) { data = {}; }
    return { ok: res.ok, status: res.status, data: data };
}

export async function api(path, opts) {
    opts = opts || {};
    var jwt = opts.jwt;
    if (jwt === undefined && opts.auth !== false) jwt = await getPref(TOKEN_KEY);
    var r = await rawFetch(path, Object.assign({}, opts, { jwt: jwt }));
    if (r.status === 401 && jwt && opts.auth !== false && !opts.__retry) {
        const newJwt = await tryRefreshJwt();
        if (newJwt) {
            r = await rawFetch(path, Object.assign({}, opts, { jwt: newJwt, __retry: true }));
        } else {
            await removePref(TOKEN_KEY);
            await removePref(REFRESH_KEY);
            await removePref(USER_KEY);
            window.dispatchEvent(new CustomEvent('auth:expired'));
        }
    }
    return r;
}
