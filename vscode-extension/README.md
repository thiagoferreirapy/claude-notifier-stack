# Claude Notifier — VS Code Extension

Liga e desliga os hooks do Claude Notifier no `~/.claude/settings.json` com 1 clique na status bar.

## O que faz

Quando ativada, escreve dois blocos `matcher: "*"` no settings.json — um em `Stop`, outro em `PreToolUse` — apontando pro seu servidor. Quando desativada, remove **só esses dois blocos** (identificados pelo campo `_managedBy: "claude-notifier-vscode"`), mantendo qualquer outro hook que você tenha lá.

## Setup

```bash
cd vscode-extension
npm install
npm run compile
```

Pra rodar em modo dev:
1. Abre essa pasta no VS Code
2. Aperta `F5` → abre uma nova janela "Extension Development Host" com a extensão carregada

Pra instalar globalmente:
```bash
npx vsce package
code --install-extension claude-notifier-vscode-0.1.0.vsix
```

## Configurar

Primeira vez que clicar no toggle, vai pedir:
- **URL do servidor** — ex: `https://abc.ngrok-free.app` ou `http://localhost:3000`
- **HOOK_TOKEN** — o mesmo do `.env` do backend

Persiste em VS Code → Settings → Extensions → Claude Notifier (`claudeNotifier.*`).

Pra reconfigurar depois: `Cmd+Shift+P` → "Claude Notifier: Configure".

## Uso

Clica no item **Claude Notifier: ON/OFF** na status bar (canto inferior direito).

| Estado | Ícone | Ação ao clicar |
|---|---|---|
| OFF | `🔕` | Ativa: escreve hooks no settings.json |
| ON | `🔔` | Desativa: remove os hooks que a extensão criou |

## Como ele identifica "nossos hooks"

Cada bloco gerenciado tem um campo `_managedBy`:

```json
{
    "matcher": "*",
    "hooks": [
        { "type": "http", "url": "...", "timeout": 5 }
    ],
    "_managedBy": "claude-notifier-vscode"
}
```

Na hora de remover, a extensão filtra só blocos com esse marker — não toca em nada que você adicionou manualmente.

## Configurações disponíveis

| Setting | Default | Pra que serve |
|---|---|---|
| `claudeNotifier.serverUrl` | `""` | URL pública do servidor |
| `claudeNotifier.hookToken` | `""` | Token do hook (mesmo do .env do server) |
| `claudeNotifier.stopTimeout` | `5` | Timeout em segundos do hook Stop |
| `claudeNotifier.preToolTimeout` | `60` | Timeout em segundos do hook PreToolUse |

## Comandos

- `Claude Notifier: Toggle` — alterna ON/OFF
- `Claude Notifier: Enable` — força ON
- `Claude Notifier: Disable` — força OFF
- `Claude Notifier: Configure` — abre prompt pra URL + token
