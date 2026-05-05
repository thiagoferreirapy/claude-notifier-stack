# Claude Notifier Stack

Recebe avisos no celular quando o Claude Code termina de responder no seu computador.

```
Claude Code (Stop hook)
        │ HTTPS POST
        ▼
   Servidor Node/Express
        │ SSE broadcast
        ▼
   App Capacitor (iOS/Android)
        │ LocalNotifications.schedule()
        ▼
   Notificação no celular
```

## Componentes

- **`server/`** — Express com dois endpoints: `POST /claude-stopped` (recebe o hook do Claude Code) e `GET /events` (SSE stream que o app escuta).
- **`app/`** — App Capacitor em HTML/CSS/JS vanilla com `@capacitor/local-notifications`.

## Caminho rápido (~30 min)

1. **Servidor:**
   ```bash
   cd server
   npm install
   HOOK_TOKEN="$(node -e 'console.log(require(\"crypto\").randomBytes(24).toString(\"hex\"))')" \
   APP_TOKEN="$(node -e 'console.log(require(\"crypto\").randomBytes(24).toString(\"hex\"))')" \
   npm start
   ```
   Anote os tokens que apareceram.

2. **Tunnel pra expor o localhost** (em outro terminal):
   ```bash
   # ngrok (cadastre-se grátis em ngrok.com)
   ngrok http 3000
   # vai te dar um https://xxxxx.ngrok-free.app
   ```

3. **Hook no Claude Code** — edite `~/.claude/settings.json`:
   ```json
   {
     "hooks": {
       "Stop": [
         {
           "matcher": "*",
           "hooks": [
             {
               "type": "http",
               "url": "https://xxxxx.ngrok-free.app/claude-stopped?token=SEU_HOOK_TOKEN",
               "timeout": 5
             }
           ]
         }
       ]
     }
   }
   ```

4. **App:**
   ```bash
   cd app
   npm install
   npx cap add ios
   npx cap add android
   npx cap sync
   npx cap open ios   # ou: npx cap open android
   ```
   Build no aparelho via Xcode/Android Studio. No app:
   - URL: `https://xxxxx.ngrok-free.app`
   - Token: seu `APP_TOKEN`
   - Toca em **Conectar**

5. Manda qualquer prompt no `claude` no terminal. Quando ele terminar, o celular notifica. 🎉

## Roadmap

| Fase | Status | Entrega |
|---|---|---|
| **1. SSE + LocalNotifications** | ✅ aqui | Funciona com app aberto |
| **2. Push real (FCM/APNs)** | ⏳ depois | Funciona com app fechado/celular bloqueado |
| **3. Multi-device + histórico** | 💡 ideia | Servidor guarda histórico, app mostra timeline |
| **4. Filtros** | 💡 ideia | "Só me avisa se demorou mais de 30s" |

## Segurança

- Servidor usa **dois tokens separados** (`HOOK_TOKEN` e `APP_TOKEN`). Se vazar um, o outro continua firme.
- Tokens vão como query string — pra produção use HTTPS (todo serviço de hosting moderno tem).
- Servidor não loga nem armazena conteúdo de conversas — só o `cwd` e o `reason` que vêm no payload do hook.

## Por que SSE em vez de WebSocket?

- SSE é HTTP normal — passa por proxies, CDNs, tunnels (ngrok, Cloudflare) sem config extra.
- `EventSource` no WebView reconecta sozinho se a conexão cair.
- Comunicação só servidor→cliente — que é exatamente o que precisamos.
- WebSocket seria overkill aqui.
# claude-notifier-stack
