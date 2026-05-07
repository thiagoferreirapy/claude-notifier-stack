import {
    api, getPref, setPref,
    TOKEN_KEY, REFRESH_KEY, USER_KEY,
    escapeHtml, applyTheme, currentTheme, showModal, addPasswordToggle
} from '../lib.js';

export async function show() {
    var panel = document.createElement('div');
    panel.className = 'config-panel';
    document.body.appendChild(panel);
    await render(panel, function close() {
        // Sempre que o config fecha, pede pro home re-checar status do relay
        // (cobrir caso de o estado da extensão ter mudado durante a visita).
        window.dispatchEvent(new CustomEvent('relayConfigChanged'));
        panel.classList.add('config-panel-exit');
        panel.addEventListener('animationend', function () { panel.remove(); }, { once: true });
    });
}

async function render(container, onClose) {

    var user = {};
    try {
        var userJson = await getPref(USER_KEY);
        if (userJson) user = JSON.parse(userJson);
    } catch (e) { }

    container.innerHTML =
        '<section class="card">' +
        '<div class="config-header">' +
        '<button id="configBackBtn" class="ghost">← Voltar</button>' +
        '<span class="config-title">Configurações</span>' +
        '</div>' +
        '</section>' +
        '<section class="card settings-list">' +
            '<button id="editProfileBtn" class="settings-row">' +
                '<span class="settings-row-label">Editar perfil</span>' +
                '<span class="settings-row-chevron">›</span>' +
            '</button>' +
            '<div class="settings-divider"></div>' +
            '<button id="changePwdBtn" class="settings-row">' +
                '<span class="settings-row-label">Alterar senha</span>' +
                '<span class="settings-row-chevron">›</span>' +
            '</button>' +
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
        '</section>' +
        '<section class="card">' +
        '<div class="section-header-row">' +
            '<h2>Relay de Prompts</h2>' +
            '<button id="relayInfoBtn" class="info-btn" aria-label="Saiba mais">i</button>' +
        '</div>' +
        '<p class="relay-desc">Envie prompts do celular direto para o Claude Code no PC.</p>' +
        '<div class="theme-row">' +
        '<span>Relay no app</span>' +
        '<button id="relayToggleBtn" class="theme-toggle">Carregando…</button>' +
        '</div>' +
        '<p id="relayStatusMsg" class="relay-status-msg"></p>' +
        '</section>';

    var q = function (id) { return container.querySelector('#' + id); };

    // Set theme button initial label
    var themeBtn = q('themeToggleBtn');
    if (themeBtn) themeBtn.textContent = currentTheme() === 'light' ? 'Claro' : 'Escuro';

    // Back — fecha o painel
    var navigatingBack = false;
    q('configBackBtn').addEventListener('click', function () {
        if (navigatingBack) return;
        navigatingBack = true;
        onClose();
    });

    // Profile edit — abre modal
    q('editProfileBtn').addEventListener('click', function () {
        var m = showModal('Editar perfil',
            '<div class="modal-form">' +
            '<label><span>Nome</span><input id="mNome" type="text" autocomplete="given-name" placeholder="João" value="' + escapeHtml(user.nome || '') + '" /></label>' +
            '<label><span>Sobrenome</span><input id="mSobrenome" type="text" autocomplete="family-name" placeholder="Silva" value="' + escapeHtml(user.sobrenome || '') + '" /></label>' +
            '<p id="mProfileError" class="form-error" hidden></p>' +
            '<p id="mProfileSuccess" class="form-success" hidden></p>' +
            '</div>' +
            '<div class="modal-actions">' +
            '<button id="mSalvarProfileBtn" class="primary">Salvar</button>' +
            '<button id="mCancelarProfileBtn" class="secondary">Cancelar</button>' +
            '</div>'
        );
        var mq = function (id) { return m.card.querySelector('#' + id); };

        mq('mCancelarProfileBtn').addEventListener('click', function () { m.close(); });

        mq('mSalvarProfileBtn').addEventListener('click', async function () {
            var errorEl = mq('mProfileError');
            var successEl = mq('mProfileSuccess');
            errorEl.hidden = true;
            successEl.hidden = true;
            var nome = mq('mNome').value.trim();
            var sobrenome = mq('mSobrenome').value.trim();
            if (!nome) { errorEl.textContent = 'Nome obrigatório'; errorEl.hidden = false; return; }
            mq('mSalvarProfileBtn').disabled = true;
            try {
                var r = await api('/auth/profile', { method: 'PUT', body: { nome: nome, sobrenome: sobrenome } });
                if (!r.ok || !r.data.ok) {
                    errorEl.textContent = r.data.error || 'Erro ao salvar'; errorEl.hidden = false; return;
                }
                try {
                    var stored = await getPref(USER_KEY);
                    if (stored) {
                        var u = JSON.parse(stored);
                        u.nome = r.data.user.nome;
                        u.sobrenome = r.data.user.sobrenome;
                        user.nome = u.nome;
                        user.sobrenome = u.sobrenome;
                        await setPref(USER_KEY, JSON.stringify(u));
                    }
                } catch (e) { }
                successEl.textContent = 'Perfil salvo!';
                successEl.hidden = false;
                setTimeout(function () { m.close(); }, 1200);
            } catch (e) {
                errorEl.textContent = 'Falha de rede'; errorEl.hidden = false;
            } finally {
                var btn = mq('mSalvarProfileBtn'); if (btn) btn.disabled = false;
            }
        });
    });

    // Password change — abre modal
    q('changePwdBtn').addEventListener('click', function () {
        var m = showModal('Alterar senha',
            '<div class="modal-form">' +
            '<label><span>Senha atual</span><input id="mSenhaAtual" type="password" autocomplete="current-password" placeholder="senha atual" /></label>' +
            '<p id="mSenhaAtualError" class="input-field-error" hidden></p>' +
            '<label><span>Nova senha</span><input id="mNovaSenha" type="password" autocomplete="new-password" placeholder="nova senha" /></label>' +
            '<label><span>Confirmar nova senha</span><input id="mConfirmarSenha" type="password" autocomplete="new-password" placeholder="confirme a nova senha" /></label>' +
            '<p id="mSenhaError" class="form-error" hidden></p>' +
            '<p id="mSenhaSuccess" class="form-success" hidden></p>' +
            '</div>' +
            '<div class="modal-actions">' +
            '<button id="mSalvarSenhaBtn" class="primary">Alterar senha</button>' +
            '<button id="mCancelarSenhaBtn" class="secondary">Cancelar</button>' +
            '</div>'
        );
        var mq = function (id) { return m.card.querySelector('#' + id); };

        // Password toggles
        ['mSenhaAtual', 'mNovaSenha', 'mConfirmarSenha'].forEach(function (id) {
            var el = mq(id); if (el) addPasswordToggle(el);
        });

        // Limpa erro do campo senha atual ao digitar
        mq('mSenhaAtual').addEventListener('input', function() {
            mq('mSenhaAtual').classList.remove('input-error');
            mq('mSenhaAtualError').hidden = true;
        });

        mq('mCancelarSenhaBtn').addEventListener('click', function () { m.close(); });

        mq('mSalvarSenhaBtn').addEventListener('click', async function () {
            var errorEl        = mq('mSenhaError');
            var successEl      = mq('mSenhaSuccess');
            var senhaAtualEl   = mq('mSenhaAtual');
            var senhaAtualErr  = mq('mSenhaAtualError');
            errorEl.hidden = true;
            successEl.hidden = true;
            senhaAtualEl.classList.remove('input-error');
            senhaAtualErr.hidden = true;
            var senha_atual    = senhaAtualEl.value;
            var nova_senha     = mq('mNovaSenha').value;
            var confirmarSenha = mq('mConfirmarSenha').value;
            if (!senha_atual || !nova_senha || !confirmarSenha) {
                errorEl.textContent = 'Preencha todos os campos'; errorEl.hidden = false; return;
            }
            if (nova_senha !== confirmarSenha) {
                errorEl.textContent = 'Senhas não conferem'; errorEl.hidden = false; return;
            }
            mq('mSalvarSenhaBtn').disabled = true;
            try {
                var r = await api('/auth/profile', {
                    method: 'PUT',
                    body: { senha_atual: senha_atual, nova_senha: nova_senha, confirmarSenha: confirmarSenha }
                });
                if (!r.ok || !r.data.ok) {
                    var errMsg = r.data.error || 'Erro ao alterar';
                    if (errMsg === 'senha atual incorreta') {
                        senhaAtualEl.classList.add('input-error');
                        senhaAtualErr.textContent = 'Senha atual incorreta';
                        senhaAtualErr.hidden = false;
                    } else {
                        errorEl.textContent = errMsg; errorEl.hidden = false;
                    }
                    return;
                }
                if (r.data.token) await setPref(TOKEN_KEY, r.data.token);
                if (r.data.refreshToken) await setPref(REFRESH_KEY, r.data.refreshToken);
                successEl.textContent = 'Senha alterada! Outras sessões encerradas.';
                successEl.hidden = false;
                setTimeout(function () { m.close(); }, 1500);
            } catch (e) {
                errorEl.textContent = 'Falha de rede'; errorEl.hidden = false;
            } finally {
                var btn = mq('mSalvarSenhaBtn'); if (btn) btn.disabled = false;
            }
        });
    });

    // Theme toggle
    if (themeBtn) {
        themeBtn.addEventListener('click', async function () {
            var next = currentTheme() === 'dark' ? 'light' : 'dark';
            await applyTheme(next);
            themeBtn.textContent = next === 'light' ? 'Claro' : 'Escuro';
        });
    }


    // Relay info modal
    q('relayInfoBtn').addEventListener('click', function() {
        var m = showModal('Relay de Prompts',
            '<div class="modal-info">' +
                '<p>Envie prompts do celular diretamente para o <strong>Claude Code</strong> no seu PC sem precisar digitar no computador.</p>' +
                '<div class="modal-info-step"><span class="step-num">1</span><span>Habilite o <strong>Relay no app</strong> nesta tela.</span></div>' +
                '<div class="modal-info-step"><span class="step-num">2</span><span>Na extensão do VS Code, execute o comando <strong>Claude Notifier: Toggle Relay de Prompts</strong>.</span></div>' +
                '<div class="modal-info-step"><span class="step-num">3</span><span>Quando ambos estiverem ativos, use o campo <strong>Enviar para Claude</strong> na tela principal para mandar seu prompt.</span></div>' +
                '<p class="modal-info-note">O prompt é copiado para o clipboard e enviado ao terminal onde o Claude Code está rodando.</p>' +
            '</div>' +
            '<div class="modal-actions">' +
                '<button id="relayInfoCloseBtn" class="primary">Entendi</button>' +
            '</div>'
        );
        m.card.querySelector('#relayInfoCloseBtn').addEventListener('click', function() { m.close(); });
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
            r.data.tools.forEach(function (tool) {
                var li = document.createElement('li');
                li.className = 'allowed-tool-item';
                li.innerHTML = '<span>' + escapeHtml(tool) + '</span><button class="ghost">Remover</button>';
                li.querySelector('button').addEventListener('click', async function () {
                    var del = await api('/auth/allowed-tools/' + encodeURIComponent(tool), { method: 'DELETE' });
                    if (del.ok) loadAllowedTools();
                });
                list.appendChild(li);
            });
        } catch (e) { /* offline ok */ }
    }

    await loadAllowedTools();

    // Relay de prompts
    async function loadRelayStatus() {
        var btn = q('relayToggleBtn');
        var msg = q('relayStatusMsg');
        try {
            var r = await api('/relay/status');
            if (!r.ok || !r.data) return;
            var appEnabled = r.data.app_enabled;
            var extConnected = r.data.extension_connected;
            if (btn) btn.textContent = appEnabled ? 'Habilitado' : 'Desabilitado';
            if (msg) {
                if (appEnabled && extConnected) {
                    msg.textContent = 'Extensão conectada — pronto para enviar prompts';
                    msg.className = 'relay-status-msg relay-ready';
                } else if (appEnabled && !extConnected) {
                    msg.textContent = 'Aguardando extensão VS Code habilitar relay…';
                    msg.className = 'relay-status-msg relay-partial';
                } else {
                    msg.textContent = '';
                    msg.className = 'relay-status-msg';
                }
            }
        } catch (e) { /* offline ok */ }
    }

    var relayBtn = q('relayToggleBtn');
    if (relayBtn) {
        relayBtn.addEventListener('click', async function () {
            relayBtn.disabled = true;
            try {
                var status = await api('/relay/status');
                if (!status.ok) return;
                var res = await api('/relay/toggle', {
                    method: 'POST',
                    body: { enabled: !status.data.app_enabled }
                });
                if (res.ok) {
                    await loadRelayStatus();
                    window.dispatchEvent(new CustomEvent('relayConfigChanged'));
                }
            } catch (e) { /* offline ok */ } finally {
                relayBtn.disabled = false;
            }
        });
    }

    await loadRelayStatus();
}
