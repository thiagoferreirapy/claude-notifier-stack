import * as vscode from "vscode";
import * as os from "os";
import { disable, enable, getSettingsPath, isEnabled, HookConfig } from "./settingsManager";

const CONFIG_NAMESPACE = "claudeNotifier";
const STATE_HOOK_TOKEN = "claudeNotifier.hookToken";
const STATE_USER_EMAIL = "claudeNotifier.userEmail";
const STATE_REFRESH_TOKEN = "claudeNotifier.refreshToken";
const STATE_ACCESS_TOKEN = "claudeNotifier.accessToken";
const STATE_RELAY_ENABLED = "claudeNotifier.relayEnabled";
const STATE_RELAY_TARGET_TERMINAL = "claudeNotifier.relayTargetTerminal";

let statusBarItem: vscode.StatusBarItem | undefined;
let extensionContext: vscode.ExtensionContext;

// Relay reverso
let relayPollActive = false;
let relayAbortController: AbortController | null = null;

type LoginResponse = {
    ok?: boolean;
    error?: string;
    token?: string;
    refreshToken?: string;
    hookToken?: string | null;
    user?: { email: string };
};

type RefreshResponse = {
    ok?: boolean;
    error?: string;
    token?: string;
    refreshToken?: string;
};

type HookTokenResponse = {
    ok?: boolean;
    error?: string;
    hookToken?: string | null;
    rotated?: boolean;
};

function isRelayEnabled(): boolean {
    return !!extensionContext.globalState.get<boolean>(STATE_RELAY_ENABLED);
}

function getRelayTargetName(): string | undefined {
    return extensionContext.globalState.get<string>(STATE_RELAY_TARGET_TERMINAL);
}

// Identificador da janela: workspace + hostname, sanitizado e truncado.
// O app usa esse label pra escolher pra qual janela enviar o prompt.
function getRelayLabel(): string {
    const folders = vscode.workspace.workspaceFolders;
    const workspace = folders && folders.length > 0 ? folders[0].name : "no-workspace";
    const host = os.hostname();
    const raw = `${workspace}-${host}`;
    return raw.replace(/[^\w.-]/g, "_").slice(0, 80);
}

function handleRelayPrompt(text: string): void {
    const targetName = getRelayTargetName();
    let target: vscode.Terminal | undefined;
    if (targetName) {
        target = vscode.window.terminals.find((t) => t.name === targetName);
    }
    if (!target) {
        target = vscode.window.terminals.find((t) => /claude/i.test(t.name));
    }
    // Sem terminal Claude: ignora — outra janela do VS Code (que tenha) deve tratar.
    if (!target) return;
    target.show(true);
    // Separa paste do submit pra evitar que o Claude (TUI raw stdin) engula o
    // Enter junto com o texto. Manda só o texto primeiro, depois \r após 100ms.
    target.sendText(text, false);
    setTimeout(() => {
        try { target.sendText('\r', false); } catch { /* terminal fechou */ }
    }, 100);
    vscode.window.setStatusBarMessage(`[Relay] Prompt enviado para "${target.name}"`, 4000);
}

async function runSetRelayTarget(): Promise<void> {
    const terminals = vscode.window.terminals;
    if (terminals.length === 0) {
        vscode.window.showWarningMessage(
            "Nenhum terminal aberto. Abra o terminal do Claude antes de escolher."
        );
        return;
    }
    const current = getRelayTargetName();
    type Item = vscode.QuickPickItem & { value: string | null };
    const items: Item[] = [
        {
            label: "Auto (detecta terminal com 'claude' no nome)",
            description: !current ? "(atual)" : undefined,
            value: null,
            picked: !current
        }
    ];
    terminals.forEach((t) => {
        items.push({
            label: t.name,
            description: current === t.name ? "(atual)" : undefined,
            value: t.name,
            picked: current === t.name
        });
    });
    const choice = await vscode.window.showQuickPick(items, {
        placeHolder: "Escolha o terminal que vai receber prompts do celular",
        ignoreFocusOut: true
    });
    if (!choice) return;
    if (choice.value === null) {
        await extensionContext.globalState.update(STATE_RELAY_TARGET_TERMINAL, undefined);
        vscode.window.showInformationMessage("Relay: modo Auto.");
    } else {
        await extensionContext.globalState.update(STATE_RELAY_TARGET_TERMINAL, choice.value);
        vscode.window.showInformationMessage(`Relay direcionado para "${choice.value}".`);
    }
}

