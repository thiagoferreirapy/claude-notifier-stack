import { api, setPref, TOKEN_KEY, REFRESH_KEY, USER_KEY, addPasswordToggle } from '../lib.js';
import { navigate } from '../routes.js';

export async function render(container, params) {
    params = params || {};

    container.innerHTML =
        '<header>' +
            '<h1>Claude Notifier</h1>' +
            '<p class="tagline">Avisa quando o Claude termina de responder no seu computador.</p>' +
        '</header>' +
        '<section id="secLogin" class="card">' +
            '<h2>Entrar</h2>' +
            '<label><span>Email</span>' +
                '<input id="loginEmail" type="email" autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="seu@email.com" />' +
            '</label>' +
            '<label><span>Senha</span>' +
                '<input id="loginSenha" type="password" autocomplete="current-password" placeholder="sua senha" />' +
            '</label>' +
            '<p id="loginCredError" class="input-field-error" hidden></p>' +
            '<p id="loginError" class="form-error" hidden></p>' +
            '<div class="actions"><button id="loginBtn" class="primary">Entrar</button></div>' +
            '<p class="form-link">Não tem conta? <a href="#" id="goToRegister">Cadastre-se</a></p>' +
        '</section>' +
        '<section id="secRegister" class="card" hidden>' +
            '<h2>Cadastro</h2>' +
            '<label><span>Nome</span><input id="regNome" type="text" autocomplete="given-name" placeholder="João" /></label>' +
            '<label><span>Sobrenome</span><input id="regSobrenome" type="text" autocomplete="family-name" placeholder="Silva" /></label>' +
            '<label><span>Email</span>' +
                '<input id="regEmail" type="email" autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="seu@email.com" />' +
            '</label>' +
            '<label><span>Senha</span><input id="regSenha" type="password" autocomplete="new-password" placeholder="mínimo 8 caracteres" /></label>' +
            '<label><span>Confirmar senha</span><input id="regConfirmar" type="password" autocomplete="new-password" placeholder="repita a senha" /></label>' +
            '<p id="registerError" class="form-error" hidden></p>' +
            '<div class="actions"><button id="registerBtn" class="primary">Cadastrar</button></div>' +
            '<p class="form-link">Já tem conta? <a href="#" id="goToLogin">Entrar</a></p>' +
        '</section>';

    var q = function(id) { return container.querySelector('#' + id); };

    function showError(id, msg) {
        var el = q(id);
        if (!el) return;
        el.textContent = msg;
        el.hidden = false;
    }

    function showLogin() {
        q('secLogin').hidden = false;
        q('secRegister').hidden = true;
        q('loginError').hidden = true;
    }

    function showRegister() {
        q('secLogin').hidden = true;
        q('secRegister').hidden = false;
        q('registerError').hidden = true;
    }

    function clearLoginCredError() {
        q('loginEmail').classList.remove('input-error');
        q('loginSenha').classList.remove('input-error');
        q('loginCredError').hidden = true;
    }

    async function doLogin() {
        q('loginError').hidden = true;
        clearLoginCredError();
        var email = q('loginEmail').value.trim();
        var senha = q('loginSenha').value;
        if (!email || !senha) { showError('loginError', 'Preencha email e senha'); return; }
        q('loginBtn').disabled = true;
        try {
            var r = await api('/auth/login', { method: 'POST', body: { email: email, senha: senha }, auth: false });
            if (!r.ok || !r.data.ok) {
                if ((r.data.error || '').includes('credenciais')) {
                    q('loginEmail').classList.add('input-error');
                    q('loginSenha').classList.add('input-error');
                    q('loginCredError').textContent = 'Usuário ou senha incorretos';
                    q('loginCredError').hidden = false;
                } else {
                    showError('loginError', r.data.error || 'Erro ao logar');
                }
                return;
            }
            await setPref(TOKEN_KEY, r.data.token);
            if (r.data.refreshToken) await setPref(REFRESH_KEY, r.data.refreshToken);
            await setPref(USER_KEY, JSON.stringify(r.data.user));
            await navigate('home', { user: r.data.user });
        } catch(err) {
            console.error(err);
            showError('loginError', 'Falha de rede');
        } finally {
            var btn = q('loginBtn');
            if (btn) btn.disabled = false;
        }
    }

    async function doRegister() {
        q('registerError').hidden = true;
        var body = {
            nome: q('regNome').value.trim(),
            sobrenome: q('regSobrenome').value.trim(),
            email: q('regEmail').value.trim(),
            senha: q('regSenha').value,
            confirmarSenha: q('regConfirmar').value
        };
        q('registerBtn').disabled = true;
        try {
            var r = await api('/auth/register', { method: 'POST', body: body, auth: false });
            if (!r.ok || !r.data.ok) { showError('registerError', r.data.error || 'Erro no cadastro'); return; }
            var login = await api('/auth/login', {
                method: 'POST',
                body: { email: body.email, senha: body.senha },
                auth: false
            });
            if (!login.ok || !login.data.ok) { showLogin(); return; }
            await setPref(TOKEN_KEY, login.data.token);
            if (login.data.refreshToken) await setPref(REFRESH_KEY, login.data.refreshToken);
            await setPref(USER_KEY, JSON.stringify(login.data.user));
            await navigate('home', { user: login.data.user });
        } catch(err) {
            console.error(err);
            showError('registerError', 'Falha de rede');
        } finally {
            var btn = q('registerBtn');
            if (btn) btn.disabled = false;
        }
    }

    // Password toggles
    ['loginSenha', 'regSenha', 'regConfirmar'].forEach(function(id) {
        var el = q(id); if (el) addPasswordToggle(el);
    });

    q('loginBtn').addEventListener('click', doLogin);
    q('registerBtn').addEventListener('click', doRegister);

    q('goToRegister').addEventListener('click', function(e) { e.preventDefault(); showRegister(); });
    q('goToLogin').addEventListener('click', function(e) { e.preventDefault(); showLogin(); });

    ['loginEmail', 'loginSenha'].forEach(function(id) {
        q(id).addEventListener('keydown', function(e) { if (e.key === 'Enter') doLogin(); });
        q(id).addEventListener('input', clearLoginCredError);
    });
    ['regNome', 'regSobrenome', 'regEmail', 'regSenha', 'regConfirmar'].forEach(function(id) {
        q(id).addEventListener('keydown', function(e) { if (e.key === 'Enter') doRegister(); });
    });

    if (params.tab === 'register') showRegister();
}
