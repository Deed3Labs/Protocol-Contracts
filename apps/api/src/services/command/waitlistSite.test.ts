import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Db } from '../../db/db.js';
import { testDb } from '../../db/testDb.js';
import { commandJoinRouter } from '../../routes/command.js';
import { memberInvitesRouter } from '../../routes/memberInvites.js';
import { checkValue } from './settings.js';
import {
  BATCH_ORDERS,
  createMemberInvite,
  inviteChainFlags,
  lineSort,
  markBecameMember,
  memberInvites,
  noteInviteSignal,
  positionOf,
  readLine,
  recordActivation,
  sendBatch,
  sendSiteMail,
  waitlistFigures,
} from './waitlist.js';

/*
 * The waitlist for useclear.org (migration 0088, PROMPT-api-waitlist.md): the Clear Money site's join
 * answers (waitlisted, waiting, invited, invite_invalid), the daily email throttle, the line with and
 * without referrals, single-use member invites, the `line` batch order, and the co-op's form unchanged.
 */

const T0 = new Date('2026-12-05T17:00:00Z');
let now = T0;
const at = (mins: number) => new Date(T0.getTime() + mins * 60_000);
let db: Db;
let url = '';
let invitesUrl = '';
let member = 7;

beforeAll(async () => {
  ({ db } = await testDb());
  const app = express();
  app.use(express.json());
  app.use('/join', commandJoinRouter({ db: async () => db, now: () => now }));
  app.use('/invites', memberInvitesRouter({ db: async () => db, memberId: async () => member, now: () => now }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  url = `${base}/join`;
  invitesUrl = `${base}/invites`;
});

const post = async (body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any };
};
const money = (email: string, extra: Record<string, unknown> = {}) => post({ as: 'member', email, source: 'money', ...extra });
const mails = async (email?: string) =>
  (await db.query<any>(`SELECT kind, email, code FROM command.waitlist_mail ${email ? 'WHERE email = $1' : ''} ORDER BY id`, email ? [email] : [])).rows;
const setting = (id: string, value: unknown) => db.query('UPDATE command.settings SET value = $2 WHERE id = $1', [id, JSON.stringify(value)]);
const reset = async () => {
  await db.exec(`DELETE FROM command.waitlist_mail; DELETE FROM command.invite_signals; DELETE FROM command.member_invites; DELETE FROM command.member_activations;
    UPDATE command.waitlist SET referred_by = NULL; DELETE FROM command.waitlist; DELETE FROM command.form_submissions; DELETE FROM command.batches;
    DELETE FROM command.signup_allow;`);
  // the line and invites from 0088's starting point; waitlistRules.test.ts covers 0089's defaults
  await setting('line_boost', 0);
  await setting('line_boost_cap', 10);
  await setting('invites_count', 0);
  await setting('invites_unlock', 'Activation');
  await setting('invites_bonus', 5);
  await setting('invites_bonus_every', 3);
  now = T0;
  member = 7;
};

describe('the Clear Money site’s join', () => {
  beforeEach(reset);

  test('a new email gets a place in line and a share link, with no name needed', async () => {
    const a = await money('ana@example.com');
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ ok: true, status: 'waitlisted', position: 1 });
    expect(a.body.link).toMatch(/^https:\/\/useclear\.org\/w\/[A-HJ-NP-Z2-9]{8}$/);
    now = at(1);
    const b = await money('Bo@Example.com', { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'dec' });
    expect(b.body).toMatchObject({ status: 'waitlisted', position: 2 });
    const { rows } = await db.query<any>(`SELECT email, name, source, utm_source, utm_medium, utm_campaign FROM command.waitlist ORDER BY id`);
    expect(rows).toEqual([
      { email: 'ana@example.com', name: '', source: 'money', utm_source: null, utm_medium: null, utm_campaign: null },
      { email: 'bo@example.com', name: '', source: 'money', utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'dec' },
    ]);
    expect(await mails()).toEqual([
      { kind: 'waitlisted', email: 'ana@example.com', code: null },
      { kind: 'waitlisted', email: 'bo@example.com', code: null },
    ]);
  });

  test('already waiting: no place or link in the answer, and the reminder goes at most once a day', async () => {
    await money('ana@example.com');
    now = at(5);
    const again = await money('ana@example.com');
    expect(again).toEqual({ status: 201, body: { ok: true, status: 'waiting' } });
    now = at(60);
    expect((await money('ana@example.com')).body).toEqual({ ok: true, status: 'waiting' });
    expect((await mails('ana@example.com')).map((m) => m.kind)).toEqual(['waitlisted', 'waiting']);
    now = at(5 + 24 * 60 + 1);
    await money('ana@example.com');
    expect((await mails('ana@example.com')).map((m) => m.kind)).toEqual(['waitlisted', 'waiting', 'waiting']);
  });

  test('a paid campaign is an ad; a share link is a referral', async () => {
    const a = await money('ana@example.com', { utm_source: 'google', utm_medium: 'cpc' });
    const code = a.body.link.split('/w/')[1];
    await money('bo@example.com', { ref: code.toLowerCase() });
    await money('cy@example.com', { ref: 'NOSUCHCODE' });
    const { rows } = await db.query<any>(`SELECT email, source, (SELECT email FROM command.waitlist r WHERE r.id = w.referred_by) AS by FROM command.waitlist w ORDER BY id`);
    expect(rows).toEqual([
      { email: 'ana@example.com', source: 'ad', by: null },
      { email: 'bo@example.com', source: 'share', by: 'ana@example.com' },
      { email: 'cy@example.com', source: 'money', by: null },
    ]);
  });

  test('a bad email, or a malformed code, is refused', async () => {
    expect((await money('not-an-email')).status).toBe(400);
    expect((await money('ana@example.com', { invite: '!!' })).status).toBe(400);
    expect((await db.query('SELECT 1 FROM command.waitlist')).rows).toHaveLength(0);
  });
});

