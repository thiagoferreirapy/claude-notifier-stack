Claude Notifier — resumo do projeto
O que é
Um sistema que te avisa no celular quando o Claude Code termina de responder no seu computador. Útil pra quando você dá uma tarefa longa (refactor, geração de código grande, pesquisa) e quer poder sair do PC sem ficar checando se já acabou.
Como funciona (cadeia completa)
Claude Code termina de responder
        │
        │ Stop hook → POST HTTP
        ▼
   Servidor Node/Express
        │ broadcast via SSE
        ▼
   App Capacitor (Android/iOS)
        │ LocalNotifications.schedule()
        ▼
   Notificação no celular 🔔
O que foi construído
Servidor (server/) — Node + Express, ~120 linhas. Dois endpoints: POST /claude-stopped recebe o hook do Claude Code, GET /events é um stream SSE que o app escuta. Cada um com seu token de auth próprio. Já testado e funcionando — o broadcast entrega em ~50ms.
App (app/) — Capacitor com HTML/CSS/JS vanilla (sem framework), tema dark clean, mobile-first. Tela única com config (URL + token), status de conexão, e log dos últimos eventos. Usa EventSource pra escutar o servidor e @capacitor/local-notifications pra disparar a notificação. Persiste credenciais no storage nativo via @capacitor/preferences.
Documentação — README na raiz com visão geral e roadmap, README em cada subpasta com setup específico (incluindo o passo a passo do hook do Claude Code e do build Capacitor no Mac).
Decisões de arquitetura que importam

SSE em vez de WebSocket — passa por qualquer proxy/tunnel (ngrok, Cloudflare) sem config, e o EventSource reconecta sozinho.
Dois tokens de auth separados (HOOK_TOKEN ≠ APP_TOKEN) — vazar um não compromete o outro.
Sem extensão VS Code no meio — o hook posta direto no servidor. Uma peça a menos pra dar pau.
Sem framework no app — vanilla, alinhado com seu estilo.
Stack preparado pra evolução — quando você quiser trocar Fase 1 por push real, mexe só na "última milha"; arquitetura, tokens e payload ficam iguais.

Trajetória das decisões
A gente passou por três versões antes de chegar no stack final:

Comecei montando uma extensão VS Code que recebia o hook localmente — fiz e funcionou, mas você quis ir além e mandar pro celular.
Você sugeriu servidor web + app, e eu comecei com Expo (React Native) — mais fácil de configurar, mas é React Native (TSX).
Você corrigiu pra Capacitor, que faz mais sentido com seu background de HTML/CSS/JS. E pediu pra usar local notifications agora e deixar Firebase pra depois — o que dá pra fazer com SSE no meio enquanto o app estiver aberto.

Estado atual
Fase 1 — pronta e testada: SSE + LocalNotifications. Funciona end-to-end enquanto o app estiver aberto no celular.
Fase 2 — roadmap documentado: trocar SSE por @capacitor/push-notifications + Firebase Admin SDK. Aí passa a funcionar com app fechado / celular bloqueado no bolso. Requer Firebase project, e pra iOS, conta Apple Developer ($99/ano).
Próximo passo prático
Rodar no Android primeiro (passo a passo já documentado na conversa anterior): instalar Android Studio, configurar ANDROID_HOME, habilitar USB debugging, subir o servidor, expor com ngrok, configurar o hook em ~/.claude/settings.json, e npx cap run android. Primeiro build do Gradle leva 5-15 min, depois fica rápido.
Quando isso tá rodando e você curtir o produto, aí faz sentido investir tempo no Firebase pra Fase 2.