async function relayPollLoop(): Promise<void> {
    relayPollActive = true;
    const serverUrl = getServerUrl();
    if (!serverUrl) { relayPollActive = false; return; }

    while (relayPollActive && isRelayEnabled() && isLoggedIn()) {
        relayAbortController = new AbortController();
        // Server timeout is 30s; add 6s margin so we handle server-side timeout cleanly
        const timeoutId = setTimeout(() => relayAbortController?.abort(), 36_000);
        try {
            const jwt = extensionContext.globalState.get<string>(STATE_ACCESS_TOKEN) || "";
            const label = encodeURIComponent(getRelayLabel());
            const res = await fetch(`${serverUrl}/relay/poll?label=${label}`, {
                headers: { Authorization: `Bearer ${jwt}` },
                signal: relayAbortController.signal
            });
            clearTimeout(timeoutId);
            relayAbortController = null;

            if (res.status === 200) {
                const data = (await res.json()) as { type?: string; text?: string };
                if (data.type === "prompt" && data.text) handleRelayPrompt(data.text);
                // poll again immediately
            } else if (res.status === 204) {
                // server timeout — poll again immediately
            } else if (res.status === 401) {
                const fresh = await tryRefreshAccessToken();
                if (!fresh) { relayPollActive = false; break; }
                // retry immediately with new token
            } else if (res.status === 403) {
                // server rejected (should not happen in normal flow)
                console.warn("[claude-notifier] relay poll 403 — stopping");
                relayPollActive = false;
                break;
            } else {
                await new Promise((r) => setTimeout(r, 5000));
            }
        } catch (err: unknown) {
            clearTimeout(timeoutId);
            relayAbortController = null;
            if (!relayPollActive) break;
            const isAbort = err instanceof Error && err.name === "AbortError";
            if (!isAbort) await new Promise((r) => setTimeout(r, 5000));
            // AbortError: our manual abort or 36s timeout — continue
        }
    }

    relayPollActive = false;
    relayAbortController = null;
}

function startRelayPoll(): void {
    if (relayPollActive) return;
    if (!isLoggedIn() || !getServerUrl()) return;
    relayPollLoop().catch((err) => console.error("[claude-notifier] relay loop error:", err));
    refreshStatusBar();
}

function stopRelayPoll(notifyServer = true): void {
    relayPollActive = false;
    if (relayAbortController) { relayAbortController.abort(); relayAbortController = null; }
    if (notifyServer && isLoggedIn()) {
        // best-effort: fire and forget
        authedPost("/relay/toggle", { enabled: false }).catch(() => { /* offline ok */ });
    }
    refreshStatusBar();
}

async function runToggleRelay(): Promise<void> {
    if (!isLoggedIn()) {
        vscode.window.showWarningMessage("Faça login antes de usar o relay de prompts.");
        return;
    }
    const currentlyEnabled = isRelayEnabled();
    if (currentlyEnabled) {
        const confirm = await vscode.window.showWarningMessage(
            "Relay de prompts está ATIVO. Desativar?",
            "Desativar",
            "Cancelar"
        );
        if (confirm !== "Desativar") return;
        await extensionContext.globalState.update(STATE_RELAY_ENABLED, false);
        stopRelayPoll(true);
        vscode.window.showInformationMessage("Claude Notifier: Relay INATIVO.");
    } else {
        await extensionContext.globalState.update(STATE_RELAY_ENABLED, true);
        await authedPost("/relay/toggle", { enabled: true }).catch(() => { /* offline ok */ });
        startRelayPoll();
        vscode.window.showInformationMessage(
            "Claude Notifier: Relay ATIVO — aguardando prompts do celular."
        );
    }
    refreshStatusBar();
}

function getServerUrl(): string {
    const cfg = vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
    return (cfg.get<string>("serverUrl") || "").trim().replace(/\/+$/, "");
}

function getHookConfig(): HookConfig | null {
    const cfg = vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
    const serverUrl = getServerUrl();
    const hookToken = (extensionContext.globalState.get<string>(STATE_HOOK_TOKEN) || "").trim();
    if (!serverUrl || !hookToken) return null;
    return {
        serverUrl,
        hookToken,
        stopTimeout: cfg.get<number>("stopTimeout") ?? 5,
        preToolTimeout: cfg.get<number>("preToolTimeout") ?? 60
    };
}

function getUserEmail(): string | undefined {
    return extensionContext.globalState.get<string>(STATE_USER_EMAIL);
}

function isLoggedIn(): boolean {
    return !!extensionContext.globalState.get<string>(STATE_HOOK_TOKEN);
}

