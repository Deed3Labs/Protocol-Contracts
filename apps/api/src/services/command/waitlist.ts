import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DAY } from '@clear/command-types';
import type { Db, Queryable } from '../../db/db.js';
import { memberAppUrl } from '../memberAppUrl.js';
import { campaignType } from './siteFeed.js';

/*
 * The waitlist and batches (docs/command-center-plan.md, question 10b; Phase 7b).
 *
 *   join    the site's join form posts here (clearpath-website, NEXT_PUBLIC_JOIN_ENDPOINT). "I want to
 *           join" is a place on the waitlist; the other three answers are kept as form submissions.
 *   batch   proposed and approved by two people: the next people waiting each get an invite code and
 *           an email. The code rides in the invite link, and the member app sends it back at
 *           onboarding, so a sign-up is matched to its invite (Kai, 2026-10-24: tracked, not gated).
 *   send    a job emails what a batch queued, after the approval and outside it, retrying a failure.
 *
 * useclear.org (migration 0088, PROMPT-api-waitlist.md) adds, for the Clear Money site's join:
 *   line    a place in line, with a share link (useclear.org/w/<code>). Someone who joins with it is a
 *           referral. Once they confirm their email (the link in their waitlist email) or become a
 *           member, while still waiting or a member, each moves the sharer up `line_boost` places (5),
 *           for at most `line_boost_cap` referrals (10). One from the sharer's own join IP doesn't count
 *           (migration 0089). Batches take people in this order by default.
 *   invite  a member's single-use code (useclear.org/i/<code>) skips the line: joining with it emails
 *           the app link at once. A batch's code entered on the site sends its email again.
 *   mail    the site's emails (a new place, a reminder at most once a day an address, an invite),
 *           queued here and sent by the invites job, so the join answers fast and a failure retries.
 */

// ── Where a ZIP is ──────────────────────────────────────────────────────────

/** The Inland Empire's ZIPs, by city: enough for the waitlist's cities. Anything else shows as its ZIP. */
const ZIPS: Record<string, string[]> = {
  Redlands: ['92373', '92374', '92375'],
  'San Bernardino': ['92401', '92402', '92403', '92404', '92405', '92406', '92407', '92408', '92410', '92411', '92415', '92427'],
  Riverside: ['92501', '92502', '92503', '92504', '92505', '92506', '92507', '92508', '92509', '92521'],
  Highland: ['92346'],
  'Loma Linda': ['92354'],
  Yucaipa: ['92399'],
  Mentone: ['92359'],
  Colton: ['92324'],
  'Grand Terrace': ['92313'],
  Fontana: ['92334', '92335', '92336', '92337'],
  Rialto: ['92376', '92377'],
  'Moreno Valley': ['92551', '92552', '92553', '92554', '92555', '92556', '92557'],
  Ontario: ['91761', '91762', '91764'],
  'Rancho Cucamonga': ['91701', '91729', '91730', '91737', '91739'],
  Upland: ['91784', '91786'],
  Chino: ['91708', '91710'],
  Corona: ['92877', '92878', '92879', '92880', '92881', '92882', '92883'],
};
const CITY_OF = new Map(Object.entries(ZIPS).flatMap(([city, zips]) => zips.map((z) => [z, city] as const)));
export const cityOfZip = (zip: string) => (zip ? (CITY_OF.get(zip.slice(0, 5)) ?? `ZIP ${zip.slice(0, 5)}`) : '');

// ── Joining ─────────────────────────────────────────────────────────────────

export type JoinAs = 'member' | 'shop' | 'land' | 'work';
const FORM: Record<JoinAs, string> = { member: 'Waitlist', shop: 'Shop enquiry', land: 'Land offer', work: 'Work with us' };

/** Which site the join came from: the co-op's form (website) or the Clear Money site (money). */
export type JoinSite = 'website' | 'money';

export interface Join {
  as: JoinAs;
  /** Required on the co-op's form; the Clear Money site asks only for an email. */
  name?: string;
  email: string;
  zip?: string;
  note?: string;
  poster?: string;
  /** The rest of what that answer asks (a shop's business and industry, a land offer's property). */
  details?: Record<string, string>;
  source?: JoinSite;
  /** An invite code: a member's (skip the line) or a batch's. */
  invite?: string;
  /** The share code of the link they came through. */
  ref?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  /** Where the request came from, kept on a redeemed member invite for the chain flags. */
  ip?: string;
  device?: string;
}

/** What a join came to, for the route's answer. Never the place or link of someone already waiting. */
export type JoinResult =
  | { status: 'waitlisted'; position: number; link: string; id: number }
  | { status: 'waiting' }
  | { status: 'invited' }
  | { status: 'invite_invalid' }
  /** A shop, land or work answer: kept as a form submission, not a place in line. */
  | { status: 'kept' };

/** Where a share link and a member's invite open: the Clear Money site (COMMAND_SHARE_URL to change it). */
const siteBase = (env: Record<string, string | undefined> = process.env) => (env.COMMAND_SHARE_URL || 'https://useclear.org').replace(/\/+$/, '');
export const shareLink = (code: string, env: Record<string, string | undefined> = process.env) => `${siteBase(env)}/w/${encodeURIComponent(code)}`;
export const memberInviteLink = (code: string, env: Record<string, string | undefined> = process.env) => `${siteBase(env)}/i/${encodeURIComponent(code)}`;

// ── The waitlist's key: confirm links and join IPs (migration 0089) ──────────

let processKey: string | null = null;
/**
 * The key confirm links are signed with and join IPs are hashed under: WAITLIST_SECRET, else the
 * rewards token secret every deployed API already has. Without either (a laptop, a test) a key for this
 * process alone, so links and IP hashes don't outlive a restart.
 */
