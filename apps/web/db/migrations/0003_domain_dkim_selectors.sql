-- SpaceY-OS Next.js BFF PostgreSQL 16 Migration (0003_domain_dkim_selectors.sql)
-- Adds multi-selector Easy DKIM support (up to 3 AWS SES tokens), removes the fake 's1'
-- default placeholder, and unifies new-domain default MAIL FROM subdomain to 'bounce'
-- without mutating existing domains' configured prefixes.

ALTER TABLE domains
  ADD COLUMN IF NOT EXISTS dkim_selectors JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE domains
  ALTER COLUMN dkim_selector SET DEFAULT '',
  ALTER COLUMN mail_from_subdomain SET DEFAULT 'bounce';

-- Lossless backfill: preserve existing real tokens (e.g. skotor.com's 32-char Easy DKIM token)
-- while skipping the historical fake 's1' placeholder on aws_ses_daily domains.
UPDATE domains
SET dkim_selectors = jsonb_build_array(LOWER(BTRIM(dkim_selector)))
WHERE jsonb_array_length(dkim_selectors) = 0
  AND BTRIM(dkim_selector) <> ''
  AND NOT (outbound_channel = 'aws_ses_daily' AND LOWER(BTRIM(dkim_selector)) = 's1');
