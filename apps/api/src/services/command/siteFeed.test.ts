import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Db } from '../../db/db.js';
import { testDb } from '../../db/testDb.js';
import { feedRows, runFeed } from './feeds.js';
import { TOTALS } from './levels.js';
import type { MemberSource } from './memberSource.js';
import { growthSection, homeSection, moneySection, posterCampaigns } from './sections.js';
import { seedCommand } from './seed.js';
import { campaignType, type SiteEvent, siteFeed, sourceOf, visitStats } from './siteFeed.js';

/*
 * Clear's sites' visits from Umami's API (a stand-in here), in the shapes Growth and Home draw, with
 * the forms, the join rate and the activations from Command's own records; and every section's
 * member counts from the member app once Members is live.
 */

const NOW = Date.parse('2026-10-24T15:30:00Z');
const asked: URL[] = [];
const auth: Array<string | null> = [];
let logins = 0;
let expireOnce = false;
let manyEvents = false;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
const rows = (r: Array<[string | null, number]>) => r.map(([x, y]) => ({ x, y }));
const answer = (u: URL) => {
  const p = Object.fromEntries(u.searchParams);
  const joined = p.event === 'Join';
  const from = Number(p.startAt),
    to = Number(p.endAt) + 1;
  const current = day(to) === '2026-10-25';
  if (u.pathname.endsWith('/events')) {
    // two visits: a poster scan to /join that reads 40 s then joins; a search landing on / that leaves at once
    const ev = (sessionId: string, at: string, urlPath: string, extra: Partial<SiteEvent> = {}): SiteEvent => ({ sessionId, createdAt: `2026-10-24T${at}Z`, urlPath, eventType: 1, ...extra });
    if (manyEvents) return { count: 20_001, data: [] };
    return { count: 4, data: [ev('a', '10:00:00', '/join', { urlQuery: 'utm_source=poster' }), ev('a', '10:00:40', '/join', { eventType: 2, eventName: 'Join' }), ev('a', '10:01:00', '/'), ev('b', '11:00:00', '/', { referrerDomain: 'google.com' })] };
  }
  if (u.pathname.endsWith('/stats')) return joined ? { pageviews: 8, visitors: 8, visits: 8 } : { pageviews: '300', visitors: '150', visits: '205' };
  if (u.pathname.endsWith('/pageviews')) {
    const n = Math.round((to - from) / 86_400_000);
    // a tagged campaign's days: the fall market since 10 Oct, the Nextdoor posts 1–20 Sep
    const ran = { 'fall-market': ['2026-10-10', '2026-10-24'], 'nextdoor-oct': ['2026-09-01', '2026-09-20'] }[p.utmCampaign ?? ''];
    if (ran) return { pageviews: [], sessions: Array.from({ length: n }, (_, i) => day(from + i * 86_400_000)).map((d) => ({ x: `${d}T00:00:00Z`, y: d >= ran[0] && d <= ran[1] ? 3 : 0 })) };
    if (p.unit === 'hour' && n > 1) return { pageviews: [], sessions: Array.from({ length: n }, (_, i) => ({ x: `${day(from + i * 86_400_000)}T09:00:00Z`, y: 1 })) };
    if (p.unit === 'hour') return { pageviews: [], sessions: Array.from({ length: 24 }, (_, h) => ({ x: `${day(from)}T${String(h).padStart(2, '0')}:00:00Z`, y: current ? 10 : 5 })) };
    return { pageviews: [], sessions: Array.from({ length: n }, (_, i) => ({ x: `${day(from + i * 86_400_000)}T00:00:00Z`, y: current ? 100 : 80 })) };
  }
  switch (p.type) {
    case 'referrer':
      return joined ? [] : rows([['google.com', 50], ['instagram.com', 20], ['www.someblog.net', 5], [null, 75]]);
    case 'utmSource':
      if (p.utmCampaign) return rows([[p.utmCampaign === 'fall-market' ? 'instagram' : 'nextdoor', 9]]);
      return rows([['poster', joined ? 6 : 30]]);
    case 'utmMedium':
      return rows([[p.utmCampaign === 'fall-market' ? 'paid' : 'post', 9]]);
    case 'utmCampaign':
      // the 30 days have the fall market only; the 12 weeks the Nextdoor posts too
      if (joined) return rows([['fall-market', 3]]);
      return Number(p.endAt) + 1 - Number(p.startAt) > 40 * 86_400_000 ? rows([['fall-market', 40], ['nextdoor-oct', 12]]) : rows([['fall-market', 40]]);
    case 'city':
      return rows([['Redlands', 80], ['Riverside', 40], ['Fontana', 10], [null, 3]]);
    case 'entry':
      return joined ? rows([['/join', 8]]) : p.limit === '1' ? rows([['/join', 120]]) : rows([['/join', 120], ['/', 60]]);
    case 'device':
      return rows([['mobile', 150], ['desktop', 50], ['tablet', 5]]);
    case 'path':
      return rows([['/join', 300], ['/how', 40]]);
  }
  return [];
};
const umami = (async (url: string, init?: RequestInit) => {
  const u = new URL(url);
  if (u.pathname === '/api/auth/login') {
    const b = JSON.parse(String(init!.body));
    logins++;
    return b.username === 'command' && b.password === 'pw' ? json({ token: `tok${logins}` }) : json({ error: 'no' }, 401);
  }
  asked.push(u);
  const a = new Headers(init?.headers).get('authorization');
  auth.push(a);
  if (expireOnce) {
    expireOnce = false;
    return json({ error: 'expired' }, 401);
  }
  return json(answer(u));
}) as unknown as typeof fetch;
const ENV = { UMAMI_API_URL: 'https://umami.test/', UMAMI_WEBSITE_ID: 'site-1', UMAMI_USERNAME: 'command', UMAMI_PASSWORD: 'pw' };

