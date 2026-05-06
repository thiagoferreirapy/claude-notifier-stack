// Utilitários compartilhados — importados por todas as views

export const SERVER_URL     = window.location.origin;
export const TOKEN_KEY      = 'auth_jwt';
export const REFRESH_KEY    = 'auth_refresh';
export const USER_KEY       = 'auth_user';
export const SERVER_URL_KEY = 'server_url';
export const THEME_KEY      = 'app_theme';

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

export function showConfirmModal({ title, body, confirmLabel, onConfirm }) {
    confirmLabel = confirmLabel || 'Confirmar';
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
        '<div class="modal-card">' +
            '<p class="modal-title">' + escapeHtml(title) + '</p>' +
            '<p class="modal-body">' + body + '</p>' +
            '<div class="modal-actions">' +
                '<button class="primary modal-confirm">' + escapeHtml(confirmLabel) + '</button>' +
                '<button class="ghost modal-cancel">Cancelar</button>' +
            '</div>' +
        '</div>';
    document.body.appendChild(overlay);
    var close = function() { overlay.remove(); };
    overlay.querySelector('.modal-confirm').addEventListener('click', function() { close(); onConfirm(); });
    overlay.querySelector('.modal-cancel').addEventListener('click', close);
    overlay.addEventListener('click', function(e) { if (e.target === overlay) close(); });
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
