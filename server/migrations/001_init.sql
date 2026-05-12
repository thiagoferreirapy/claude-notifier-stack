-- Claude Notifier — schema inicial (Postgres / Supabase)
-- Rodar uma vez no Supabase SQL Editor:
--   Project → SQL Editor → cole tudo → Run.

CREATE TABLE IF NOT EXISTS usuarios (
    id BIGSERIAL PRIMARY KEY,
    nome TEXT NOT NULL,
    sobrenome TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    senha_hash TEXT NOT NULL,
    fcm_token TEXT,
    fcm_platform TEXT,
    fcm_updated_at TIMESTAMPTZ,
    hook_token TEXT,
    hook_token_updated_at TIMESTAMPTZ,
    token_version INTEGER NOT NULL DEFAULT 0,
    failed_login_count INTEGER NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    last_login_at TIMESTAMPTZ,
    relay_enabled_app BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_usuarios_fcm
    ON usuarios(fcm_token) WHERE fcm_token IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_usuarios_hook_token
    ON usuarios(hook_token) WHERE hook_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS allowed_tools (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(user_id, tool_name)
);

CREATE INDEX IF NOT EXISTS idx_allowed_tools_user ON allowed_tools(user_id);

CREATE TABLE IF NOT EXISTS refresh_tokens (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_hash ON refresh_tokens(token_hash);
