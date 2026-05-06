// Lê/escreve ~/.claude/settings.json adicionando ou removendo os hooks do
// Claude Notifier. Cada bloco gerenciado é marcado com `_managedBy:
// "claude-notifier-vscode"` no objeto matcher (irmão de `matcher` e `hooks`)
// pra que a remoção seja idempotente e não toque hooks que o usuário criou.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SETTINGS_PATH = path.join(os.homedir(), ".claude", "settings.json");
const MANAGED_BY = "claude-notifier-vscode";

export type HookConfig = {
    serverUrl: string;
    hookToken: string;
    stopTimeout: number;
    preToolTimeout: number;
};

type HookHttpEntry = {
    type: "http";
    url: string;
    timeout: number;
};

type MatcherBlock = {
    matcher: string;
    hooks: HookHttpEntry[];
    _managedBy?: string;
};

type SettingsJson = {
    hooks?: Record<string, MatcherBlock[]>;
    [key: string]: unknown;
};

function readSettings(): SettingsJson {
    if (!fs.existsSync(SETTINGS_PATH)) return {};
    const raw = fs.readFileSync(SETTINGS_PATH, "utf8");
    if (!raw.trim()) return {};
    try {
        return JSON.parse(raw) as SettingsJson;
    } catch (err) {
        throw new Error(
            `settings.json inválido em ${SETTINGS_PATH}: ${(err as Error).message}`
        );
    }
}

function writeSettings(data: SettingsJson): void {
    const dir = path.dirname(SETTINGS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(data, null, 4) + "\n", "utf8");
}

function buildMatcherBlock(
    url: string,
    token: string,
    endpoint: "/claude-stopped" | "/claude-pretool",
    timeout: number
): MatcherBlock {
    const cleanUrl = url.replace(/\/+$/, "");
    return {
        matcher: "*",
        hooks: [
            {
                type: "http",
                url: `${cleanUrl}${endpoint}?token=${token}`,
                timeout
            }
        ],
        _managedBy: MANAGED_BY
    };
}

function stripManaged(blocks: MatcherBlock[] | undefined): MatcherBlock[] {
    if (!Array.isArray(blocks)) return [];
    return blocks.filter((b) => b && b._managedBy !== MANAGED_BY);
}

export function getSettingsPath(): string {
    return SETTINGS_PATH;
}

export function isEnabled(): boolean {
    let data: SettingsJson;
    try {
        data = readSettings();
    } catch {
        return false;
    }
    const hooks = data.hooks;
    if (!hooks) return false;
    const stop = stripManaged(hooks.Stop).length !== (hooks.Stop?.length ?? 0);
    const pre = stripManaged(hooks.PreToolUse).length !== (hooks.PreToolUse?.length ?? 0);
    return stop || pre;
}

export function enable(config: HookConfig): void {
    if (!config.serverUrl || !config.hookToken) {
        throw new Error("serverUrl e hookToken são obrigatórios.");
    }

    const data = readSettings();
    if (!data.hooks) data.hooks = {};

    const stopBlock = buildMatcherBlock(
        config.serverUrl,
        config.hookToken,
        "/claude-stopped",
        config.stopTimeout
    );
    const preBlock = buildMatcherBlock(
        config.serverUrl,
        config.hookToken,
        "/claude-pretool",
        config.preToolTimeout
    );

    data.hooks.Stop = [...stripManaged(data.hooks.Stop), stopBlock];
    data.hooks.PreToolUse = [...stripManaged(data.hooks.PreToolUse), preBlock];

    writeSettings(data);
}

export function disable(): void {
    let data: SettingsJson;
    try {
        data = readSettings();
    } catch {
        return;
    }
    if (!data.hooks) return;

    if (data.hooks.Stop) {
        const filtered = stripManaged(data.hooks.Stop);
        if (filtered.length === 0) delete data.hooks.Stop;
        else data.hooks.Stop = filtered;
    }
    if (data.hooks.PreToolUse) {
        const filtered = stripManaged(data.hooks.PreToolUse);
        if (filtered.length === 0) delete data.hooks.PreToolUse;
        else data.hooks.PreToolUse = filtered;
    }

    if (Object.keys(data.hooks).length === 0) delete data.hooks;

    writeSettings(data);
}
