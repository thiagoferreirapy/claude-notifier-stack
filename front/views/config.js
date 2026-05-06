import {
    api, getPref, setPref,
    TOKEN_KEY, REFRESH_KEY, USER_KEY,
    escapeHtml, applyTheme, currentTheme
} from '../lib.js';
import { navigate } from '../routes.js';

export async function render(container) {

    var user = {};
    try {
        var userJson = await getPref(USER_KEY);
        if (userJson) user = JSON.parse(userJson);
    } catch(e) {}

    container.innerHTML =
        '<section class="card">' +
            '<div class="config-header">' +
                '<button id="configBackBtn" class="ghost">← Voltar</button>' +
                '<span class="config-title">Configurações</span>' +
            '</div>' +
        '</section>' +
        '<section class="card">' +
            '<h2>Perfil</h2>' +
            '<label><span>Nome</span><input id="cfgNome" type="text" autocomplete="given-name" /></label>' +
            '<label><span>Sobrenome</span><input id="cfgSobrenome" type="text" autocomplete="family-name" /></label>' +
            '<p id="profileError" class="form-error" hidden></p>' +
            '<p id="profileSuccess" class="form-success" hidden></p>' +
            '<div class="actions"><button id="saveProfileBtn" class="primary">Salvar</button></div>' +
        '</section>' +
        '<section class="card">' +
            '<h2>Alterar senha</h2>' +
            '<label><span>Senha atual</span><input id="cfgSenhaAtual" type="password" autocomplete="current-password" /></label>' +
            '<label><span>Nova senha</span><input id="cfgNovaSenha" type="password" autocomplete="new-password" /></label>' +
            '<label><span>Confirmar nova senha</span><input id="cfgConfirmarSenha" type="password" autocomplete="new-password" /></label>' +
            '<p id="senhaError" class="form-error" hidden></p>' +
            '<p id="senhaSuccess" class="form-success" hidden></p>' +
            '<div class="actions"><button id="saveSenhaBtn" class="primary">Alterar senha</button></div>' +
        '</section>' +
        '<section class="card">' +
            '<h2>Aparência</h2>' +
            '<div class="theme-row">' +
                '<span>Tema</span>' +
                '<button id="themeToggleBtn" class="theme-toggle">Escuro</button>' +
            '</div>' +
        '</section>' +
        '<section class="card">' +
            '<h2>Tools sempre permitidas</h2>' +
            '<ul id="allowedToolsList" class="allowed-tools-list">' +
                '<li class="empty">Nenhuma tool liberada ainda</li>' +
            '</ul>' +
        '</section>';

    var q = function(id) { return container.querySelector('#' + id); };

    // Slide-in animation
    container.classList.add('view-slide-in');
    var onSlideInEnd = function() {
        container.removeEventListener('animationend', onSlideInEnd);
        container.classList.remove('view-slide-in');
    };
    container.addEventListener('animationend', onSlideInEnd);

    // Pre-fill profile
    var nomeEl = q('cfgNome');
    var sobrenomeEl = q('cfgSobrenome');
    if (nomeEl)      nomeEl.value      = user.nome      || '';
    if (sobrenomeEl) sobrenomeEl.value = user.sobrenome || '';

    // Set theme button initial label
    var themeBtn = q('themeToggleBtn');
    if (themeBtn) themeBtn.textContent = currentTheme() === 'light' ? 'Claro' : 'Escuro';

    function showMsg(id, msg) {
        var el = q(id);
        if (!el) return;
        el.textContent = msg;
        el.hidden = false;
    }
    function hideMsg(id) { var el = q(id); if (el) el.hidden = true; }

    // Back — slide-out then navigate
    var navigatingBack = false;
    q('configBackBtn').addEventListener('click', function() {
        if (navigatingBack) return;
        navigatingBack = true;
        container.classList.add('view-slide-out');
        var onSlideOutEnd = function() {
            container.removeEventListener('animationend', onSlideOutEnd);
            navigate('home', { fadeIn: true });
        };
        container.addEventListener('animationend', onSlideOutEnd);
    });

    // Profile save
    q('saveProfileBtn').addEventListener('click', async function() {
        hideMsg('profileError');
        hideMsg('profileSuccess');
        var nome      = q('cfgNome').value.trim();
        var sobrenome = q('cfgSobrenome').value.trim();
        if (!nome) { showMsg('profileError', 'Nome obrigatório'); return; }
        q('saveProfileBtn').disabled = true;
        try {
            var r = await api('/auth/profile', { method: 'PUT', body: { nome: nome, sobrenome: sobrenome } });
            if (!r.ok || !r.data.ok) { showMsg('profileError', r.data.error || 'Erro ao salvar'); return; }
            try {
                var stored = await getPref(USER_KEY);
                if (stored) {
                    var u = JSON.parse(stored);
                    u.nome = r.data.user.nome;
                    u.sobrenome = r.data.user.sobrenome;
                    await setPref(USER_KEY, JSON.stringify(u));
                }
            } catch(e) {}
            showMsg('profileSuccess', 'Perfil salvo!');
        } catch(e) {
            showMsg('profileError', 'Falha de rede');
        } finally {
            var btn = q('saveProfileBtn');
            if (btn) btn.disabled = false;
        }
    });

    // Password change
    q('saveSenhaBtn').addEventListener('click', async function() {
        hideMsg('senhaError');
        hideMsg('senhaSuccess');
        var senha_atual    = q('cfgSenhaAtual').value;
        var nova_senha     = q('cfgNovaSenha').value;
        var confirmarSenha = q('cfgConfirmarSenha').value;
        if (!senha_atual || !nova_senha || !confirmarSenha) {
            showMsg('senhaError', 'Preencha todos os campos de senha');
            return;
        }
        if (nova_senha !== confirmarSenha) { showMsg('senhaError', 'Senhas não conferem'); return; }
        q('saveSenhaBtn').disabled = true;
        try {
            var r = await api('/auth/profile', {
                method: 'PUT',
                body: { senha_atual: senha_atual, nova_senha: nova_senha, confirmarSenha: confirmarSenha }
            });
            if (!r.ok || !r.data.ok) { showMsg('senhaError', r.data.error || 'Erro ao alterar'); return; }
            if (r.data.token)        await setPref(TOKEN_KEY, r.data.token);
            if (r.data.refreshToken) await setPref(REFRESH_KEY, r.data.refreshToken);
            ['cfgSenhaAtual', 'cfgNovaSenha', 'cfgConfirmarSenha'].forEach(function(id) {
                var el = q(id); if (el) el.value = '';
            });
            showMsg('senhaSuccess', 'Senha alterada! Outras sessões foram encerradas.');
        } catch(e) {
            showMsg('senhaError', 'Falha de rede');
        } finally {
            var btn = q('saveSenhaBtn');
            if (btn) btn.disabled = false;
        }
    });

    // Theme toggle
    if (themeBtn) {
        themeBtn.addEventListener('click', async function() {
            var next = currentTheme() === 'dark' ? 'light' : 'dark';
            await applyTheme(next);
            themeBtn.textContent = next === 'light' ? 'Claro' : 'Escuro';
        });
    }

    // Keyboard shortcuts
    [['cfgNome', 'saveProfileBtn'], ['cfgSobrenome', 'saveProfileBtn']].forEach(function(pair) {
        var input = q(pair[0]);
        if (input) input.addEventListener('keydown', function(e) {
            if (e.key === 'Enter') { var btn = q(pair[1]); if (btn) btn.click(); }
        });
    });

    // Allowed tools
    async function loadAllowedTools() {
        var list = q('allowedToolsList');
        if (!list) return;
        try {
            var r = await api('/auth/allowed-tools');
            if (!r.ok || !r.data.ok || !r.data.tools.length) {
                list.innerHTML = '<li class="empty">Nenhuma tool liberada ainda</li>';
                return;
            }
            list.innerHTML = '';
            r.data.tools.forEach(function(tool) {
                var li = document.createElement('li');
                li.className = 'allowed-tool-item';
                li.innerHTML = '<span>' + escapeHtml(tool) + '</span><button class="ghost">Remover</button>';
                li.querySelector('button').addEventListener('click', async function() {
                    var del = await api('/auth/allowed-tools/' + encodeURIComponent(tool), { method: 'DELETE' });
                    if (del.ok) loadAllowedTools();
                });
                list.appendChild(li);
            });
        } catch(e) { /* offline ok */ }
    }

    await loadAllowedTools();
}