let db: Db;
const env = { growth: process.env.PROVIDER_GROWTH, members: process.env.PROVIDER_MEMBERS };
beforeAll(async () => {
  ({ db } = await testDb());
  await seedCommand(db);
});
afterAll(() => {
  for (const [k, v] of Object.entries(env)) v == null ? delete process.env[`PROVIDER_${k.toUpperCase()}`] : (process.env[`PROVIDER_${k.toUpperCase()}`] = v);
});

describe('the site feed', () => {
  test('off until Umami is set up', () => {
    expect(siteFeed({}).off()).toBe('UMAMI_API_URL and UMAMI_WEBSITE_ID aren’t set');
    expect(siteFeed({ UMAMI_API_URL: 'https://umami.test', UMAMI_WEBSITE_ID: 'site-1' }).off()).toBe('UMAMI_USERNAME and UMAMI_PASSWORD aren’t set');
    expect(siteFeed(ENV).off()).toBeNull();
  });

  test('bounces and time on page from the raw events', () => {
    const ev = (sessionId: string, at: string, urlPath: string, extra: Partial<SiteEvent> = {}): SiteEvent => ({ sessionId, createdAt: `2026-10-24T${at}Z`, urlPath, eventType: 1, ...extra });
    const v = visitStats([
      // newest first, as Umami lists them: a's two visits, the second over 30 minutes after the first began
      ev('a', '11:00:00', '/shop'),
      ev('a', '10:00:30', '/how'),
      ev('a', '10:00:00', '/'),
      // b reads / for 12 s and the site's Leave event marks it: timed, and still a bounce
      ev('b', '09:00:12', '/', { eventType: 2, eventName: 'Leave' }),
      ev('b', '09:00:00', '/'),
    ]);
    expect(v.bounced).toBe(67);
    expect(v.page('/')).toEqual({ bounced: 50, secs: 21 });
    expect(v.page('/how')).toEqual({ bounced: null, secs: null });
    expect(v.page('/shop')).toEqual({ bounced: 100, secs: null });
    expect(v.channel('Direct')).toBe(67);
    expect(v.channel('Posters')).toBeNull();
  });

  test('visits as Umami keeps them: 30 minutes from their start, by the hour they began', () => {
    const ev = (sessionId: string, at: string, urlPath: string): SiteEvent => ({ sessionId, createdAt: `2026-10-24T${at}Z`, urlPath, eventType: 1 });
    const v = visitStats([
      // c keeps going past 30 minutes: 12:40 starts a visit in the same hour, so Umami counts one visit,
      // and /how isn't timed across into it
      ev('c', '12:40:00', '/shop'),
      ev('c', '12:20:00', '/how'),
      ev('c', '12:00:00', '/'),
      // d's second page is 25 minutes in, past the hour: still the same visit
      ev('d', '13:59:00', '/'),
      ev('d', '14:24:00', '/how'),
    ]);
    // two visits, neither a bounce; / timed at 20 and 25 minutes
    expect(v.bounced).toBe(0);
    expect(v.page('/')).toEqual({ bounced: 0, secs: 1350 });
    expect(v.page('/how')).toEqual({ bounced: null, secs: null });
    expect(v.page('/shop')).toEqual({ bounced: null, secs: null });
  });

  test('a visit’s source, as the prototype groups them', () => {
    expect(['poster', 'google.com', 'duckduckgo.com', 'instagram.com', 'nextdoor.com', 't.co', '', 'someblog.net'].map(sourceOf)).toEqual(['Posters', 'Search', 'Search', 'Social', 'Social', 'Social', 'Direct', 'Direct']);
  });

  test('reads the site’s visits into Growth’s shapes, signing in again when the token lapses', async () => {
    expireOnce = true;
    expect(await runFeed(db, siteFeed(ENV, umami, () => NOW))).toBe('ok');
    // one sign-in shared by the calls at once, and one more after the 401
    expect(logins).toBe(2);
    expect(auth).toContain('Bearer tok2');
    expect(asked.every((u) => u.origin === 'https://umami.test' && u.pathname.startsWith('/api/websites/site-1/'))).toBe(true);
    const f = (await feedRows(db)).get('site')!.figures;
    // today runs to 15:00, at 10 an hour, against 5 an hour the same day last week
    expect(f.range.today).toMatchObject({ name: 'Today', visits: 160, delta: '+100.0% on last Saturday', prevName: 'Last Sat', page: ['/join', 120] });
    expect(f.range.today.spark).toHaveLength(16);
    expect(f.range.week).toMatchObject({ visits: 700, delta: '+25.0% on the 7 days before', axis: ['Sun 18', 'Wed 21', 'Sat 24'], prevVisits: 560 });
    expect(f.range.month.spark).toHaveLength(30);
    // posters by their tag, search and social by the referring site, the rest direct; the three cities, then the rest
    expect(f.range.week.src).toEqual([30, 50, 20, 50]);
    expect(f.range.week.cities).toEqual([80, 0, 40, 30]);
    expect(f['growth.sources_30d']).toEqual([['Posters', 30, 6, 0], ['Direct', 50, 2, 0], ['Social', 20, 0, 0], ['Search', 50, 0, 0]]);
    expect(f['growth.referrers']).toEqual([['google.com', 50], ['instagram.com', 20], ['someblog.net', 5]]);
    // the events' bounces and seconds: /join timed to the Join, / never left for anything
    expect(f['growth.landing']).toEqual([['/join', 120, 8, 0, 40], ['/', 60, 0, 100, null]]);
    expect(f['growth.bounced']).toBe(50);
    expect(f['growth.source_bounced']).toEqual({ Posters: 0, Direct: null, Social: null, Search: 100 });
    expect(f['growth.cities']).toEqual({ Redlands: 80, Riverside: 40, Fontana: 10 });
    expect(f['growth.devices']).toEqual([['Phone', 150], ['Desktop', 50], ['Tablet', 5]]);
    expect(f['growth.returning']).toEqual([['New', 150], ['Returning', 55]]);
    expect(f['growth.site.pages']).toEqual([['/join', 300], ['/how', 40]]);
    // the hour of the week: every visit at 9, so each day's 9 o'clock holds a seventh
    expect(f['growth.heat']).toHaveLength(7);
    expect(f['growth.heat'][0].v[9]).toBeCloseTo(4 / 28, 6);
    expect(f['growth.heat'].reduce((a: number, d: any) => a + d.v.reduce((x: number, y: number) => x + y, 0), 0)).toBeCloseTo(1, 6);
    expect(f['growth.weekly.visits_by_source'].Posters).toEqual(Array(12).fill(30));
    expect(f['growth.phone_share'].slice(-2)).toEqual([73.2, 73.2]);
    // each tagged campaign of the 12 weeks: its type from its source and medium, its 30 days, the days it ran
    expect(f['growth.campaigns']).toEqual([
      { name: 'fall-market', source: 'instagram', medium: 'paid', type: 'Ads', visits: 40, joins: 3, first: '2026-10-10', last: '2026-10-24' },
      { name: 'nextdoor-oct', source: 'nextdoor', medium: 'post', type: 'Social', visits: 0, joins: 0, first: '2026-09-01', last: '2026-09-20' },
    ]);
    // 150 visitors and 8 joins in the 30 days, less the tagged ones
    expect(f['growth.untagged']).toEqual([110, 5]);
  });

  test('a tagged campaign’s type', () => {
    expect([
      ['poster', 'qr'],
      ['instagram', 'cpc'],
      ['newsletter', 'referral'],
      ['tiktok', 'reel'],
      ['flyer', 'print'],
    ].map(([s, m]) => campaignType(s, m))).toEqual(['Posters', 'Ads', 'Referrals', 'Social', 'Other']);
  });

  test('past the most events read, bounces and times aren’t measured', async () => {
    manyEvents = true;
    try {
      expect(await runFeed(db, siteFeed(ENV, umami, () => NOW))).toBe('ok');
    } finally {
      manyEvents = false;
    }
    const f = (await feedRows(db)).get('site')!.figures;
    expect(f['growth.landing']).toEqual([['/join', 120, 8, null, null], ['/', 60, 0, null, null]]);
    expect(f['growth.bounced']).toBeNull();
    expect(f['growth.source_bounced']).toEqual({ Posters: null, Direct: null, Social: null, Search: null });
    // and back to measured, for the sections read below
    expect(await runFeed(db, siteFeed(ENV, umami, () => NOW))).toBe('ok');
  });
});

