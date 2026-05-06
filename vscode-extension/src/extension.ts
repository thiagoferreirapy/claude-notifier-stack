import * as vscode from "vscode";
import { disable, enable, getSettingsPath, isEnabled, HookConfig } from "./settingsManager";

const CONFIG_NAMESPACE = "claudeNotifier";
const STATE_HOOK_TOKEN = "claudeNotifier.hookToken";
const STATE_USER_EMAIL = "claudeNotifier.userEmail";
const STATE_REFRESH_TOKEN = "claudeNotifier.refreshToken";
const STATE_ACCESS_TOKEN = "claudeNotifier.accessToken";

let statusBarItem: vscode.StatusBarItem | undefined;
let extensionContext: vscode.ExtensionContext;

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
    statusBarItem.text = on ? "$(bell) Claude Notifier: ON" : "$(bell-slash) Claude Notifier: OFF";
    const email = getUserEmail() || "?";
    statusBarItem.tooltip = on
        ? `Ativo (${email}) — clique para desligar`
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
        vscode.commands.registerCommand("claudeNotifier.setServerUrl", runSetServerUrl)
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration(CONFIG_NAMESPACE)) refreshStatusBar();
        })
    );
}

export function deactivate(): void {
    if (statusBarItem) {
        statusBarItem.dispose();
        statusBarItem = undefined;
    }
}