function refreshStatusBar(): void {
    if (!statusBarItem) return;
    const loggedIn = isLoggedIn();
    if (!loggedIn) {
        statusBarItem.text = "$(account) Claude Notifier: Login";
        statusBarItem.tooltip = "Clique para fazer login";
        statusBarItem.backgroundColor = undefined;
        statusBarItem.command = "claudeNotifier.login";
        return;
    }
    const on = isEnabled();
    const relay = isRelayEnabled();
    const relayIcon = relay ? " $(arrow-both)" : "";
    statusBarItem.text = on
        ? `$(bell) Claude Notifier: ON${relayIcon}`
        : `$(bell-slash) Claude Notifier: OFF`;
    const email = getUserEmail() || "?";
    const relayNote = relay ? " · Relay ativo" : "";
    statusBarItem.tooltip = on
        ? `Ativo (${email})${relayNote} — clique para desligar`
        : `Inativo (${email}) — clique para ligar`;
    statusBarItem.backgroundColor = on
        ? new vscode.ThemeColor("statusBarItem.prominentBackground")
        : undefined;
    statusBarItem.command = "claudeNotifier.toggle";
}

async function postJson<T>(url: string, body: unknown, jwt?: string): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (jwt) headers["Authorization"] = `Bearer ${jwt}`;
    const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
    });
    let data: T;
    try {
        data = (await res.json()) as T;
    } catch {
        data = {} as T;
    }
    return { status: res.status, data };
}

let refreshInFlight: Promise<string | null> | null = null;

async function tryRefreshAccessToken(): Promise<string | null> {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
        const refreshToken = extensionContext.globalState.get<string>(STATE_REFRESH_TOKEN);
        const serverUrl = getServerUrl();
        if (!refreshToken || !serverUrl) return null;
        try {
            const r = await postJson<RefreshResponse>(
                `${serverUrl}/auth/refresh`,
                { refreshToken }
            );
            if (r.status !== 200 || !r.data.ok || !r.data.token) {
                console.warn(`[claude-notifier] refresh failed: ${r.data.error || r.status}`);
                // limpa credenciais — força re-login
                await extensionContext.globalState.update(STATE_ACCESS_TOKEN, undefined);
                await extensionContext.globalState.update(STATE_REFRESH_TOKEN, undefined);
                return null;
            }
            await extensionContext.globalState.update(STATE_ACCESS_TOKEN, r.data.token);
            if (r.data.refreshToken) {
                await extensionContext.globalState.update(STATE_REFRESH_TOKEN, r.data.refreshToken);
            }
            return r.data.token;
        } catch (err) {
            console.error(`[claude-notifier] refresh error:`, err);
            return null;
        }
    })().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
}

async function authedPost<T>(path: string, body: unknown): Promise<{ status: number; data: T }> {
    const serverUrl = getServerUrl();
    if (!serverUrl) return { status: 0, data: {} as T };
    let jwt = extensionContext.globalState.get<string>(STATE_ACCESS_TOKEN);
    let r = await postJson<T>(`${serverUrl}${path}`, body, jwt);
    if (r.status === 401 && jwt) {
        const fresh = await tryRefreshAccessToken();
        if (fresh) {
            jwt = fresh;
            r = await postJson<T>(`${serverUrl}${path}`, body, jwt);
        }
    }
    return r;
}