function waitlistKey(env: Record<string, string | undefined> = process.env): string {
  const set = (env.WAITLIST_SECRET || env.REWARDS_TOKEN_SECRET || '').trim();
  if (set) return set;
  if (env.NODE_ENV === 'production' && !processKey) console.error('[waitlist] WAITLIST_SECRET and REWARDS_TOKEN_SECRET are unset: confirm links won’t survive a restart');
  return (processKey ??= randomBytes(32).toString('hex'));
}
const mac = (label: string, value: string, env?: Record<string, string | undefined>) => createHmac('sha256', waitlistKey(env)).update(`${label}:${value}`).digest('base64url');

/** A join's IP, kept only as a keyed hash: two joins from one place match, the address isn't kept. */
export const joinIpHash = (ip: string | undefined, env: Record<string, string | undefined> = process.env) => (ip?.trim() ? mac('waitlist-ip', ip.trim(), env) : null);

/** The token in a waitlist row's confirm link: its id and a MAC of it, so nothing secret is stored. */
export const confirmToken = (id: number, env: Record<string, string | undefined> = process.env) => `${id}.${mac('waitlist-confirm', String(id), env).slice(0, 32)}`;

/** The waitlist row a confirm token names, or null when it isn't one of ours. */
export function confirmTokenId(token: string, env: Record<string, string | undefined> = process.env): number | null {
  const m = /^(\d{1,10})\.([A-Za-z0-9_-]{32})$/.exec((token ?? '').trim());
  if (!m) return null;
  const want = Buffer.from(confirmToken(Number(m[1]), env).split('.')[1]);
  const got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got) ? Number(m[1]) : null;
}

/** The link in a waitlist email that confirms the address: the API's confirm route (API_PUBLIC_URL). */
export const confirmLink = (id: number, env: Record<string, string | undefined> = process.env) =>
  `${(env.API_PUBLIC_URL || 'https://api.useclear.org').replace(/\/+$/, '')}/api/command/join/confirm?t=${encodeURIComponent(confirmToken(id, env))}`;

/** Where the confirm link lands: the site's joined page, told how it went (s=confirmed or s=confirm_invalid). */
export const confirmedPage = (ok: boolean, env: Record<string, string | undefined> = process.env) => `${siteBase(env)}/joined?s=${ok ? 'confirmed' : 'confirm_invalid'}`;

/** Someone clicked their confirm link. Once only: clicking again changes nothing. False when the token isn't good. */
export async function confirmJoin(db: Queryable, token: string, at: Date, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const id = confirmTokenId(token, env);
  if (id == null) return false;
  const { rows } = await db.query('UPDATE command.waitlist SET confirmed_at = COALESCE(confirmed_at, $2) WHERE id = $1 RETURNING id', [id, at]);
  return rows.length > 0;
}

/** An invite code as it was typed: upper case, no spaces, and the dash put back if it was left out. */
export function normalizeCode(raw: string): string {
  const c = raw.toUpperCase().replace(/[\s-]/g, '');
  return c.length === 10 ? `${c.slice(0, 5)}-${c.slice(5)}` : c;
}

/** The waitlist source a new place gets: invite, then a share link, then a paid ad, a poster, the site. */
function sourceFor(j: Join, referred: boolean, invited: boolean): string {
  if (invited) return 'invite';
  if (referred) return 'share';
  if (j.utm_medium && campaignType(j.utm_source ?? '', j.utm_medium) === 'Ads') return 'ad';
  if (j.poster) return 'poster';
  return j.source === 'money' ? 'money' : 'website';
}

const WAITING_SQL = 'batch IS NULL AND invite_code IS NULL';
const DAY_MS = 86_400_000;

/**
 * Someone answered a join form. Every answer is kept as a form submission; "I want to join" is also a
 * place on the waitlist, the first one per email (asking again keeps their place). The co-op's form
 * gets no emails, as before; the Clear Money site's joins queue theirs (waitlisted, a daily-at-most
 * reminder, or the invite).
 */
export async function join(db: Db | Queryable, j: Join, now: Date): Promise<JoinResult> {
  const email = j.email.trim().toLowerCase();
  const zip = (j.zip ?? '').trim();
  const city = cityOfZip(zip);
  const name = (j.name ?? '').trim();
  const [first, ...rest] = name.split(/\s+/);
  const money = j.source === 'money';
  const formSource = j.poster ? 'Poster' : money ? 'Clear Money' : 'Website';
  await db.query(
    `INSERT INTO command.form_submissions (first_name, last_name, email, form, city, source, received_at, status, zip, details, note, live)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'New', $8, $9, $10, true)`,
    // the note is what they asked (a shop enquiry's question, read on Merchants); a waitlist place keeps its own too
    [first ?? '', rest.join(' '), email, FORM[j.as], city, formSource, now, zip || null, j.details && Object.keys(j.details).length ? JSON.stringify(j.details) : null, (j.note ?? '').trim()],
  );
  if (j.as !== 'member') return { status: 'kept' };
  if (j.invite) return redeem(db, { ...j, email, name, zip, city }, normalizeCode(j.invite), now);

  const { rows: had } = await db.query<{ id: number; invite_code: string | null; batch: number | null }>('SELECT id, invite_code, batch FROM command.waitlist WHERE email = $1', [email]);
  if (had[0]) {
    if (money) {
      // a reminder, never the answer: the place and link go by email, at most once a day an address
      if (had[0].invite_code) await queueMail(db, { kind: 'invited', email, waitlistId: had[0].id, code: had[0].invite_code }, now);
      else await queueMail(db, { kind: 'waiting', email, waitlistId: had[0].id }, now);
    }
    return { status: 'waiting' };
  }
  const ref = j.ref ? normalizeCode(j.ref) : '';
  const referrer = ref ? (await db.query<{ id: number }>('SELECT id FROM command.waitlist WHERE share_code = $1', [ref])).rows[0]?.id ?? null : null;
  const { rows } = await db.query<{ id: number; share_code: string }>(
    `INSERT INTO command.waitlist (email, name, zip, city, source, poster, note, joined_at, referred_by, utm_source, utm_medium, utm_campaign, join_ip_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (email) DO NOTHING RETURNING id, share_code`,
    [email, name, zip, city, sourceFor(j, referrer != null, false), j.poster ?? null, (j.note ?? '').trim(), now, referrer, j.utm_source ?? null, j.utm_medium ?? null, j.utm_campaign ?? null, joinIpHash(j.ip)],
  );
  // someone else's request for the same email got there first: theirs is the place
  if (!rows[0]) return { status: 'waiting' };
  if (money) await queueMail(db, { kind: 'waitlisted', email, waitlistId: rows[0].id }, now);
  return { status: 'waitlisted', id: rows[0].id, position: await positionOf(db, rows[0].id), link: shareLink(rows[0].share_code) };
}

