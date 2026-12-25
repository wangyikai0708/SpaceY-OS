-- SpaceY-OS Next.js BFF PostgreSQL 16 Initial Schema (0001_init.sql)
-- Target database: spacey_bff (created by infra/stalwart/postgres/init/01-init-databases.sh)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Migration tracking
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Workspace singleton settings (default appearance & brand config)
CREATE TABLE IF NOT EXISTS workspace_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  appearance_config JSONB NOT NULL DEFAULT '{
    "mode": "light",
    "accent": "monochrome",
    "domainBadgeStyle": "mono_dot",
    "layout": "three_pane",
    "density": "comfortable",
    "radius": "soft_pill",
    "workspaceBrand": {
      "appName": "SpaceY Mail",
      "logoUrl": null,
      "loginSubtitle": "统一管理您的全部自有域名邮箱"
    }
  }'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO workspace_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 3. Workspace users (Owner / Admin / Member)
CREATE TABLE IF NOT EXISTS workspace_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_secret_encrypted TEXT,
  mfa_pending_secret_encrypted TEXT,
  mfa_recovery_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  appearance_override JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workspace_users_role ON workspace_users (role);

-- 4. Server-side HttpOnly sessions (supports pre-MFA and active states)
CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('mfa_pending', 'active')),
  csrf_token TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires_at ON user_sessions (expires_at);

-- 5. Multi-domain metadata & DNS health snapshots
CREATE TABLE IF NOT EXISTS domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  brand_name TEXT NOT NULL,
  badge_color TEXT NOT NULL DEFAULT 'violet',
  logo_url TEXT,
  notes TEXT NOT NULL DEFAULT '',
  default_quota_bytes BIGINT NOT NULL DEFAULT 2147483648,
  default_signature_html TEXT NOT NULL DEFAULT '',
  outbound_channel TEXT NOT NULL DEFAULT 'aws_ses_daily' CHECK (outbound_channel IN ('aws_ses_daily', 'resend_mvp')),
  dns_health TEXT NOT NULL DEFAULT 'red' CHECK (dns_health IN ('red', 'yellow', 'green')),
  sending_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  dkim_selector TEXT NOT NULL DEFAULT 's1',
  dkim_public_key TEXT NOT NULL DEFAULT '',
  mail_from_subdomain TEXT NOT NULL DEFAULT 'mail',
  expected_mx_hosts JSONB NOT NULL DEFAULT '["route1.mx.cloudflare.net", "route2.mx.cloudflare.net", "route3.mx.cloudflare.net"]'::jsonb,
  dns_records_snapshot JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_domains_dns_health ON domains (dns_health);

-- 6. Multi-domain mailboxes (mirrors Stalwart principals + Edge Spooler whitelist state)
CREATE TABLE IF NOT EXISTS mailboxes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id UUID NOT NULL REFERENCES domains(id) ON DELETE RESTRICT,
  local_part TEXT NOT NULL,
  address TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  quota_bytes BIGINT NOT NULL DEFAULT 2147483648,
  used_bytes BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended_reject', 'suspended_archive')),
  archive_forward_to TEXT,
  spooler_sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (spooler_sync_status IN ('synced', 'pending', 'failed')),
  spooler_last_error TEXT,
  spooler_synced_at TIMESTAMPTZ,
  daily_send_limit INTEGER NOT NULL DEFAULT 200,
  default_signature_html TEXT NOT NULL DEFAULT '',
  stalwart_principal_name TEXT NOT NULL UNIQUE,
  suspended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (domain_id, local_part)
);

CREATE INDEX IF NOT EXISTS idx_mailboxes_domain_id ON mailboxes (domain_id);
CREATE INDEX IF NOT EXISTS idx_mailboxes_status ON mailboxes (status);
CREATE INDEX IF NOT EXISTS idx_mailboxes_spooler_sync_status ON mailboxes (spooler_sync_status);

-- 7. Mailbox authorization bindings (which workspace_users can access which mailboxes in T7 Unified Inbox)
CREATE TABLE IF NOT EXISTS mailbox_bindings (
  mailbox_id UUID NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  can_send BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (mailbox_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_mailbox_bindings_user_id ON mailbox_bindings (user_id);

-- 8. Security & admin audit logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID REFERENCES workspace_users(id) ON DELETE SET NULL,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs (action);

-- 9. Suppression list (reserved for Phase 2/3 AWS SNS bounce & complaint webhook handling)
CREATE TABLE IF NOT EXISTS suppression_list (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  reason TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'manual')),
  source TEXT NOT NULL DEFAULT 'manual',
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