async function ensureServerUrl(): Promise<string | undefined> {
    let url = getServerUrl();
    if (url) return url;

    url = (await vscode.window.showInputBox({
        prompt: "URL do servidor (ex: https://abc.ngrok-free.app)",
        ignoreFocusOut: true,
        validateInput: (v) => {
            const t = v.trim();
            if (!t) return "obrigatório";
            if (!/^https?:\/\//.test(t)) return "deve começar com http:// ou https://";
            return null;
        }
    })) || "";

    if (!url) return undefined;
    const cfg = vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
    await cfg.update("serverUrl", url.trim(), vscode.ConfigurationTarget.Global);
    return url.trim().replace(/\/+$/, "");
}

async function runSetServerUrl(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration(CONFIG_NAMESPACE);
    const url = await vscode.window.showInputBox({
        prompt: "URL do servidor",
        value: getServerUrl(),
        ignoreFocusOut: true,
        validateInput: (v) => {
            const t = v.trim();
            if (!t) return "obrigatório";
            if (!/^https?:\/\//.test(t)) return "deve começar com http:// ou https://";
            return null;
        }
    });
    if (url === undefined) return;
    await cfg.update("serverUrl", url.trim(), vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(`Server URL atualizada: ${url.trim()}`);
    refreshStatusBar();
}

async function runLogin(): Promise<void> {
    const serverUrl = await ensureServerUrl();
    if (!serverUrl) return;

    const email = await vscode.window.showInputBox({
        prompt: "Email",
        ignoreFocusOut: true,
        validateInput: (v) => (/^\S+@\S+\.\S+$/.test(v) ? null : "email inválido")
    });
    if (!email) return;

    const senha = await vscode.window.showInputBox({
        prompt: "Senha",
        password: true,
        ignoreFocusOut: true,
        validateInput: (v) => (v ? null : "obrigatório")
    });
    if (!senha) return;

    try {
        const { status, data } = await postJson<LoginResponse>(
            `${serverUrl}/auth/login`,
            { email: email.trim(), senha }
        );
        if (status !== 200 || !data.ok || !data.token) {
            vscode.window.showErrorMessage(`Login falhou: ${data.error || `HTTP ${status}`}`);
            return;
        }

        await extensionContext.globalState.update(STATE_ACCESS_TOKEN, data.token);
        if (data.refreshToken) {
            await extensionContext.globalState.update(STATE_REFRESH_TOKEN, data.refreshToken);
        }

        let hookToken = data.hookToken;
        if (!hookToken) {
            // Caso edge: usuário antigo sem hookToken — pede um via /auth/hook-token
            const ht = await postJson<HookTokenResponse>(
                `${serverUrl}/auth/hook-token`,
                {},
                data.token
            );
            if (ht.status !== 200 || !ht.data.ok || !ht.data.hookToken) {
                vscode.window.showErrorMessage(`Não consegui obter hook token: ${ht.data.error || ''}`);
                return;
            }
            hookToken = ht.data.hookToken;
        }

        await extensionContext.globalState.update(STATE_HOOK_TOKEN, hookToken);
        await extensionContext.globalState.update(STATE_USER_EMAIL, data.user?.email || email);
        refreshStatusBar();
        vscode.window.showInformationMessage(
            `Login OK como ${data.user?.email || email}. Clique no toggle pra ativar os hooks.`
        );
    } catch (err) {
        vscode.window.showErrorMessage(`Falha de rede: ${(err as Error).message}`);
    }
}

async function runLogout(): Promise<void> {
    if (relayPollActive) stopRelayPoll(false); // token about to be revoked, skip server call
    if (isEnabled()) {
        try { disable(); } catch { /* ignora */ }
    }
    // Best-effort: revoga o refresh token no servidor
    const serverUrl = getServerUrl();
    const refreshToken = extensionContext.globalState.get<string>(STATE_REFRESH_TOKEN);
    if (serverUrl && refreshToken) {
        try { await postJson(`${serverUrl}/auth/logout`, { refreshToken }); } catch { /* offline ok */ }
    }
    await extensionContext.globalState.update(STATE_HOOK_TOKEN, undefined);
    await extensionContext.globalState.update(STATE_USER_EMAIL, undefined);
    await extensionContext.globalState.update(STATE_ACCESS_TOKEN, undefined);
    await extensionContext.globalState.update(STATE_REFRESH_TOKEN, undefined);
    refreshStatusBar();
    vscode.window.showInformationMessage("Claude Notifier: logout feito (hooks removidos).");
}

async function runRotateToken(): Promise<void> {
    if (!isLoggedIn()) {
        vscode.window.showWarningMessage("Faça login antes de rotacionar o token.");
        return;
    }
    const confirm = await vscode.window.showWarningMessage(
        "Rotacionar invalida o hook_token atual. Continuar?",
        "Rotacionar",
        "Cancelar"
    );
    if (confirm !== "Rotacionar") return;

    const r = await authedPost<HookTokenResponse>("/auth/hook-token", { rotate: true });
    if (r.status !== 200 || !r.data.ok || !r.data.hookToken) {
        vscode.window.showErrorMessage(`Rotação falhou: ${r.data.error || `HTTP ${r.status}`} — tente login.`);
        return;
    }
    await extensionContext.globalState.update(STATE_HOOK_TOKEN, r.data.hookToken);

    // Reescreve hooks no settings.json com o token novo (se já estavam ativos)
    if (isEnabled()) {
        const config = getHookConfig();
        if (config) {
            try { enable(config); } catch (err) {
                vscode.window.showWarningMessage(`Hook token rotacionado mas falha ao reescrever settings.json: ${(err as Error).message}`);
            }
        }
    }
    refreshStatusBar();
    vscode.window.showInformationMessage("Hook token rotacionado.");
}

async function runEnable(): Promise<void> {
    if (!isLoggedIn()) {
        const action = await vscode.window.showWarningMessage(
            "Faça login antes de ativar.",
            "Login agora"
        );
        if (action === "Login agora") await runLogin();
        return;
    }
    const config = getHookConfig();
    if (!config) {
        vscode.window.showErrorMessage("Configuração incompleta — defina a URL do servidor.");
        return;
    }
    try {
        enable(config);
        refreshStatusBar();
        vscode.window.showInformationMessage(`Claude Notifier ativado. Hooks gravados em ${getSettingsPath()}.`);
    } catch (err) {
        vscode.window.showErrorMessage(`Falha ao ativar: ${(err as Error).message}`);
    }
}

function runDisable(): void {
    try {
        disable();
        refreshStatusBar();
        vscode.window.showInformationMessage("Claude Notifier desativado.");
    } catch (err) {
        vscode.window.showErrorMessage(`Falha ao desativar: ${(err as Error).message}`);
    }
}

async function runToggle(): Promise<void> {
    if (!isLoggedIn()) {
        await runLogin();
        return;
    }
    if (isEnabled()) runDisable();
    else await runEnable();
}

async function verifySessionOnStartup(): Promise<void> {
    if (!isLoggedIn()) return;
    const serverUrl = getServerUrl();
    if (!serverUrl) return;

    const refreshToken = extensionContext.globalState.get<string>(STATE_REFRESH_TOKEN);
    if (!refreshToken) {
        await clearSession();
        promptReLogin();
        return;
    }

    try {
        const r = await postJson<RefreshResponse>(`${serverUrl}/auth/refresh`, { refreshToken });
        if (r.status === 401 || r.status === 400 || r.status === 403 || !r.data.ok) {
            if (relayPollActive) stopRelayPoll(false);
            await clearSession();
            promptReLogin();
        } else if (r.status === 200 && r.data.ok && r.data.token) {
            await extensionContext.globalState.update(STATE_ACCESS_TOKEN, r.data.token);
            if (r.data.refreshToken) {
                await extensionContext.globalState.update(STATE_REFRESH_TOKEN, r.data.refreshToken);
            }
        }
        // qualquer outro status (500 etc.) mantém credenciais — pode ser problema temporário
    } catch {
        // erro de rede — mantém credenciais, servidor pode estar offline
    }
}

async function clearSession(): Promise<void> {
    await extensionContext.globalState.update(STATE_ACCESS_TOKEN, undefined);
    await extensionContext.globalState.update(STATE_REFRESH_TOKEN, undefined);
    await extensionContext.globalState.update(STATE_HOOK_TOKEN, undefined);
    await extensionContext.globalState.update(STATE_USER_EMAIL, undefined);
    refreshStatusBar();
}

function promptReLogin(): void {
    vscode.window.showWarningMessage(
        "Claude Notifier: sessão expirada — faça login novamente.",
        "Login"
    ).then((action) => { if (action === "Login") runLogin(); });
}

export function activate(context: vscode.ExtensionContext): void {
    extensionContext = context;

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    refreshStatusBar();
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);

    context.subscriptions.push(
        vscode.commands.registerCommand("claudeNotifier.toggle", runToggle),
        vscode.commands.registerCommand("claudeNotifier.enable", runEnable),
        vscode.commands.registerCommand("claudeNotifier.disable", runDisable),
        vscode.commands.registerCommand("claudeNotifier.login", runLogin),
        vscode.commands.registerCommand("claudeNotifier.logout", runLogout),
        vscode.commands.registerCommand("claudeNotifier.rotateToken", runRotateToken),
        vscode.commands.registerCommand("claudeNotifier.setServerUrl", runSetServerUrl),
        vscode.commands.registerCommand("claudeNotifier.toggleRelay", runToggleRelay),
        vscode.commands.registerCommand("claudeNotifier.setRelayTarget", runSetRelayTarget)
    );

    // Verifica sessão ao iniciar e reconecta relay se tudo ok
    verifySessionOnStartup().then(() => {
        if (isRelayEnabled() && isLoggedIn()) {
            startRelayPoll();
        }
    });

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration(CONFIG_NAMESPACE)) refreshStatusBar();
        })
    );
}

export function deactivate(): void {
    if (relayPollActive) stopRelayPoll(false);
    if (statusBarItem) {
        statusBarItem.dispose();
        statusBarItem = undefined;
    }
}