/**
 * An invite code entered at join. A member's unused code skips the line: the place is made (or the
 * one they had is moved out of line), the code is spent, and the app link is emailed. A batch's code
 * still in its window sends its email again, to the address it was sent to. Anything else is invalid.
 */
async function redeem(db: Db | Queryable, j: Join & { email: string; name: string; zip: string; city: string }, code: string, now: Date): Promise<JoinResult> {
  const run = async (tx: Queryable): Promise<JoinResult> => {
    const { rows: mi } = await tx.query<{ id: number; redeemed_at: Date | null }>('SELECT id, redeemed_at FROM command.member_invites WHERE code = $1 FOR UPDATE', [code]);
    if (mi[0]) {
      if (mi[0].redeemed_at) return { status: 'invite_invalid' };
      const { rows: w } = await tx.query<{ id: number; invite_code: string | null }>(
        `INSERT INTO command.waitlist (email, name, zip, city, source, note, joined_at, utm_source, utm_medium, utm_campaign, invite_code, invited_at)
         VALUES ($1, $2, $3, $4, 'invite', $5, $6, $7, $8, $9, $10, $6)
         ON CONFLICT (email) DO UPDATE SET source = 'invite',
           invite_code = COALESCE(command.waitlist.invite_code, EXCLUDED.invite_code),
           invited_at = COALESCE(command.waitlist.invited_at, EXCLUDED.invited_at)
         RETURNING id, invite_code`,
        [j.email, j.name, j.zip, j.city, (j.note ?? '').trim(), now, j.utm_source ?? null, j.utm_medium ?? null, j.utm_campaign ?? null, code],
      );
      await tx.query(
        'UPDATE command.member_invites SET redeemed_at = $2, redeemed_email = $3, waitlist_id = $4, redeemed_ip = $5, redeemed_device = $6 WHERE id = $1',
        [mi[0].id, now, j.email, w[0].id, j.ip ?? null, j.device ?? null],
      );
      await tx.query(`UPDATE command.form_submissions SET status = 'Invited' WHERE form = 'Waitlist' AND email = $1 AND status = 'New'`, [j.email]);
      // the code that opens the app: theirs from a batch if they already had one, else this one
      await queueMail(tx, { kind: 'invited', email: j.email, waitlistId: w[0].id, code: w[0].invite_code ?? code }, now, { throttle: false });
      return { status: 'invited' };
    }
    const { rows: b } = await tx.query<{ id: number; email: string; invited_at: Date; became_member_at: Date | null }>(
      'SELECT id, email, invited_at, became_member_at FROM command.waitlist WHERE invite_code = $1 AND batch IS NOT NULL',
      [code],
    );
    const row = b[0];
    if (!row || row.became_member_at || now.getTime() - new Date(row.invited_at).getTime() > WINDOW_DAYS * DAY_MS) return { status: 'invite_invalid' };
    await queueMail(tx, { kind: 'invited', email: row.email, waitlistId: row.id, code }, now);
    return { status: 'invited' };
  };
  return 'transaction' in db ? db.transaction(run) : run(db);
}

// ── The line ────────────────────────────────────────────────────────────────

