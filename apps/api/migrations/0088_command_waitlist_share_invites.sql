-- The waitlist for useclear.org (PROMPT-api-waitlist.md): a place in line with a share link, referrals
-- that can move someone up, member invites that skip the line, and the emails each one sends.

-- A short code from the invite codes' alphabet (no 0/O, 1/I/L): a waitlist row's share link,
-- useclear.org/w/<code>. Random, so it says nothing about the row; the UNIQUE below catches a repeat.
CREATE FUNCTION command.new_share_code() RETURNS TEXT LANGUAGE sql VOLATILE AS $$
  SELECT string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '')
    FROM generate_series(1, 8)
$$;

ALTER TABLE command.waitlist ADD COLUMN share_code TEXT;
UPDATE command.waitlist SET share_code = command.new_share_code() WHERE share_code IS NULL;
ALTER TABLE command.waitlist ALTER COLUMN share_code SET DEFAULT command.new_share_code();
ALTER TABLE command.waitlist ALTER COLUMN share_code SET NOT NULL;
ALTER TABLE command.waitlist ADD CONSTRAINT waitlist_share_code_key UNIQUE (share_code);

-- Who they joined through (the row whose share link they used), and the campaign they came from.
ALTER TABLE command.waitlist ADD COLUMN referred_by INTEGER REFERENCES command.waitlist (id);
ALTER TABLE command.waitlist ADD COLUMN utm_source TEXT;
ALTER TABLE command.waitlist ADD COLUMN utm_medium TEXT;
ALTER TABLE command.waitlist ADD COLUMN utm_campaign TEXT;
-- When the member app's onboarding sent back this row's code: they became a member. A referral
-- counts while the person is still waiting or once they've become a member.
ALTER TABLE command.waitlist ADD COLUMN became_member_at TIMESTAMPTZ;
CREATE INDEX waitlist_referred_by ON command.waitlist (referred_by) WHERE referred_by IS NOT NULL;

-- Where they came from: the co-op's form (website), a poster, the Clear Money site (money), someone's
-- share link (share), a paid ad (ad: utm_medium cpc, paid…, as Growth's campaignType reads it), or a
-- member's invite (invite).
ALTER TABLE command.waitlist DROP CONSTRAINT waitlist_source_check;
ALTER TABLE command.waitlist ADD CONSTRAINT waitlist_source_check CHECK (source IN ('website', 'poster', 'money', 'share', 'ad', 'invite'));

-- A batch still gives a code with its number. A member's invite gives a code without a batch: that
-- person skipped the line, so they aren't waiting either. Waiting is now no batch and no code.
ALTER TABLE command.waitlist DROP CONSTRAINT waitlist_invited;
ALTER TABLE command.waitlist ADD CONSTRAINT waitlist_invited CHECK ((batch IS NULL OR invite_code IS NOT NULL) AND (invite_code IS NULL) = (invited_at IS NULL));
DROP INDEX command.waitlist_waiting;
CREATE INDEX waitlist_waiting ON command.waitlist (joined_at) WHERE batch IS NULL AND invite_code IS NULL;

-- A member's invites ("skip the line"): single-use codes, shared as useclear.org/i/<code>. The
-- member is the API's members.id (in the main database, which may be another database: no FK).
CREATE TABLE command.member_invites (
  id              INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code            TEXT NOT NULL UNIQUE,
  member_id       INTEGER NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  redeemed_at     TIMESTAMPTZ,
  redeemed_email  TEXT CHECK (redeemed_email = lower(redeemed_email)),
  waitlist_id     INTEGER REFERENCES command.waitlist (id),
  -- what the redeeming request came from, for the invite-chain flags (never shown, only counted)
  redeemed_ip     TEXT,
  redeemed_device TEXT,
  -- the invitee activated (direct deposit or first clearing): the hook a reward will hang on
  activated_at    TIMESTAMPTZ,
  CONSTRAINT member_invite_redeemed CHECK ((redeemed_at IS NULL) = (redeemed_email IS NULL) AND (redeemed_at IS NULL) = (waitlist_id IS NULL))
);
CREATE INDEX member_invites_member ON command.member_invites (member_id);

-- Other things two invitees can share, noted by the app as it learns them (an address, a bank
-- account), kept only as hashes, so a chain can be flagged without storing the values again.
CREATE TABLE command.invite_signals (
  invite_id  INTEGER NOT NULL REFERENCES command.member_invites (id),
  kind       TEXT NOT NULL CHECK (kind IN ('address', 'bank', 'device')),
  value_hash TEXT NOT NULL,
  noted_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (invite_id, kind, value_hash)
);

-- A member who activated: what unlocks their invites when the allowance says "at activation".
CREATE TABLE command.member_activations (
  member_id    INTEGER PRIMARY KEY,
  activated_at TIMESTAMPTZ NOT NULL,
  how          TEXT NOT NULL DEFAULT ''
);

-- The waitlist's emails other than a batch's invite: a new place in line, a reminder of one (at most
-- once a day an address), and an invite redeemed. Sent by the invites job, retried like the invites.
CREATE TABLE command.waitlist_mail (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('waitlisted', 'waiting', 'invited')),
  email       TEXT NOT NULL CHECK (email = lower(email)),
  waitlist_id INTEGER REFERENCES command.waitlist (id),
  -- what the email says that the row doesn't: an invite code
  code        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  state       TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sent', 'failed')),
  tries       INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  sent_at     TIMESTAMPTZ
);
CREATE INDEX waitlist_mail_due ON command.waitlist_mail (created_at) WHERE state <> 'sent';
CREATE INDEX waitlist_mail_throttle ON command.waitlist_mail (email, kind, created_at);

-- The settings these read (services/command/settings.ts). Each starts where nothing changes:
-- referrals move no one, and members have no invites, until someone (and a second person) sets them.
INSERT INTO command.settings (id, value) VALUES
  ('line_boost', '0'),
  ('invites_count', '0'),
  ('invites_unlock', '"Activation"');
