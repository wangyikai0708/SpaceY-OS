-- SpaceY-OS Next.js BFF PostgreSQL 16 T7 Migration (0002_t7_mail.sql)
-- Adds trusted remote-image sender allowlist for Safe Mail Reading (T7 / EMAIL-11).

CREATE TABLE IF NOT EXISTS trusted_image_senders (
  user_id UUID NOT NULL REFERENCES workspace_users(id) ON DELETE CASCADE,
  sender_address TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, sender_address)
);

CREATE INDEX IF NOT EXISTS idx_trusted_image_senders_user_id
  ON trusted_image_senders (user_id);
