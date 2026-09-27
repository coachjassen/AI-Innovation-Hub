-- Durable recipient receipts for resumable admin reminder and survey batches.
-- Safe to run repeatedly on self-hosted PostgreSQL deployments.
--
-- Run before starting the updated API:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migrations/admin-email-campaigns.sql

BEGIN;

CREATE TABLE IF NOT EXISTS admin_email_campaigns (
  id SERIAL PRIMARY KEY,
  campaign_key TEXT NOT NULL,
  campaign_type TEXT NOT NULL,
  circle_id INTEGER NOT NULL REFERENCES circles(id) ON DELETE CASCADE,
  meeting_id INTEGER REFERENCES meetings(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS admin_email_campaigns_campaign_key_unique
  ON admin_email_campaigns (campaign_key);

CREATE TABLE IF NOT EXISTS admin_email_campaign_recipients (
  id SERIAL PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES admin_email_campaigns(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  attendee_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS admin_email_campaign_recipients_campaign_position_unique
  ON admin_email_campaign_recipients (campaign_id, position);

CREATE UNIQUE INDEX IF NOT EXISTS admin_email_campaign_recipients_campaign_attendee_unique
  ON admin_email_campaign_recipients (campaign_id, attendee_id);

COMMIT;