describe('the co-op’s form, unchanged', () => {
  beforeEach(reset);

  test('its payload still answers { ok: true }, still needs a name, and sends no email', async () => {
    expect(await post({ as: 'member', name: 'Ana Ruiz', email: 'ana@example.com', zip: '92373' })).toEqual({ status: 201, body: { ok: true } });
    expect(await post({ as: 'member', name: 'Ana Ruiz', email: 'ana@example.com', zip: '92373' })).toEqual({ status: 201, body: { ok: true } });
    expect((await post({ as: 'member', email: 'nameless@example.com' })).status).toBe(400);
    expect(await post({ as: 'shop', name: 'Rosa', email: 'rosa@tacos.test', business: 'Rosa’s Tacos' })).toEqual({ status: 201, body: { ok: true } });
    const { rows } = await db.query<any>(`SELECT email, name, source, city FROM command.waitlist`);
    expect(rows).toEqual([{ email: 'ana@example.com', name: 'Ana Ruiz', source: 'website', city: 'Redlands' }]);
    const f = await db.query<any>(`SELECT form, source, details FROM command.form_submissions ORDER BY id`);
    expect(f.rows.map((r: any) => [r.form, r.source])).toEqual([['Waitlist', 'Website'], ['Waitlist', 'Website'], ['Shop enquiry', 'Website']]);
    expect(f.rows[2].details).toEqual({ business: 'Rosa’s Tacos' });
    expect(await mails()).toEqual([]);
  });

  test('the co-op’s other forms are still refused, as before (no name)', async () => {
    expect((await post({ email: 'x@example.com', as: 'events' })).status).toBe(400);
    expect((await post({ business: 'B', city: 'Redlands', email: 'y@example.com', as: 'referral' })).status).toBe(400);
  });
});

