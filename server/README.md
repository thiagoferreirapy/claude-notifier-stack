# Claude Notifier — Server

Servidor Node/Express que recebe o hook `Stop` do Claude Code e faz broadcast pra todos os apps Capacitor conectados via SSE.

## Rodar local

```bash
npm install
cp .env.example .env
# edite .env e preencha HOOK_TOKEN e APP_TOKEN
npm start
```

`npm start` carrega o `.env` automaticamente via `node --env-file` (Node 20+).
Roda em `http://localhost:3000`.

## Variáveis de ambiente

| Var | Default | Pra que serve |
|---|---|---|
| `PORT` | `3000` | Porta HTTP |
| `HOOK_TOKEN` | `troca-este-do-hook` | Auth do endpoint `/claude-stopped` (o Claude Code passa via query) |
| `APP_TOKEN` | `troca-este-do-app` | Auth do endpoint `/events` (o app Capacitor passa via query) |

**Use tokens diferentes** — assim, se o `settings.json` do Claude Code vazar, ninguém consegue se passar pelo seu app, e vice-versa. Gere com:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

## Configurar o hook do Claude Code

Edite `~/.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "http",
            "url": "https://SEU_SERVIDOR.com/claude-stopped?token=SEU_HOOK_TOKEN",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

Pra testar antes de deployar, use [ngrok](https://ngrok.com) ou [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) pra expor o `localhost:3000`.

## Testar o hook manualmente

```bash
curl -X POST "http://localhost:3000/claude-stopped?token=seu-token-do-hook" \
  -H "Content-Type: application/json" \
  -d '{"stop_hook_reason":"end_turn","cwd":"/Users/joao/projetos/teste"}'
```

Se houver app conectado, ele vai disparar a notificação local.

## Deploy

Funciona em qualquer host Node:
- **Fly.io** — grátis no tier free, simples
- **Railway** — deploy via Git, $5/mês
- **VPS qualquer** (Hetzner, DigitalOcean) com `pm2` ou systemd
- **Cloudflare Workers** — *não funciona* aqui porque SSE com long-lived connections não é o forte deles
