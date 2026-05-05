# Claude Notifier — App (Capacitor)

App em HTML/CSS/JS rodando dentro de Capacitor, com `@capacitor/local-notifications` pra disparar a notificação no aparelho e `EventSource` (SSE) pra receber os eventos do servidor.

## Pré-requisitos (Mac)

- Node 18+
- **Xcode** (App Store) — pra rodar no iOS
- **Android Studio** + JDK 17 — pra rodar no Android
- **CocoaPods**: `brew install cocoapods` (necessário pra iOS)

## Setup inicial

```bash
cd app
npm install
npx cap add ios
npx cap add android
npx cap sync
```

Os comandos `cap add ios/android` criam as pastas `ios/` e `android/` com os projetos nativos. O `cap sync` copia os arquivos do `www/` pra dentro deles e instala os plugins nativos.

## Rodar no aparelho

### iOS

```bash
npx cap open ios
```

Abre o Xcode. Selecione seu iPhone (precisa estar plugado e com modo dev ativado), e dê play.

> **Apple Developer ($99/ano)** ainda *não* é necessário pra rodar no seu próprio iPhone — Xcode permite "free provisioning" pra dev pessoal. Só vira obrigatório se for publicar na App Store ou usar push notification real (Fase 2).

### Android

```bash
npx cap open android
```

Abre o Android Studio. Plugue o Android com USB debugging, escolha-o e play.

Ou direto na linha de comando:

```bash
npx cap run android
```

## Como usar

1. Cole a URL do servidor (ex: `https://seu-servidor.com` ou tunnel do ngrok).
2. Cole o `APP_TOKEN`.
3. Toque **Conectar**.
4. Aceite a permissão de notificação.
5. Pronto. Enquanto o app estiver aberto, qualquer evento `Stop` do Claude Code vira uma notificação.

## ⚠️ Limitação da Fase 1

`@capacitor/local-notifications` só dispara notificações **enquanto o app está rodando**. Se você fechar o app, ou o sistema matar o processo (iOS é especialmente agressivo), você não recebe nada.

Pra "celular bloqueado no bolso, vibra quando termina", veja a Fase 2 abaixo.

## Fase 2 — Push real (FCM/APNs)

Quando estiver pronto:

```bash
npm uninstall @capacitor/local-notifications
npm install @capacitor/push-notifications
npx cap sync
```

E no servidor:

```bash
npm install firebase-admin
```

A lógica vira:
- App registra o `token` recebido do `PushNotifications.register()` no servidor (novo endpoint `POST /register`).
- Servidor passa a usar `firebase-admin.messaging().sendEachForMulticast()` em vez de fazer broadcast SSE.

Os IDs de evento, token de auth e formato do payload **não mudam** — você só troca a "última milha".

Setup nativo necessário pra Fase 2:
- **Firebase project** com app Android (`google-services.json` em `android/app/`) e app iOS (`GoogleService-Info.plist` em `ios/App/App/`).
- **Apple Developer Account** ($99/ano) + APNs auth key (`.p8`) carregada no Firebase Console.

## Estrutura

```
app/
├── package.json
├── capacitor.config.json
├── www/                  ← seu web app (vai dentro do WebView)
│   ├── index.html
│   ├── style.css
│   └── app.js
├── ios/                  ← gerado por `cap add ios` (não comitar conteúdo gerado todo, só relevante)
└── android/              ← gerado por `cap add android`
```

## Editando UI

Você edita `www/index.html`, `www/style.css`, `www/app.js` normalmente. Depois:

```bash
npx cap sync     # ou: npx cap copy   (mais rápido, só copia, não reinstala plugins)
```

E rode de novo. Tem hot reload via `npx cap run ios -l --external` se quiser, mas pra esse app simples não vale a pena.