describe('the line', () => {
  beforeEach(reset);

  const four = async () => {
    // Ana, Bo, Cy, Di join a minute apart; Bo and Cy joined with Di's link
    const ids: number[] = [];
    for (const [i, e] of ['ana', 'bo', 'cy', 'di'].entries()) {
      now = at(i);
      const r = await money(`${e}@example.com`);
      ids.push(r.body.position);
    }
    const id = async (e: string) => (await db.query<any>(`SELECT id FROM command.waitlist WHERE email = $1`, [`${e}@example.com`])).rows[0].id;
    await db.query(`UPDATE command.waitlist SET referred_by = $1 WHERE email IN ('bo@example.com', 'cy@example.com')`, [await id('di')]);
    // every request here comes from one address; give each its own, and Bo and Cy confirm their emails (0089)
    await db.query(`UPDATE command.waitlist SET join_ip_hash = 'ip-' || email`);
    await db.query(`UPDATE command.waitlist SET confirmed_at = $1 WHERE email IN ('bo@example.com', 'cy@example.com')`, [now]);
    return id;
  };

  test('with no boost (the default), it is oldest first and referrals move no one', async () => {
    const id = await four();
    expect((await readLine(db)).map((w) => w.email.split('@')[0])).toEqual(['ana', 'bo', 'cy', 'di']);
    expect(await positionOf(db, await id('di'))).toBe(4);
  });

  test('each confirmed referral still waiting moves the sharer up the boost’s places', async () => {
    const id = await four();
    await setting('line_boost', 1);
    // Di: 4th, two referrals, one place each: 2nd, ahead of Bo who was there
    expect((await readLine(db)).map((w) => w.email.split('@')[0])).toEqual(['ana', 'di', 'bo', 'cy']);
    await setting('line_boost', 5);
    expect(await positionOf(db, await id('di'))).toBe(1);
    expect(await positionOf(db, await id('ana'))).toBe(2);
  });

  test('a referral invited but not a member stops counting; one who became a member counts', async () => {
    const id = await four();
    await setting('line_boost', 5);
    // Bo and Cy are invited in a batch: no longer waiting, not members yet
    const picked = [1_000_000 + (await id('bo')), 1_000_000 + (await id('cy'))];
    await db.transaction((tx) => sendBatch(tx, 2, 'picked', 'Kai', now, { ids: picked }));
    expect(await positionOf(db, await id('di'))).toBe(2);
    const { rows } = await db.query<any>(`SELECT invite_code FROM command.waitlist WHERE email = 'bo@example.com'`);
    expect(await markBecameMember(db, rows[0].invite_code.replace('-', '').toLowerCase(), now)).toBe(true);
    expect(await positionOf(db, await id('di'))).toBe(1);
  });

  test('lineSort, by itself', () => {
    const w = (id: number, m: number) => ({ id, joined_at: at(m) });
    const rows = [w(3, 2), w(1, 0), w(2, 1)];
    expect(lineSort(rows, new Map(), 0).map((r) => r.id)).toEqual([1, 2, 3]);
    expect(lineSort(rows, new Map([[3, 1]]), 1).map((r) => r.id)).toEqual([1, 3, 2]);
    expect(lineSort(rows, new Map([[3, 1]]), 9).map((r) => r.id)).toEqual([3, 1, 2]);
  });

  test('a batch takes the line by default', async () => {
    const id = await four();
    expect(BATCH_ORDERS[0]).toBe('line');
    await setting('line_boost', 5);
    const b = await db.transaction((tx) => sendBatch(tx, 1, 'line', 'Kai', now));
    expect(b.size).toBe(1);
    const { rows } = await db.query<any>(`SELECT email FROM command.waitlist WHERE batch = $1`, [b.number]);
    expect(rows).toEqual([{ email: 'di@example.com' }]);
    // with no boost the line is the oldest: Ana next
    await setting('line_boost', 0);
    const c = await db.transaction((tx) => sendBatch(tx, 1, 'line', 'Kai', now));
    expect((await db.query<any>(`SELECT email FROM command.waitlist WHERE batch = $1`, [c.number])).rows).toEqual([{ email: 'ana@example.com' }]);
    expect(await positionOf(db, await id('ana'))).toBe(0);
  });
});