describe('both sites', () => {
  test('the figures are the two together, and each site’s own side by side', async () => {
    asked.length = 0;
    expect(await runFeed(db, siteFeed({ ...ENV, UMAMI_COOP_WEBSITE_ID: 'coop-1' }, umami, () => NOW))).toBe('ok');
    // each read asked once per website, though the sites together and each on its own want it
    const paths = asked.map((u) => u.pathname + u.search);
    expect(new Set(paths).size).toBe(paths.length);
    expect(new Set(asked.map((u) => u.pathname.split('/')[3]))).toEqual(new Set(['site-1', 'coop-1']));
    const f = (await feedRows(db)).get('site')!.figures;
    // the stand-in answers the same for both: every count doubles, every share stays
    expect(f.range.week).toMatchObject({ visits: 1400, prevVisits: 1120, delta: '+25.0% on the 7 days before', page: ['/join', 240] });
    expect(f.range.week.src).toEqual([60, 100, 40, 100]);
    expect(f['growth.sources_30d']).toEqual([['Posters', 60, 12, 0], ['Direct', 100, 4, 0], ['Social', 40, 0, 0], ['Search', 100, 0, 0]]);
    expect(f['growth.referrers']).toEqual([['google.com', 100], ['instagram.com', 40], ['someblog.net', 10]]);
    // the two sites' events side by side: the same bounces and times
    expect(f['growth.landing']).toEqual([['/join', 240, 16, 0, 40], ['/', 120, 0, 100, null]]);
    expect(f['growth.bounced']).toBe(50);
    expect(f['growth.heat'][0].v[9]).toBeCloseTo(4 / 28, 6);
    expect(f['growth.returning']).toEqual([['New', 300], ['Returning', 110]]);
    expect(f['growth.campaigns'][0]).toEqual({ name: 'fall-market', source: 'instagram', medium: 'paid', type: 'Ads', visits: 80, joins: 6, first: '2026-10-10', last: '2026-10-24' });
    expect(f['growth.untagged']).toEqual([220, 10]);
    // each site's own, in SITES' order: what Traffic draws for one site, not the campaigns or the ranges
    expect(f['growth.sites'].map((s: any) => s.key)).toEqual(['useclear.org', 'coop.useclear.org']);
    for (const s of f['growth.sites']) {
      expect(s.figures['growth.sources_30d']).toEqual([['Posters', 30, 6, 0], ['Direct', 50, 2, 0], ['Social', 20, 0, 0], ['Search', 50, 0, 0]]);
      expect(s.figures['growth.landing']).toEqual([['/join', 120, 8, 0, 40], ['/', 60, 0, 100, null]]);
      expect(s.figures['growth.weekly.visits_by_source'].Posters).toEqual(Array(12).fill(30));
      expect(s.figures).not.toHaveProperty('growth.campaigns');
      expect(s.figures).not.toHaveProperty('range');
    }
    // a site whose events are past the most read isn't measured, and so neither are the two together
    manyEvents = true;
    try {
      expect(await runFeed(db, siteFeed({ ...ENV, UMAMI_COOP_WEBSITE_ID: 'coop-1' }, umami, () => NOW))).toBe('ok');
    } finally {
      manyEvents = false;
    }
    expect((await feedRows(db)).get('site')!.figures['growth.bounced']).toBeNull();
    // and back to one site, for the sections read below
    expect(await runFeed(db, siteFeed(ENV, umami, () => NOW))).toBe('ok');
    expect((await feedRows(db)).get('site')!.figures['growth.sites'].map((s: any) => s.key)).toEqual(['useclear.org']);
  });

  test('only the co-op’s id set: the co-op alone', async () => {
    const { UMAMI_WEBSITE_ID: _, ...rest } = ENV;
    const feed = siteFeed({ ...rest, UMAMI_COOP_WEBSITE_ID: 'coop-1' }, umami, () => NOW);
    expect(feed.off()).toBeNull();
    expect(await runFeed(db, feed)).toBe('ok');
    expect((await feedRows(db)).get('site')!.figures['growth.sites'].map((s: any) => s.key)).toEqual(['coop.useclear.org']);
    expect(await runFeed(db, siteFeed(ENV, umami, () => NOW))).toBe('ok');
  });
});

