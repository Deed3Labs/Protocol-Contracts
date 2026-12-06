-- The waitlist's three rules (Kai, 2026-12-05; services/command/waitlist.ts and signupGate.ts).
--
-- Referrals: someone who joined with a share link counts for the sharer once they confirm their email
-- (or become a member), while they're still waiting or a member. Each moves the sharer up line_boost
-- places (5), for at most line_boost_cap referrals (10). A referral from the sharer's own network (the
-- same join IP, kept only as a keyed hash) doesn't count.
-- Invites: a member gets 5 when they finish onboarding, and 5 more for every 3 people who joined with
-- their codes and activated (a bank connected, a deposit, or a transaction of $5 or more).
-- The gate: signing up is invite-only where the environment turns it on (ONBOARDING_GATE=on). A new
-- member must be in a sent batch, hold a redeemed member invite, or be let in by name here.

-- When they clicked the link in their waitlist email. The link's token is derived from the row with a
-- server key (WAITLIST_SECRET), so nothing secret is stored here.
ALTER TABLE command.waitlist ADD COLUMN confirmed_at TIMESTAMPTZ;
-- The IP they joined from, as an HMAC under that key: enough to tell two joins came from one place,
-- never the address itself.
ALTER TABLE command.waitlist ADD COLUMN join_ip_hash TEXT;

-- 0088's defaults become Kai's, only where no one has changed them.
UPDATE command.settings SET value = '5' WHERE id = 'line_boost' AND value = '0';
UPDATE command.settings SET value = '5' WHERE id = 'invites_count' AND value = '0';
UPDATE command.settings SET value = '"Signup"' WHERE id = 'invites_unlock' AND value = '"Activation"';

INSERT INTO command.settings (id, value) VALUES
  ('line_boost_cap', '10'),
  ('invites_bonus', '5'),
  ('invites_bonus_every', '3'),
  ('signup_gate', '"Invite only"')
ON CONFLICT (id) DO NOTHING;

-- People let in without an invite, by the email they sign in with. Who let them in and why is the
-- action's audit row; this is what the gate reads.
CREATE TABLE command.signup_allow (
  email      TEXT PRIMARY KEY CHECK (email = lower(email)),
  why        TEXT NOT NULL DEFAULT '',
  person_id  UUID REFERENCES command.people (id),
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