describe('member invites', () => {
  beforeEach(reset);

  test('no codes until the allowance is set; at Activation, none until the member activates', async () => {
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 0, unlock: 'Activation', unlocked: false, left: 0, invites: [] });
    await setting('invites_count', 2);
    expect(await memberInvites(db, 7)).toMatchObject({ allowance: 2, unlocked: false, left: 0 });
    await expect(createMemberInvite(db, 7, now)).rejects.toMatchObject({ status: 403, code: 'INVITES_LOCKED' });
    await recordActivation(db, { memberId: 7, how: 'direct deposit' }, now);
    expect(await memberInvites(db, 7)).toMatchObject({ unlocked: true, left: 2 });
  });

  test('at Signup, the member gets their allowance, and no more', async () => {
    await setting('invites_count', 2);
    await setting('invites_unlock', 'Signup');
    const a = await createMemberInvite(db, 7, now);
    expect(a.code).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
    expect(a.link).toBe(`https://useclear.org/i/${a.code}`);
    await createMemberInvite(db, 7, now);
    await expect(createMemberInvite(db, 7, now)).rejects.toMatchObject({ status: 409, code: 'NO_INVITES_LEFT' });
    expect((await memberInvites(db, 7)).invites).toHaveLength(2);
    // another member's allowance is their own
    expect((await memberInvites(db, 8)).left).toBe(2);
  });

  test('the endpoint lists and makes a member’s codes', async () => {
    await setting('invites_count', 1);
    await setting('invites_unlock', 'Signup');
    const made = await fetch(invitesUrl, { method: 'POST' });
    expect(made.status).toBe(201);
    const listed = (await (await fetch(invitesUrl)).json()) as any;
    expect(listed).toMatchObject({ allowance: 1, left: 0, invites: [{ code: ((await made.json()) as any).invite.code, redeemedAt: null }] });
    expect((await fetch(invitesUrl, { method: 'POST' })).status).toBe(409);
  });

  test('a code skips the line once: invited, the app link emailed, then invalid', async () => {
    await setting('invites_count', 3);
    await setting('invites_unlock', 'Signup');
    await money('waiting@example.com');
    const { code } = await createMemberInvite(db, 7, now);
    const r = await money('new@example.com', { invite: code.replace('-', ' ').toLowerCase() });
    expect(r).toEqual({ status: 201, body: { ok: true, status: 'invited' } });
    const { rows } = await db.query<any>(`SELECT source, invite_code, batch FROM command.waitlist WHERE email = 'new@example.com'`);
    expect(rows).toEqual([{ source: 'invite', invite_code: code, batch: null }]);
    expect(await mails('new@example.com')).toEqual([{ kind: 'invited', email: 'new@example.com', code }]);
    // they skipped the line: the person waiting is still first
    expect((await readLine(db)).map((w) => w.email)).toEqual(['waiting@example.com']);
    const i = (await memberInvites(db, 7)).invites.find((x) => x.code === code)!;
    expect(i.redeemedAt).toBe(now.getTime());
    // single use
    expect(await money('other@example.com', { invite: code })).toEqual({ status: 400, body: { error: 'invite_invalid' } });
    expect(await money('other@example.com', { invite: 'ABCDE-FGHJK' })).toEqual({ status: 400, body: { error: 'invite_invalid' } });
    expect((await db.query(`SELECT 1 FROM command.waitlist WHERE email = 'other@example.com'`)).rows).toHaveLength(0);
  });

  test('someone already waiting who redeems a code leaves the line', async () => {
    await setting('invites_count', 1);
    await setting('invites_unlock', 'Signup');
    await money('ana@example.com');
    const { code } = await createMemberInvite(db, 7, now);
    expect((await money('ana@example.com', { invite: code })).body.status).toBe('invited');
    expect(await readLine(db)).toEqual([]);
    expect((await waitlistFigures(db, now.getTime()))['members.waitlist.total']).toBe(0);
  });

  test('a batch’s code entered on the site sends its email again, to its own address, while it’s open', async () => {
    await money('ana@example.com');
    await db.transaction((tx) => sendBatch(tx, 1, 'line', 'Kai', now));
    const { rows } = await db.query<any>(`SELECT invite_code FROM command.waitlist WHERE email = 'ana@example.com'`);
    const code = rows[0].invite_code;
    expect(await money('someone-else@example.com', { invite: code })).toEqual({ status: 201, body: { ok: true, status: 'invited' } });
    expect(await mails('ana@example.com')).toContainEqual({ kind: 'invited', email: 'ana@example.com', code });
    expect(await mails('someone-else@example.com')).toEqual([]);
    now = at(91 * 24 * 60);
    expect((await money('ana@example.com', { invite: code })).status).toBe(400);
  });

  test('chains that share an IP, a device or a bank account are flagged, never blocked', async () => {
    await setting('invites_count', 3);
    await setting('invites_unlock', 'Signup');
    const a = await createMemberInvite(db, 7, now);
    const b = await createMemberInvite(db, 7, now);
    // both redeemed from this machine (127.0.0.1) and the same device
    expect((await money('one@example.com', { invite: a.code })).status).toBe(201);
    expect((await post({ as: 'member', email: 'two@example.com', source: 'money', invite: b.code }, { 'x-device-fingerprint': 'dev-1' })).status).toBe(201);
    await noteInviteSignal(db, 'one@example.com', 'bank', 'acct 123', now);
    await noteInviteSignal(db, 'two@example.com', 'bank', 'ACCT 123', now);
    expect(await inviteChainFlags(db)).toEqual([
      { memberId: 7, kind: 'bank', invites: 2 },
      { memberId: 7, kind: 'ip', invites: 2 },
    ]);
  });

  test('activation is the reward hook: it names the inviter, once', async () => {
    await setting('invites_count', 1);
    await setting('invites_unlock', 'Signup');
    const { code } = await createMemberInvite(db, 7, now);
    await money('new@example.com', { invite: code });
    expect(await recordActivation(db, { memberId: 99, email: 'New@Example.com' }, now)).toEqual({ inviterMemberId: 7 });
    expect(await recordActivation(db, { memberId: 99, email: 'new@example.com' }, now)).toEqual({ inviterMemberId: null });
  });
});