describe('Growth and Home, live', () => {
  beforeAll(async () => {
    process.env.PROVIDER_GROWTH = 'live';
    // the form submissions this week and the week before
    const add = (form: string, at: string) =>
      db.query(`INSERT INTO command.form_submissions (first_name, last_name, email, form, city, source, received_at, status, live) VALUES ('A', 'B', 'a@b.test', $1, 'Redlands', 'Website', $2, 'New', true)`, [form, at]);
    await add('Waitlist', '2026-10-24T10:00:00Z');
    await add('Waitlist', '2026-10-22T10:00:00Z');
    await add('Shop enquiry', '2026-10-21T10:00:00Z');
    await add('Waitlist', '2026-10-15T10:00:00Z');
    await add('Waitlist', '2026-10-14T10:00:00Z');
    await db.query(`INSERT INTO command.waitlist (email, name, joined_at) VALUES ('w1@x.test', 'W', '2026-10-22T10:00:00Z'), ('w2@x.test', 'W', '2026-10-01T10:00:00Z')`);
  });
  const read = () => growthSection(db, { level: TOTALS, reveal: false, now: new Date(NOW) }) as Promise<any>;

  test('the ranges: the site’s visits, with Command’s forms, poster scans and the join rate before', async () => {
    const g = await read();
    const r = g.figures['growth.range'];
    expect(r.week).toMatchObject({ visits: 700, forms: [2, 1, 0, 0], scans: 30, top: [], act: 0 });
    // 2 joins in the 560 visits of the 7 days before
    expect(r.week.joinPrev).toBe(0.4);
    expect(r.today.forms).toEqual([1, 0, 0, 0]);
    expect(r.week.prevVisits).toBeUndefined();
    expect(g.figures['growth.referrers']).toEqual([['google.com', 50], ['instagram.com', 20], ['someblog.net', 5]]);
    // the seed's sample submissions aren't counted or listed: only what the site sent
    const listed: any = await growthSection(db, { level: 2 as any, reveal: false, now: new Date(NOW) });
    expect(listed.INBOX).toHaveLength(5);
  });

  test('what campaigns cost, as recorded: who and why only above Totals', async () => {
    const [p] = (await db.query<{ id: string }>(`INSERT INTO command.people (name, email) VALUES ('Dana', 'dana@useclear.test') RETURNING id`)).rows;
    await db.query(`INSERT INTO command.campaign_costs (campaign, kind, amount_cents, spent_on, note, recorded_by) VALUES ('utm:fall-market', 'ads', 15000, '2026-10-10', 'Instagram boost', $1)`, [p.id]);
    const shown: any = await growthSection(db, { level: 2 as any, reveal: false, now: new Date(NOW) });
    expect(shown.figures['growth.campaign_costs']).toEqual([{ id: expect.any(Number), campaign: 'utm:fall-market', kind: 'ads', cents: 15000, on: Date.parse('2026-10-10T00:00:00Z'), note: 'Instagram boost', who: 'Dana' }]);
    const totals = await read();
    expect(totals.figures['growth.campaign_costs'][0]).toMatchObject({ cents: 15000, note: '', who: '' });
    await db.query('DELETE FROM command.campaign_costs');
  });

  test('each poster design is a campaign: its posters, scans, the joins its posters brought, and what came after', async () => {
    const g = await read();
    // the seed's designs, each with the posters wearing it
    expect(g.figures['growth.poster_campaigns'].length).toBeGreaterThan(0);
    expect(g.figures['growth.poster_campaigns'][0]).toMatchObject({ code: expect.any(String), posters: expect.any(Number), invited: null });
    const P = (n: number, design: string, scans: number, hung: number) => ({ n, design, scans, hung, shop: `Shop ${n}`, shopId: '', city: '', checked: 0, swap: 0, status: 'up' as const });
    const list = [P(1, 'A', 30, NOW - 20 * 86_400_000), P(2, 'A', 10, NOW - 9 * 86_400_000), P(3, 'B', 5, NOW - 2 * 86_400_000)];
    const names = [{ code: 'A', name: 'The neighbor' }, { code: 'B', name: '$10 on us' }, { code: 'C', name: 'The map' }];
    const wl = [{ poster: 'P-1', joined_at: new Date(NOW - 86_400_000) }, { poster: 'P-2', joined_at: new Date(NOW - 40 * 86_400_000) }, { poster: null, joined_at: new Date(NOW) }];
    const m = (poster: string | null, extra: object) => ({ poster, ...extra }) as any;
    // a first spend at the poster's own shop is its $10 offer; one at another shop isn't
    const members = [m('P-1', { opened: 1, activeAt: 2, spentAt: 3, spend: ' shop 1' }), m('P-2', { opened: 1, activeAt: 4, spentAt: 5, spend: 'Shop 9' }), m('P-2', {}), m(null, { opened: 1, activeAt: 2 })];
    // C wears no poster: not a campaign; the join 40 days ago is outside the 30
    expect(posterCampaigns(list, names, wl, members, NOW)).toEqual([
      { code: 'A', name: 'The neighbor', posters: 2, first: NOW - 20 * 86_400_000, visits: 40, joins: 1, invited: 3, opened: 2, active: 2, spent: 2, offers: [3] },
      { code: 'B', name: '$10 on us', posters: 1, first: NOW - 2 * 86_400_000, visits: 5, joins: 0, invited: 0, opened: 0, active: 0, spent: 0, offers: [] },
    ]);
    expect(posterCampaigns(list, names, wl, null, NOW)[0]).toMatchObject({ invited: null, active: null, offers: null });
  });

  test('the weeks of joins are the waitlist’s', async () => {
    const g = await read();
    expect(g.figures['growth.weekly.joined'].reduce((a: number, b: number) => a + b, 0)).toBe(2);
    expect(g.figures['growth.weekly.joined'].at(-1)).toBe(1);
  });

  test('Home draws the same ranges', async () => {
    const h: any = await homeSection(db, { level: TOTALS, reveal: false, now: new Date(NOW) });
    expect(h.figures['growth.range'].week).toMatchObject({ visits: 700, forms: [2, 1, 0, 0] });
  });

  test('with Members live, every section counts the member app’s members', async () => {
    process.env.PROVIDER_MEMBERS = 'live';
    const memberSource: MemberSource = {
      roster: async () => [
        { id: 1, createdAt: NOW - 86_400_000, lastSeen: null, inviteCode: null, wallets: ['0x1'], name: null, city: 'Redlands' },
        { id: 2, createdAt: NOW - 86_400_000, lastSeen: null, inviteCode: null, wallets: ['0x2'], name: null, city: 'Redlands' },
      ],
      milestones: async () => new Map([['0x1', { funded: { at: NOW - 3600e3, with: 'bank' as const } }]]),
    };
    const o = { level: TOTALS, reveal: false, now: new Date(NOW), memberSource } as const;
    const h: any = await homeSection(db, o);
    expect(h.MEMBER_SUMMARY).toEqual({ invited: 2, active: 1, opened: 1, notOpened: 0, funded: { bank: 1, five: 0, deposit: 0 } });
    expect(h.figures['members.first_spends.poster_ten']).toBe(0);
    const g: any = await growthSection(db, o);
    expect(g.MEMBER_SUMMARY).toEqual({ invited: 2, opened: 1, active: 1, funded: { Bank: 1, $5: 0, Deposit: 0 } });
    expect(g.figures['growth.range'].today.act).toBe(1);
    delete process.env.PROVIDER_MEMBERS;
    const m: any = await moneySection(db, { ...o, level: 1 as any });
    expect(m.MEMBER_SUMMARY.active).toBeGreaterThan(0);
  });
});