/** How many places one referral moves someone up: the `line_boost` setting, 0 when it isn't stored. */
export async function lineBoost(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ value: unknown }>(`SELECT value FROM command.settings WHERE id = 'line_boost'`);
  const n = Number(rows[0]?.value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** How many referrals can move one person up: the `line_boost_cap` setting (10), none counted when it's 0. */
export async function lineBoostCap(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ value: unknown }>(`SELECT value FROM command.settings WHERE id = 'line_boost_cap'`);
  const n = Number(rows[0]?.value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Each sharer's referrals that count, up to the cap: people who joined with their link, confirmed their
 * email or became members, and are still waiting or members. One from the sharer's own join IP doesn't.
 */
export async function referralCounts(db: Queryable, cap = Infinity): Promise<Map<number, number>> {
  const { rows } = await db.query<{ referred_by: number; n: number }>(
    `SELECT r.referred_by, count(*)::int AS n FROM command.waitlist r JOIN command.waitlist s ON s.id = r.referred_by
      WHERE ((r.batch IS NULL AND r.invite_code IS NULL) OR r.became_member_at IS NOT NULL)
        AND (r.confirmed_at IS NOT NULL OR r.became_member_at IS NOT NULL)
        AND (r.join_ip_hash IS NULL OR s.join_ip_hash IS NULL OR r.join_ip_hash <> s.join_ip_hash)
      GROUP BY r.referred_by`,
  );
  return new Map(rows.map((r) => [r.referred_by, Math.min(r.n, cap)]));
}

/**
 * The line: people waiting, oldest first, each moved up `boost` places for every referral that
 * counts. Someone moved up to a place goes ahead of whoever was there (3rd moved up one is 2nd);
 * otherwise the order they joined in. With no boost it is simply oldest first.
 */
export function lineSort<T extends { id: number; joined_at: Date }>(waiting: T[], referrals: Map<number, number>, boost: number): T[] {
  const joined = [...waiting].sort((a, b) => new Date(a.joined_at).getTime() - new Date(b.joined_at).getTime() || a.id - b.id);
  if (!boost) return joined;
  const rank = new Map(joined.map((w, i) => [w.id, i - boost * (referrals.get(w.id) ?? 0)]));
  return joined
    .map((w, i) => ({ w, i }))
    .sort((a, b) => rank.get(a.w.id)! - rank.get(b.w.id)! || (referrals.get(b.w.id) ?? 0) - (referrals.get(a.w.id) ?? 0) || a.i - b.i)
    .map(({ w }) => w);
}

/** Everyone waiting, in line. */
export async function readLine(db: Queryable): Promise<{ id: number; joined_at: Date; email: string; source: string }[]> {
  const { rows } = await db.query<{ id: number; joined_at: Date; email: string; source: string }>(
    `SELECT id, joined_at, email, source FROM command.waitlist WHERE ${WAITING_SQL} ORDER BY joined_at, id`,
  );
  return lineSort(rows, await referralCounts(db, await lineBoostCap(db)), await lineBoost(db));
}

/** A person's place: how many are waiting ahead of them in line, plus one. 0 when they aren't waiting. */
export async function positionOf(db: Queryable, id: number): Promise<number> {
  return (await readLine(db)).findIndex((w) => w.id === id) + 1;
}

// ── The site's emails ───────────────────────────────────────────────────────

type MailKind = 'waitlisted' | 'waiting' | 'invited';

/**
 * Queues one of the site's emails for the invites job. A reminder or a repeated invite goes at most
 * once a day an address, so the join route can't be used to fill someone's inbox.
 */
export async function queueMail(db: Queryable, m: { kind: MailKind; email: string; waitlistId: number; code?: string }, now: Date, o: { throttle?: boolean } = {}): Promise<boolean> {
  if ((o.throttle ?? m.kind !== 'waitlisted') === true) {
    const { rows } = await db.query('SELECT 1 FROM command.waitlist_mail WHERE email = $1 AND kind = $2 AND created_at > $3 LIMIT 1', [m.email, m.kind, new Date(now.getTime() - DAY_MS)]);
    if (rows.length) return false;
  }
  await db.query('INSERT INTO command.waitlist_mail (kind, email, waitlist_id, code, created_at) VALUES ($1, $2, $3, $4, $5)', [m.kind, m.email, m.waitlistId, m.code ?? null, now]);
  return true;
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] || '';
const hi = (name: string) => (firstName(name) ? `Hi ${firstName(name)},` : 'Hi,');

/** The emails' words, plain text like the batch invite's. */
export function siteEmail(kind: MailKind, r: { name: string; position: number; shareCode: string; code?: string | null; confirm?: string | null }, env: Record<string, string | undefined> = process.env) {
  if (kind === 'invited')
    return {
      subject: 'Your invite to Clear',
      text: [hi(r.name), '', 'Your invite skips the waitlist. Open your account here:', inviteLink(r.code!, env), '', `Your invite code is ${r.code}.`, '', 'Clear, a member-owned cooperative'].join('\n'),
    };
  const place = r.position ? `You’re number ${r.position} in line.` : 'You’re on the list.';
  return {
    subject: kind === 'waitlisted' ? 'You’re on the Clear waitlist' : 'Your place on the Clear waitlist',
    text: [
      hi(r.name),
      '',
      kind === 'waitlisted' ? `You joined the Clear waitlist. ${place}` : `You’re already on the Clear waitlist. ${place}`,
      '',
      ...(r.confirm ? ['Please confirm this is your email:', r.confirm, ''] : []),
      'Share your link. When people join with it and confirm their email, you move up the line:',
      shareLink(r.shareCode, env),
      '',
      'We email invites in order. Yours will come to this address.',
      '',
      'Clear, a member-owned cooperative',
    ].join('\n'),
  };
}

/** Sends the site's queued emails, and retries failed ones (up to 5 tries, 10 minutes apart). */
export async function sendSiteMail(db: Queryable, mail: (m: { to: string; subject: string; text: string }) => Promise<void>, now: Date, limit = 25): Promise<{ sent: number; failed: number }> {
  const { rows } = await db.query<{ id: number; kind: MailKind; email: string; code: string | null; waitlist_id: number | null; name: string | null; share_code: string | null; confirmed_at: Date | null }>(
    `SELECT m.id, m.kind, m.email, m.code, m.waitlist_id, w.name, w.share_code, w.confirmed_at FROM command.waitlist_mail m LEFT JOIN command.waitlist w ON w.id = m.waitlist_id
      WHERE m.state = 'queued' OR (m.state = 'failed' AND m.tries < $1 AND m.sent_at < $2)
      ORDER BY m.created_at, m.id LIMIT $3`,
    [MAX_TRIES, new Date(now.getTime() - 10 * 60_000), limit],
  );
  let sent = 0,
    failed = 0;
  for (const r of rows) {
    try {
      const position = r.kind === 'invited' || r.waitlist_id == null ? 0 : await positionOf(db, r.waitlist_id);
      // an address not yet confirmed gets the link with each place-in-line email (the reminder is throttled already)
      const confirm = r.kind !== 'invited' && r.waitlist_id != null && !r.confirmed_at ? confirmLink(r.waitlist_id) : null;
      await mail({ to: r.email, ...siteEmail(r.kind, { name: r.name ?? '', position, shareCode: r.share_code ?? '', code: r.code, confirm }) });
      await db.query(`UPDATE command.waitlist_mail SET state = 'sent', sent_at = $2, error = NULL, tries = tries + 1 WHERE id = $1`, [r.id, now]);
      sent++;
    } catch (e) {
      await db.query(`UPDATE command.waitlist_mail SET state = 'failed', sent_at = $2, error = $3, tries = tries + 1 WHERE id = $1`, [r.id, now, String((e as Error)?.message ?? e).slice(0, 300)]);
      failed++;
    }
  }
  return { sent, failed };
}

// ── Member invites ──────────────────────────────────────────────────────────

export type InviteUnlock = 'Signup' | 'Activation';
export interface InviteAllowance {
  /** How many a member gets when their invites unlock (invites_count), and when that is (invites_unlock). */
  count: number;
  unlock: InviteUnlock;
  /** How many more they earn (invites_bonus) for every `every` invitees who activate (invites_bonus_every). */
  bonus: number;
  every: number;
}
export async function inviteAllowance(db: Queryable): Promise<InviteAllowance> {
  const { rows } = await db.query<{ id: string; value: unknown }>(
    `SELECT id, value FROM command.settings WHERE id IN ('invites_count', 'invites_unlock', 'invites_bonus', 'invites_bonus_every')`,
  );
  const v = new Map(rows.map((r) => [r.id, r.value]));
  const whole = (id: string, min: number) => {
    const n = Number(v.get(id) ?? 0);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : 0;
  };
  // at sign-up unless Command says otherwise: a member's first invites come when they finish onboarding (Kai, 2026-12-05)
  return { count: whole('invites_count', 1), unlock: v.get('invites_unlock') === 'Activation' ? 'Activation' : 'Signup', bonus: whole('invites_bonus', 1), every: whole('invites_bonus_every', 1) };
}

/** A member's whole allowance: what unlocks, plus `bonus` for every `every` of their invitees who activated. */
export const allowanceFor = (a: InviteAllowance, converted: number) => a.count + (a.bonus && a.every ? Math.floor(converted / a.every) * a.bonus : 0);

export interface MemberInviteRow {
  code: string;
  link: string;
  createdAt: number;
  redeemedAt: number | null;
  /** When the person who used it activated (a bank connected, a deposit, a $5 transaction): what earns more invites. */
  activatedAt: number | null;
}
export interface MemberInvites {
  /** How many codes they can have in all: the unlocked count plus what they've earned. */
  allowance: number;
  unlock: InviteUnlock;
  /** Whether this member's invites are unlocked: always at Signup, at Activation once they've activated. */
  unlocked: boolean;
  /** How many more codes they can make. */
  left: number;
  /** How many of the people they invited have activated, and how many more until they earn more invites (null when nothing more can be earned). */
  converted: number;
  untilMore: number | null;
  /** What's earned: `bonus` more invites for every `every` invitees who activate (null when nothing can be earned). */
  earn: { bonus: number; every: number } | null;
  invites: MemberInviteRow[];
}

/** A member's invite codes and what they can still make. */
export async function memberInvites(db: Queryable, memberId: number, env: Record<string, string | undefined> = process.env): Promise<MemberInvites> {
  const a = await inviteAllowance(db);
  const activated = (await db.query('SELECT 1 FROM command.member_activations WHERE member_id = $1', [memberId])).rows.length > 0;
  const unlocked = a.unlock === 'Signup' || activated;
  const { rows } = await db.query<{ code: string; created_at: Date; redeemed_at: Date | null; activated_at: Date | null }>(
    `SELECT i.code, i.created_at, i.redeemed_at, i.activated_at FROM command.member_invites i
      WHERE i.member_id = $1 ORDER BY i.created_at, i.id`,
    [memberId],
  );
  // an invitee counts once they activate (a bank connected, a deposit, a $5 transaction), not when they sign up
  const converted = rows.filter((r) => r.redeemed_at && r.activated_at).length;
  const allowance = allowanceFor(a, converted);
  return {
    allowance,
    unlock: a.unlock,
    unlocked,
    left: unlocked ? Math.max(0, allowance - rows.length) : 0,
    converted,
    untilMore: a.bonus && a.every ? a.every - (converted % a.every) : null,
    earn: a.bonus && a.every ? { bonus: a.bonus, every: a.every } : null,
    invites: rows.map((r) => ({ code: r.code, link: memberInviteLink(r.code, env), createdAt: new Date(r.created_at).getTime(), redeemedAt: r.redeemed_at ? new Date(r.redeemed_at).getTime() : null, activatedAt: r.redeemed_at && r.activated_at ? new Date(r.activated_at).getTime() : null })),
  };
}

/** Makes one of a member's invite codes, if their allowance has one left. */
export async function createMemberInvite(db: Db, memberId: number, now: Date, env: Record<string, string | undefined> = process.env): Promise<MemberInviteRow> {
  return db.transaction(async (tx) => {
    // one member's codes are made one at a time, so two requests can't both take the last one
    await tx.query('SELECT pg_advisory_xact_lock($1)', [7_431_300_000 + memberId]);
    const mine = await memberInvites(tx, memberId, env);
    if (!mine.unlocked) throw Object.assign(new Error('Your invites unlock once your account is active'), { status: 403, code: 'INVITES_LOCKED' });
    if (mine.left <= 0) throw Object.assign(new Error('You’ve used all your invites'), { status: 409, code: 'NO_INVITES_LEFT' });
    for (let tries = 0; ; tries++) {
      const code = inviteCode();
      // a code can't be one a batch already gave, either
      const { rows } = await tx.query<{ code: string; created_at: Date }>(
        `INSERT INTO command.member_invites (code, member_id, created_at) SELECT $1, $2, $3
          WHERE NOT EXISTS (SELECT 1 FROM command.waitlist WHERE invite_code = $1)
         ON CONFLICT (code) DO NOTHING RETURNING code, created_at`,
        [code, memberId, now],
      );
      if (rows[0]) return { code: rows[0].code, link: memberInviteLink(rows[0].code, env), createdAt: new Date(rows[0].created_at).getTime(), redeemedAt: null, activatedAt: null };
      if (tries > 5) throw new Error('Couldn’t make a unique invite code');
    }
  });
}

/**
 * A member activated (activation.ts: a bank connected, a deposit, or a transaction of $5 or more), the
 * first time only. Unlocks their invites when the allowance says "at activation", and marks the invite
 * they joined with as activated: that counts toward their inviter's earned invites, and is the hook a
 * reward to the inviter will hang on (no reward yet).
 */
export async function recordActivation(db: Queryable, m: { memberId: number; email?: string | null; how?: string }, at: Date): Promise<{ inviterMemberId: number | null }> {
  await db.query('INSERT INTO command.member_activations (member_id, activated_at, how) VALUES ($1, $2, $3) ON CONFLICT (member_id) DO NOTHING', [m.memberId, at, m.how ?? '']);
  if (!m.email) return { inviterMemberId: null };
  const { rows } = await db.query<{ member_id: number }>(
    'UPDATE command.member_invites SET activated_at = $2 WHERE redeemed_email = $1 AND activated_at IS NULL RETURNING member_id',
    [m.email.trim().toLowerCase(), at],
  );
  return { inviterMemberId: rows[0]?.member_id ?? null };
}

/**
 * Someone finished onboarding: their waitlist place, found by the email they signed in with, became a
 * member. That is what counts toward their inviter's earned invites, and toward a referral.
 */
export async function markBecameMemberByEmail(db: Queryable, email: string, at: Date): Promise<boolean> {
  const { rows } = await db.query('UPDATE command.waitlist SET became_member_at = $2 WHERE email = $1 AND became_member_at IS NULL RETURNING id', [email.trim().toLowerCase(), at]);
  return rows.length > 0;
}

/** The member app sent back a code at onboarding: that waitlist row became a member (its referrals count for whoever shared). */
export async function markBecameMember(db: Queryable, code: string, at: Date): Promise<boolean> {
  const { rows } = await db.query('UPDATE command.waitlist SET became_member_at = $2 WHERE invite_code = $1 AND became_member_at IS NULL RETURNING id', [normalizeCode(code), at]);
  return rows.length > 0;
}

/** Something two invitees can share (an address, a bank account, a device), kept only as a hash. */
export async function noteInviteSignal(db: Queryable, email: string, kind: 'address' | 'bank' | 'device', value: string, at: Date): Promise<void> {
  const hash = createHash('sha256').update(`${kind}:${value.trim().toLowerCase()}`).digest('hex');
  await db.query(
    `INSERT INTO command.invite_signals (invite_id, kind, value_hash, noted_at)
     SELECT id, $2, $3, $4 FROM command.member_invites WHERE redeemed_email = $1 ON CONFLICT DO NOTHING`,
    [email.trim().toLowerCase(), kind, hash, at],
  );
}

/**
 * Invite chains worth a look: a member whose redeemed invites share an IP, a device, an address or a
 * bank account. Flagged only, never blocked: redeeming still means the app's full identity checks.
 */
export async function inviteChainFlags(db: Queryable): Promise<{ memberId: number; kind: string; invites: number }[]> {
  const { rows } = await db.query<{ member_id: number; kind: string; invites: number }>(
    `WITH s AS (
       SELECT member_id, 'ip' AS kind, redeemed_ip AS v, id FROM command.member_invites WHERE redeemed_ip IS NOT NULL
       UNION ALL SELECT member_id, 'device', redeemed_device, id FROM command.member_invites WHERE redeemed_device IS NOT NULL
       UNION ALL SELECT i.member_id, g.kind, g.value_hash, i.id FROM command.invite_signals g JOIN command.member_invites i ON i.id = g.invite_id
     )
     SELECT member_id, kind, max(n)::int AS invites FROM (SELECT member_id, kind, v, count(DISTINCT id) AS n FROM s GROUP BY member_id, kind, v) x
      WHERE n > 1 GROUP BY member_id, kind ORDER BY member_id, kind`,
  );
  return rows.map((r) => ({ memberId: r.member_id, kind: r.kind, invites: r.invites }));
}

// ── Batches ─────────────────────────────────────────────────────────────────

export type BatchOrder = 'line' | 'oldest' | 'posters' | 'city' | 'cities' | 'shops' | 'picked';
/** The orders a batch can take people in; `line` (oldest first, moved up by referrals) is the default. */
export const BATCH_ORDERS: readonly BatchOrder[] = ['line', 'oldest', 'posters', 'city', 'cities', 'shops', 'picked'];
/**
 * Who goes first. The old page's three: the longest waiting, posters' joiners first, or Redlands first.
 * The redesign's: only people in the cities given, only those who joined at the posters given, or the
 * people picked by hand (each oldest first). A batch of those takes no one else.
 */
const ORDER_BY: Record<Exclude<BatchOrder, 'line'>, string> = {
  oldest: 'joined_at, id',
  posters: `(source = 'poster') DESC, joined_at, id`,
  city: `(city = 'Redlands') DESC, joined_at, id`,
  cities: 'joined_at, id',
  shops: 'joined_at, id',
  picked: 'joined_at, id',
};
/** Who a batch may take, beyond its order: the cities, posters or people it was limited to. */
export interface BatchPick {
  cities?: string[];
  posters?: string[];
  /** The people picked, by the id the page has for them (WaitingRow.id: 1,000,000 + their waitlist id). */
  ids?: number[];
}
export const WAITING_ID = 1_000_000;
/** The waitlist number a person goes by until they sign up (W-0012). */
export const waitNo = (id: number) => `W-${String(id).padStart(4, '0')}`;
const LIMITED: Partial<Record<BatchOrder, { col: string; of: (p: BatchPick) => unknown[] }>> = {
  cities: { col: 'city', of: (p) => p.cities ?? [] },
  shops: { col: 'poster', of: (p) => p.posters ?? [] },
  picked: { col: 'id', of: (p) => (p.ids ?? []).map((i) => i - WAITING_ID) },
};

/** The same choice in code, for showing who a proposed batch would take: `waiting` oldest first (in line, for `line`). */
export function pickFrom<T extends { id: number; city: string; source: string; poster: string | null; joined_at: Date }>(waiting: T[], size: number, order: BatchOrder, pick: BatchPick = {}): T[] {
  const lim = LIMITED[order];
  const allowed = lim ? new Set(lim.of(pick).map(String)) : null;
  const val = (w: T) => String(lim?.col === 'city' ? w.city : lim?.col === 'poster' ? w.poster : w.id);
  const first = (w: T) => (order === 'posters' ? w.source === 'poster' : order === 'city' ? w.city === 'Redlands' : true);
  const list = waiting.filter((w) => !allowed || allowed.has(val(w)));
  return [...list.filter(first), ...list.filter((w) => !first(w))].slice(0, size);
}
export const WINDOW_DAYS = 90;

/** An invite code: 10 characters from an alphabet with nothing to misread (no 0/O, 1/I/L). */
export function inviteCode(): string {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(10);
  return [...bytes].map((b) => A[b % A.length]).join('').replace(/^(.{5})/, '$1-');
}

/**
 * Sends a batch, once two people have agreed: the next `size` people waiting, in the chosen order, each
 * get a code, and their emails are queued for the job. Returns the batch's number and how many it took.
 */
export async function sendBatch(tx: Queryable, size: number, order: BatchOrder, proposedBy: string, at: Date, pick: BatchPick = {}): Promise<{ number: number; size: number }> {
  const lim = order === 'line' ? undefined : LIMITED[order];
  let next: { id: number; joined_at: Date; source: string }[];
  if (order === 'line') {
    // the line is worked out first (a window over everyone waiting can't be locked), then its first `size` are locked
    const ids = (await readLine(tx)).slice(0, size).map((w) => w.id);
    const { rows } = await tx.query<{ id: number; joined_at: Date; source: string }>(`SELECT id, joined_at, source FROM command.waitlist WHERE id = ANY($1::int[]) AND ${WAITING_SQL} FOR UPDATE`, [ids]);
    next = ids.map((id) => rows.find((r) => r.id === id)).filter((r): r is NonNullable<typeof r> => !!r);
  } else {
    ({ rows: next } = await tx.query<{ id: number; joined_at: Date; source: string }>(
      `SELECT id, joined_at, source FROM command.waitlist WHERE ${WAITING_SQL}${lim ? ` AND ${lim.col}::text = ANY($2::text[])` : ''} ORDER BY ${ORDER_BY[order as Exclude<BatchOrder, 'line'>]} LIMIT $1 FOR UPDATE`,
      lim ? [size, lim.of(pick).map(String)] : [size],
    ));
  }
  if (!next.length) throw Object.assign(new Error('Nobody is waiting, so there’s no batch to send'), { status: 409, code: 'NOBODY_WAITING' });
  const { rows: n } = await tx.query<{ number: number }>('SELECT coalesce(max(number), 0) + 1 AS number FROM command.batches');
  const number = n[0].number;
  const times = next.map((r) => new Date(r.joined_at).getTime());
  await tx.query(
    `INSERT INTO command.batches (number, size, status, sent_at, proposed_by, joined_from, joined_to, from_posters, from_website, window_ends, live)
     VALUES ($1, $2, 'sent', $3, $4, $5, $6, $7, $8, $9, true)`,
    [number, next.length, at, proposedBy, new Date(Math.min(...times)), new Date(Math.max(...times)), next.filter((r) => r.source === 'poster').length, next.filter((r) => r.source !== 'poster').length, new Date(at.getTime() + WINDOW_DAYS * DAY)],
  );
  for (const r of next) {
    // a code can collide, astronomically rarely: ask again rather than fail the batch
    for (let tries = 0; ; tries++) {
      const ok = await tx.query(
        `UPDATE command.waitlist SET batch = $2, invite_code = $3, invited_at = $4, email_state = 'queued', email_tries = 0, email_error = NULL
          WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM command.waitlist WHERE invite_code = $3) AND NOT EXISTS (SELECT 1 FROM command.member_invites WHERE code = $3) RETURNING email`,
        [r.id, number, inviteCode(), at],
      );
      if (ok.rows.length) {
        await tx.query(`UPDATE command.form_submissions SET status = 'Invited' WHERE form = 'Waitlist' AND email = $1 AND status = 'New'`, [ok.rows[0].email]);
        break;
      }
      if (tries > 5) throw new Error('Couldn’t make a unique invite code');
    }
  }
  return { number, size: next.length };
}

/** Where an invite takes someone: the member app, carrying the code (COMMAND_INVITE_URL to change it). */
export const inviteLink = (code: string, env: Record<string, string | undefined> = process.env) => `${(env.COMMAND_INVITE_URL || memberAppUrl()).replace(/\/+$/, '')}/?invite=${encodeURIComponent(code)}`;

export function inviteEmail(r: { name: string; joined_at: Date; invite_code: string }, env: Record<string, string | undefined> = process.env) {
  const first = r.name.trim().split(/\s+/)[0] || 'there';
  const joined = new Date(r.joined_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
  return {
    subject: 'Your place in Clear is ready',
    text: [
      `Hi ${first},`,
      '',
      `You joined the Clear waitlist on ${joined}. Your place is ready.`,
      '',
      `Open your account here: ${inviteLink(r.invite_code, env)}`,
      '',
      `Your invite code is ${r.invite_code}. The invite is open for ${WINDOW_DAYS} days.`,
      '',
      'Clear, a member-owned cooperative',
    ].join('\n'),
  };
}

const MAX_TRIES = 5;

/** Emails the invites a batch queued, and retries those that failed (up to 5 tries, 10 minutes apart). */
export async function sendInvites(db: Queryable, mail: (m: { to: string; subject: string; text: string }) => Promise<void>, now: Date, limit = 25): Promise<{ sent: number; failed: number }> {
  const { rows } = await db.query<{ id: number; email: string; name: string; joined_at: Date; invite_code: string }>(
    `SELECT id, email, name, joined_at, invite_code FROM command.waitlist
      WHERE email_state = 'queued' OR (email_state = 'failed' AND email_tries < $1 AND emailed_at < $2)
      ORDER BY invited_at, id LIMIT $3`,
    [MAX_TRIES, new Date(now.getTime() - 10 * 60_000), limit],
  );
  let sent = 0,
    failed = 0;
  for (const r of rows) {
    try {
      await mail({ to: r.email, ...inviteEmail(r) });
      await db.query(`UPDATE command.waitlist SET email_state = 'sent', emailed_at = $2, email_error = NULL, email_tries = email_tries + 1 WHERE id = $1`, [r.id, now]);
      sent++;
    } catch (e) {
      await db.query(`UPDATE command.waitlist SET email_state = 'failed', emailed_at = $2, email_error = $3, email_tries = email_tries + 1 WHERE id = $1`, [r.id, now, String((e as Error)?.message ?? e).slice(0, 300)]);
      failed++;
    }
  }
  return { sent, failed };
}

// ── What Members draws from it ──────────────────────────────────────────────

/**
 * The waitlist's figures, as the Members page reads them: how many wait and how long, where from,
 * the 12 weeks' running total, and who a batch of each size would take.
 */
export async function waitlistFigures(db: Queryable, now: number): Promise<Record<string, unknown>> {
  const { rows } = await db.query<{ joined_at: Date; source: string; city: string; batch: number | null; invite_code: string | null }>('SELECT joined_at, source, city, batch, invite_code FROM command.waitlist ORDER BY joined_at, id');
  const waiting = rows.filter((r) => r.batch == null && r.invite_code == null);
  const days = waiting.map((r) => (now - new Date(r.joined_at).getTime()) / DAY).sort((a, b) => a - b);
  const median = days.length ? Math.round(days.length % 2 ? days[(days.length - 1) / 2] : (days[days.length / 2 - 1] + days[days.length / 2]) / 2) : 0;
  const bucket = (lo: number, hi: number) => days.filter((d) => d >= lo && d < hi).length;
  const count = <T,>(list: T[], key: (x: T) => string) => [...list.reduce((m, x) => m.set(key(x), (m.get(key(x)) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
  const week = Math.floor(now / (7 * DAY)) * 7 * DAY;
  const weekly = Array.from({ length: 12 }, (_, i) => rows.filter((r) => new Date(r.joined_at).getTime() < week + 7 * DAY - (11 - i) * 7 * DAY).length);
  const cities = count(waiting, (r) => r.city || 'Unknown');
  const top = cities.slice(0, 3).map(([c]) => c);
  // who the next batch would take at each size the page offers, oldest first
  const preview = Object.fromEntries(
    [25, 50, 75, 100].map((n) => {
      const take = waiting.slice(0, n);
      const wk = (lo: number, hi: number) => take.filter((r) => {
        const d = (now - new Date(r.joined_at).getTime()) / DAY;
        return d >= lo * 7 && d < hi * 7;
      }).length;
      return [n, { wk: [wk(0, 4), wk(4, 6), wk(6, 1e9)], src: [take.filter((r) => r.source === 'poster').length, take.filter((r) => r.source !== 'poster').length], city: [...top.map((c) => take.filter((r) => r.city === c).length), take.filter((r) => !top.includes(r.city)).length] }];
    }),
  );
  return {
    'members.waitlist.total': waiting.length,
    'members.waitlist.median_days': median,
    'members.waitlist.over_4_weeks': days.filter((d) => d >= 28).length,
    'members.waitlist.wait_buckets': [['< 1 wk', bucket(0, 7)], ['1–2 wks', bucket(7, 14)], ['2–3 wks', bucket(14, 21)], ['3–4 wks', bucket(21, 28)], ['4–6 wks', bucket(28, 42)], ['6 wks +', bucket(42, 1e9)]],
    'members.waitlist.sources': [['Poster', waiting.filter((r) => r.source === 'poster').length], ['Website', waiting.filter((r) => r.source !== 'poster').length]],
    // the useclear.org sources, counted on their own (Website above still counts them, as the page draws two)
    'members.waitlist.site_sources': [['Clear Money', 'money'], ['Shared links', 'share'], ['Ads', 'ad'], ['Member invites', 'invite']].map(([label, k]) => [label, rows.filter((r) => r.source === k).length]),
    'members.invites.flags': await inviteChainFlags(db),
    // the three biggest cities, then everyone else, as the page's bar draws them
    'members.waitlist.cities': [...cities.slice(0, 3), ['Other', cities.slice(3).reduce((a, [, n]) => a + n, 0)]],
    'members.weekly.waitlist_total': weekly,
    'members.next_batch.preview': preview,
  };
}