describe('the site’s emails', () => {
  beforeEach(reset);

  test('the job sends each with the place and share link, or the app link, and retries a failure', async () => {
    await money('ana@example.com');
    now = at(1);
    await money('bo@example.com');
    await money('ana@example.com');
    const sent: { to: string; subject: string; text: string }[] = [];
    let fail = true;
    const r = await sendSiteMail(db, async (m) => {
      if (m.to === 'bo@example.com' && fail) {
        fail = false;
        throw new Error('Resend refused the email (500)');
      }
      sent.push(m);
    }, now);
    expect(r).toEqual({ sent: 2, failed: 1 });
    const link = (await db.query<any>(`SELECT share_code FROM command.waitlist WHERE email = 'ana@example.com'`)).rows[0].share_code;
    expect(sent[0]).toMatchObject({ to: 'ana@example.com', subject: 'You’re on the Clear waitlist' });
    expect(sent[0].text).toContain('number 1 in line');
    expect(sent[0].text).toContain(`https://useclear.org/w/${link}`);
    expect(sent[1]).toMatchObject({ to: 'ana@example.com', subject: 'Your place on the Clear waitlist' });
    // the failed one waits 10 minutes, then goes
    expect(await sendSiteMail(db, async (m) => void sent.push(m), at(5))).toEqual({ sent: 0, failed: 0 });
    expect(await sendSiteMail(db, async (m) => void sent.push(m), at(20))).toEqual({ sent: 1, failed: 0 });
    expect(sent[2].text).toContain('number 2 in line');
  });
});

describe('the settings', () => {
  test('referral places and the invite allowance can be 0; a batch size still can’t', () => {
    expect(checkValue('line_boost', 0)).toBe(0);
    expect(checkValue('invites_count', 0)).toBe(0);
    expect(checkValue('invites_unlock', 'Signup')).toBe('Signup');
    expect(() => checkValue('line_boost', -1)).toThrow();
    expect(() => checkValue('invites_unlock', 'Later')).toThrow();
    expect(() => checkValue('batch', 0)).toThrow();
  });
});
