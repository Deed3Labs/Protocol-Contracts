import { DAY } from '@clear/command-types';
import type { Feed } from './feeds.js';

/*
 * Site visits from Umami (Phase 9): Clear's two sites' analytics, self-hosted on Railway, read through
 * its API every 15 minutes (COMMAND_SITE_MINUTES) into the shapes Growth and Home draw. Each site is its
 * own Umami website (SITES): useclear.org, Clear Money (UMAMI_WEBSITE_ID), and coop.useclear.org, the
 * co-op's site (UMAMI_COOP_WEBSITE_ID). The figures are both sites together, and `growth.sites` has each
 * site's own, which Growth's Traffic draws side by side. Command signs in as a view-only Umami user
 * (UMAMI_USERNAME, UMAMI_PASSWORD) at UMAMI_API_URL, one that can see both websites. Joins are the
 * sites' "Join" event, which their forms send when the waitlist has kept the answer.
 *
 * Every visitor falls in one of the prototype's four sources: Posters (a poster's QR carries
 * utm_source=poster), Search and Social by the referring site, and Direct, which is everyone else.
 * Umami's breakdowns count visitors (distinct sessions), so the visits here are visitors; a website's
 * sessions are its own, so a person on both sites counts on each.
 * Written against Umami v3.4.
 */

type Env = Record<string, string | undefined>;
type XY = { x: string | null; y: number | string };
type Stats = { pageviews: number | string; visitors: number | string; visits: number | string };

/** Umami's browser metric as Traffic draws it: the top three by visits, then everything else as Other (when there is any). */
const BROWSER_NAMES: Record<string, string> = { chrome: 'Chrome', 'crios': 'Chrome', safari: 'Safari', ios: 'Safari', 'ios-webview': 'Safari', firefox: 'Firefox', fxios: 'Firefox', edge: 'Edge', 'edge-chromium': 'Edge', samsung: 'Samsung Internet', opera: 'Opera', 'chromium-webview': 'Android WebView' };
export function browserRows(rows: Array<{ x?: string | null; y?: number | string }>): Array<[string, number]> {
  const by = new Map<string, number>();
  for (const r of rows) {
    const k = BROWSER_NAMES[String(r.x ?? '').toLowerCase()] ?? (r.x ? String(r.x) : 'Other');
    by.set(k, (by.get(k) ?? 0) + Number(r.y ?? 0));
  }
  const all = [...by].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const top = all.slice(0, 3);
  const rest = all.slice(3).reduce((a, [, v]) => a + v, 0);
  return rest ? [...top, ['Other', rest]] : top;
}

export const SOURCES = ['Posters', 'Direct', 'Social', 'Search'] as const;
const SEARCH = /google|bing|duckduckgo|yahoo|ecosia|brave|baidu|yandex|startpage/i;
const SOCIAL = /instagram|facebook|fb\b|tiktok|nextdoor|twitter|^x$|x\.com|t\.co|reddit|linkedin|youtube|threads|pinterest|snapchat|whatsapp|bluesky/i;
/** A visit's source, as the prototype groups them. */
export const sourceOf = (s: string) => (/poster/i.test(s) ? 'Posters' : SEARCH.test(s) ? 'Search' : SOCIAL.test(s) ? 'Social' : 'Direct');
/** A tagged campaign's type, from its utm_source and utm_medium: posters, paid ads, referrals, social, or other. */
export const campaignType = (source: string, medium: string) => {
  const both = `${source} ${medium}`;
  if (/poster|\bqr\b/i.test(both)) return 'Posters';
  if (/paid|cpc|ppc|\bads?\b|display|sponsored/i.test(medium)) return 'Ads';
  if (/referr|refer|invite/i.test(both)) return 'Referrals';
  if (SOCIAL.test(source) || /social/i.test(medium)) return 'Social';
  return 'Other';
};
/** The most campaigns read each sync: each costs three more calls. */
const CAMPAIGNS = 12;

/** One of Umami's raw events (GET /api/websites/:id/events): a page view (type 1) or a custom event (type 2). */
export type SiteEvent = { sessionId: string; createdAt: string; urlPath?: string | null; urlQuery?: string | null; referrerDomain?: string | null; eventType: number; eventName?: string | null };
/**
 * Umami's visits (v3, /api/send): a visit's id is its session and the clock hour it started in, and it
 * lasts 30 minutes from that start however busy it is; the next event after that starts a new visit, in
 * its own hour. Two visits begun in the same hour share an id, so Umami counts them as one, and so do we.
 * The events list doesn't give the id; this rebuilds it. (A reload that loses the tracker's memory and
 * crosses into the next hour within the 30 minutes gets a new id from Umami; here it stays in its visit.)
 */
const VISIT_LENGTH = 30 * 60_000;
const HOUR = 3_600_000;
/** The most events read each sync, a thousand at a time: past it, bounces and times aren't measured. */
const EVENTS = 20_000;

/**
 * Bounces and time on page from the raw events: Umami's own figures for one page count only that
 * page's events, so they can't say either. A visit bounced when it saw one page and did nothing else
 * (no Join, no other event). A page's time runs from its view to whatever the visit did next, so a
 * visit's last page has none unless the site sends an event as the person leaves; a page nobody
 * moved on from has no time at all (null), not zero. A "Leave" event (sent as the page closes) gives the
 * last page its time without counting as something the visit did.
 */
export function visitStats(events: SiteEvent[]) {
  const bySession = new Map<string, SiteEvent[]>();
  for (const e of events) if (e.sessionId) (bySession.get(e.sessionId) ?? bySession.set(e.sessionId, []).get(e.sessionId)!).push(e);
  const pages = new Map<string, { visits: number; bounces: number; secs: number; timed: number }>();
  const page = (k: string) => pages.get(k) ?? pages.set(k, { visits: 0, bounces: 0, secs: 0, timed: 0 }).get(k)!;
  const channels = new Map<string, { visits: number; bounces: number }>();
  let visits = 0,
    bounces = 0;
  for (const list of bySession.values()) {
    const evs = list.map((e) => ({ ...e, at: Date.parse(e.createdAt) })).filter((e) => Number.isFinite(e.at)).sort((a, b) => a.at - b.at);
    // into Umami's visits, by the hour each one started in
    const byVisit = new Map<number, (typeof evs[number] & { start: number })[]>();
    let start = -Infinity;
    for (const e of evs) {
      if (e.at - start > VISIT_LENGTH) start = e.at;
      const key = Math.floor(start / HOUR);
      (byVisit.get(key) ?? byVisit.set(key, []).get(key)!).push({ ...e, start });
    }
    for (const run of byVisit.values()) {
      const views = run.filter((e) => e.eventType === 1);
      if (!views.length) continue;
      // a "Leave" event only marks when the person left: it ends the page's time, it isn't doing something
      const bounced = views.length === 1 && run.every((e) => e.eventType === 1 || e.eventName === 'Leave');
      const first = views[0];
      const entry = page(first.urlPath || '/');
      entry.visits++;
      if (bounced) entry.bounces++;
      const utm = new URLSearchParams(first.urlQuery ?? '').get('utm_source') ?? '';
      const src = sourceOf(utm) === 'Posters' ? 'Posters' : sourceOf(first.referrerDomain ?? '');
      const ch = channels.get(src) ?? channels.set(src, { visits: 0, bounces: 0 }).get(src)!;
      ch.visits++;
      visits++;
      if (bounced) {
        ch.bounces++;
        bounces++;
      }
      // each view's time: until the visit's next event, page view or not, within the same 30 minutes
      // (two visits that share an hour aren't timed across the gap between them)
      for (const v of views) {
        const next = run[run.indexOf(v) + 1];
        if (!next || next.start !== v.start) continue;
        const p = page(v.urlPath || '/');
        p.secs += Math.round((next.at - v.at) / 1000);
        p.timed++;
      }
    }
  }
  const pct = (b: number, v: number) => (v ? Math.round((b / v) * 100) : null);
  return {
    bounced: pct(bounces, visits),
    page: (k: string) => {
      const p = pages.get(k);
      return { bounced: p ? pct(p.bounces, p.visits) : null, secs: p?.timed ? Math.round(p.secs / p.timed) : null };
    },
    channel: (k: string) => {
      const c = channels.get(k);
      return c ? pct(c.bounces, c.visits) : null;
    },
  };
}

/** The page's three cities, then everyone else. */
export const TOP_CITIES = ['Redlands', 'San Bernardino', 'Riverside'];

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayMon = (t: number) => `${new Date(t).getUTCDate()} ${MON[new Date(t).getUTCMonth()]}`;
const dowDay = (t: number) => `${DOW[new Date(t).getUTCDay()]} ${new Date(t).getUTCDate()}`;
const pctDelta = (now: number, prev: number, on: string) => (prev ? `${now >= prev ? '+' : '−'}${Math.abs(((now - prev) / prev) * 100).toFixed(1)}% on ${on}` : `No visits ${on} to compare`);

/** Clear's sites, each its own Umami website, in the order Growth lists them; a site whose id isn't set isn't read. */
export const SITES = [
  { key: 'useclear.org', env: 'UMAMI_WEBSITE_ID' },
  { key: 'coop.useclear.org', env: 'UMAMI_COOP_WEBSITE_ID' },
] as const;
export type SiteKey = (typeof SITES)[number]['key'];

/**
 * Command's view-only sign-in to Umami (UMAMI_API_URL, UMAMI_USERNAME, UMAMI_PASSWORD), shared by the
 * feeds and the real-time view: `get` reads any API path; `sites` are the SITES whose ids are set, and
 * `websiteOf(id)` reads one website's own paths (`websiteOf(id)('metrics', …)` is /api/websites/<id>/metrics).
 */
export function umamiClient(env: Env = process.env, f: typeof fetch = fetch) {
  const base = (env.UMAMI_API_URL?.trim() || '').replace(/\/+$/, '');
  const sites = SITES.flatMap((s) => {
    const id = env[s.env]?.trim();
    return id ? [{ key: s.key as SiteKey, id }] : [];
  });
  const user = env.UMAMI_USERNAME?.trim();
  const pass = env.UMAMI_PASSWORD;
  // one sign-in shared by the calls that run at once
  let token: Promise<string> | null = null;
  const login = async () => {
    const r = await f(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: user, password: pass }) });
    if (!r.ok) throw new Error(`Umami sign-in ${r.status}`);
    const b = (await r.json()) as { token?: string };
    if (!b.token) throw new Error('Umami gave no token: turn two-factor off for Command’s user');
    return b.token;
  };
  // a token lasts until Umami restarts or the password changes: on a 401, sign in again once
  const get = async <T>(path: string, params: Record<string, string | number | undefined>): Promise<T> => {
    const qs = new URLSearchParams(Object.entries(params).flatMap(([k, v]): [string, string][] => (v == null || v === '' ? [] : [[k, String(v)]])));
    for (let again = true; ; again = false) {
      const signedIn = (token ??= login());
      const t = await signedIn.catch((e) => {
        if (token === signedIn) token = null;
        throw e;
      });
      const r = await f(`${base}${path}?${qs}`, { headers: { Authorization: `Bearer ${t}` } });
      if (r.status === 401 && again) {
        if (token === signedIn) token = null;
        continue;
      }
      if (!r.ok) throw new Error(`Umami ${r.status}: ${(await r.text().catch(() => '')).slice(0, 300)}`);
      return (await r.json()) as T;
    }
  };
  const websiteOf =
    (id: string) =>
    <T>(path: string, params: Record<string, string | number | undefined>) =>
      get<T>(`/api/websites/${id}/${path}`, params);
  return {
    sites,
    off: () => (!base || !sites.length ? 'UMAMI_API_URL and UMAMI_WEBSITE_ID aren’t set' : !user || !pass ? 'UMAMI_USERNAME and UMAMI_PASSWORD aren’t set' : null),
    get,
    websiteOf,
  };
}

type Params = Record<string, string | number>;
/** The Umami reads Growth's figures are made from: one website's, or several merged into one. */
export interface SiteReads {
  metrics(type: string, from: number, to: number, extra?: Params): Promise<XY[]>;
  stats(from: number, to: number, extra?: Params): Promise<Stats>;
  /** Visitors per hour or day ("pageviews"' sessions). */
  sessions(from: number, to: number, unit: 'hour' | 'day', extra?: Params): Promise<XY[]>;
  /** The raw events, newest first; null past EVENTS of them, which would pass for the whole range. */
  events(from: number, to: number): Promise<SiteEvent[] | null>;
}

const num = (v: number | string | undefined) => Number(v ?? 0) || 0;
// [from, to): whole UTC days, the end exclusive
const spanOf = (from: number, to: number) => ({ startAt: from, endAt: to - 1 });

/** One website's reads, each asked once a sync however many figures want it (the sites together ask the same). */
export function siteReads(get: <T>(path: string, params: Record<string, string | number | undefined>) => Promise<T>): SiteReads {
  const memo = new Map<string, Promise<unknown>>();
  const once = <T>(key: unknown[], read: () => Promise<T>): Promise<T> => {
    const k = JSON.stringify(key);
    if (!memo.has(k)) memo.set(k, read());
    return memo.get(k) as Promise<T>;
  };
  return {
    metrics: (type, from, to, extra = {}) => once(['m', type, from, to, extra], () => get<XY[]>('metrics', { type, ...spanOf(from, to), limit: 500, ...extra })),
    stats: (from, to, extra = {}) => once(['s', from, to, extra], () => get<Stats>('stats', { ...spanOf(from, to), ...extra })),
    sessions: (from, to, unit, extra = {}) =>
      once(['p', from, to, unit, extra], () => get<{ sessions: XY[] }>('pageviews', { ...spanOf(from, to), unit, timezone: 'UTC', ...extra }).then((r) => r.sessions)),
    events: (from, to) =>
      once(['e', from, to], async () => {
        const out: SiteEvent[] = [];
        for (let page = 1; ; page++) {
          const r = await get<{ data: SiteEvent[]; count: number | string }>('events', { ...spanOf(from, to), page, pageSize: 1000 });
          if (num(r.count) > EVENTS) return null;
          out.push(...r.data);
          if (r.data.length < 1000 || out.length >= num(r.count)) return out;
        }
      }),
  };
}

/** Rows with the same label added together, most first, cut to `limit`. */
const addRows = (lists: XY[][], limit = Infinity): XY[] => {
  const by = new Map<string | null, number>();
  for (const l of lists) for (const r of l) by.set(r.x, (by.get(r.x) ?? 0) + num(r.y));
  return [...by].map(([x, y]) => ({ x, y })).sort((a, b) => b.y - a.y).slice(0, limit);
};
/** Several websites' reads as one: counts added, events side by side (their sessions are their own). */
export function mergedReads(all: SiteReads[]): SiteReads {
  if (all.length === 1) return all[0];
  return {
    metrics: async (type, from, to, extra = {}) => addRows(await Promise.all(all.map((r) => r.metrics(type, from, to, extra))), Number(extra.limit ?? 500)),
    stats: async (from, to, extra) => {
      const s = await Promise.all(all.map((r) => r.stats(from, to, extra)));
      const add = (k: keyof Stats) => s.reduce((a, x) => a + num(x[k]), 0);
      return { pageviews: add('pageviews'), visitors: add('visitors'), visits: add('visits') };
    },
    // the same hours and days on every website: added slot by slot
    sessions: async (from, to, unit, extra) => addRows(await Promise.all(all.map((r) => r.sessions(from, to, unit, extra)))).sort((a, b) => String(a.x).localeCompare(String(b.x))),
    events: async (from, to) => {
      const e = await Promise.all(all.map((r) => r.events(from, to)));
      // a session is one website's: each site's kept apart, should two ever share an id
      return e.some((x) => x === null) ? null : e.flatMap((list, i) => list!.map((ev) => ({ ...ev, sessionId: ev.sessionId && `${i}:${ev.sessionId}` })));
    },
  };
}

/** Each site's own figures in `growth.sites`: what Traffic draws for one site. */
const PER_SITE = [
  'growth.weekly.visits_by_source',
  'growth.cities',
  'growth.sources_30d',
  'growth.bounced',
  'growth.source_bounced',
  'growth.referrers',
  'growth.landing',
  'growth.heat',
  'growth.devices',
  'growth.browsers',
  'growth.phone_share',
  'growth.returning',
  'growth.visitors_ratio',
  'growth.site.pages',
] as const;

/** Growth's figures from one website's reads, or from the sites' merged. */
async function figuresOf(api: SiteReads, t: number): Promise<Record<string, unknown>> {
  const n = num;
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const JOIN = { event: 'Join' };
  const { metrics, stats } = api;
  const events = (from: number, to: number) => api.events(from, to);
  /** Visitors per hour or per day, in the slots asked for ("2026-10-24 09", "2026-10-24"). */
  const series = async (from: number, to: number, unit: 'hour' | 'day', slots: string[]) => {
    const sessions = await api.sessions(from, to, unit);
    const by = new Map(sessions.map((p) => [String(p.x).replace('T', ' ').slice(0, unit === 'hour' ? 13 : 10), n(p.y)]));
    return slots.map((s) => by.get(s) ?? 0);
  };
  /** Visitors by source, in SOURCES' order: posters by their UTM tag, search and social by the referring site, the rest direct. */
  const sources = async (from: number, to: number, extra: Params = {}) => {
    const [st, refs, utm] = await Promise.all([stats(from, to, extra), metrics('referrer', from, to, extra), metrics('utmSource', from, to, extra)]);
    const posters = sum(utm.filter((r) => sourceOf(r.x ?? '') === 'Posters').map((r) => n(r.y)));
    const social = sum(refs.filter((r) => r.x && sourceOf(r.x) === 'Social').map((r) => n(r.y)));
    const search = sum(refs.filter((r) => r.x && sourceOf(r.x) === 'Search').map((r) => n(r.y)));
    return [posters, Math.max(0, n(st.visitors) - posters - social - search), social, search];
  };
  const today = Math.floor(t / DAY) * DAY;
  const split = async (from: number, to: number) => {
    const [src, city, page] = await Promise.all([sources(from, to), metrics('city', from, to), metrics('entry', from, to, { limit: 1 })]);
    const total = sum(src);
    const c = TOP_CITIES.map((k) => sum(city.filter((r) => r.x === k).map((r) => n(r.y))));
    return { src, cities: [...c, Math.max(0, total - sum(c))], page: page[0] ? [page[0].x ?? '/', n(page[0].y)] : ['/', 0] };
  };

  // today by the hour so far, against the same day last week
  const hourNow = new Date(t).getUTCHours();
  const hours = (d: number) => Array.from({ length: hourNow + 1 }, (_, h) => `${iso(d)} ${String(h).padStart(2, '0')}`);
  const [todaySpark, todayPrev, todaySplit] = await Promise.all([
    series(today, today + DAY, 'hour', hours(today)),
    series(today - 7 * DAY, today - 6 * DAY, 'hour', hours(today - 7 * DAY)),
    split(today, today + DAY),
  ]);
  // the last 7 and 30 days by the day, against the period before
  const dayList = (end: number, k: number) => Array.from({ length: k }, (_, i) => iso(end - (k - 1 - i) * DAY));
  const back = (k: number, before = 0) => [today - (k - 1 + before) * DAY, today + DAY - before * DAY] as const;
  const [weekSpark, weekPrev, weekSplit, monthSpark, monthPrev, monthSplit] = await Promise.all([
    series(...back(7), 'day', dayList(today, 7)),
    series(...back(7, 7), 'day', dayList(today - 7 * DAY, 7)),
    split(...back(7)),
    series(...back(30), 'day', dayList(today, 30)),
    series(...back(30, 30), 'day', dayList(today - 30 * DAY, 30)),
    split(...back(30)),
  ]);
  const weekday = DAYS[new Date(today).getUTCDay()];
  const range = {
    today: { name: 'Today', visits: sum(todaySpark), delta: pctDelta(sum(todaySpark), sum(todayPrev.slice(0, todaySpark.length)), `last ${weekday}`), axis: ['00:00', `${String(Math.floor(hourNow / 2)).padStart(2, '0')}:00`, 'Now'], spark: todaySpark, prev: todayPrev, prevName: `Last ${weekday.slice(0, 3)}`, prevVisits: sum(todayPrev), ...todaySplit },
    week: { name: '7 days', visits: sum(weekSpark), delta: pctDelta(sum(weekSpark), sum(weekPrev), 'the 7 days before'), axis: [dowDay(today - 6 * DAY), dowDay(today - 3 * DAY), dowDay(today)], spark: weekSpark, prev: weekPrev, prevName: '7 days before', prevVisits: sum(weekPrev), ...weekSplit },
    month: { name: '30 days', visits: sum(monthSpark), delta: pctDelta(sum(monthSpark), sum(monthPrev), 'the 30 days before'), axis: [dayMon(today - 29 * DAY), dayMon(today - 15 * DAY), dayMon(today)], spark: monthSpark, prev: monthPrev, prevName: '30 days before', prevVisits: sum(monthPrev), ...monthSplit },
  };

  const [from30, to30] = back(30);
  // the last 12 weeks, each the 7 days to a day of today's week
  const weeks = Array.from({ length: 12 }, (_, i) => back(7, (11 - i) * 7));
  // a join's source and landing page: the Join event's own referrer, UTM tag and page
  const [src30, srcJoins, cities, refs, landing, landingJoins, devices, pages, heatRows, weekSrc, weekDev, agg, vs, browsers] = await Promise.all([
    sources(from30, to30),
    sources(from30, to30, JOIN),
    metrics('city', from30, to30, { limit: 12 }),
    metrics('referrer', from30, to30, { limit: 20 }),
    metrics('entry', from30, to30, { limit: 8 }),
    metrics('entry', from30, to30, JOIN),
    metrics('device', from30, to30),
    metrics('path', from30, to30, { limit: 6 }),
    api.sessions(today - 27 * DAY, today + DAY, 'hour'),
    Promise.all(weeks.map(([a, b]) => sources(a, b))),
    Promise.all(weeks.map(([a, b]) => metrics('device', a, b))),
    stats(from30, to30),
    // bounces and time on page: without them (an Umami user that can’t see events, or more than EVENTS) the page says so, not 0
    events(from30, to30).then((e) => (e ? visitStats(e) : null), () => null),
    // the browsers visits came in on (Traffic → Devices); none if Umami won't say
    metrics('browser', from30, to30, { limit: 8 }).catch(() => [] as XY[]),
  ]);
  // each hour of the week's share of the last 4 weeks' visitors, Monday first
  const heatTotal = sum(heatRows.map((r) => n(r.y))) || 1;
  const at = (r: XY) => new Date(String(r.x).replace(' ', 'T').replace(/Z?$/, 'Z'));
  const heat = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => ({
    d,
    v: Array.from({ length: 24 }, (_, h) => sum(heatRows.filter((r) => DOW[at(r).getUTCDay()] === d && at(r).getUTCHours() === h).map((r) => n(r.y))) / heatTotal),
  }));
  const bySource = Object.fromEntries(SOURCES.map((k, i) => [k, weekSrc.map((w) => w[i])]));
  const phone = (rows: XY[]) => sum(rows.filter((r) => /mobile|phone/i.test(r.x ?? '')).map((r) => n(r.y)));
  const phoneShare = weekDev.map((rows) => {
    const all = sum(rows.map((r) => n(r.y)));
    return all ? Math.round((phone(rows) / all) * 1000) / 10 : 0;
  });
  const device = (re: RegExp) => sum(devices.filter((r) => re.test(r.x ?? '')).map((r) => n(r.y)));
  const pageJoin = new Map(landingJoins.map((r) => [r.x, n(r.y)]));
  const visitors = n(agg.visitors),
    visits = n(agg.visits);

  // the tagged campaigns of the last 12 weeks (utm_campaign): each one's 30-day visitors and joins, where it
  // was shared (its commonest source and medium), and the first and last day it brought anyone
  const [from84, to84] = back(84);
  const [named, named30, namedJoins] = await Promise.all([
    metrics('utmCampaign', from84, to84, { limit: CAMPAIGNS }),
    metrics('utmCampaign', from30, to30),
    metrics('utmCampaign', from30, to30, JOIN),
  ]);
  const v30 = new Map(named30.map((r) => [r.x, n(r.y)]));
  const j30 = new Map(namedJoins.map((r) => [r.x, n(r.y)]));
  const campaigns = await Promise.all(
    named
      .filter((r) => r.x)
      .map(async (r) => {
        const tag = { utmCampaign: r.x! };
        const [src, med, ran] = await Promise.all([
          metrics('utmSource', from84, to84, { ...tag, limit: 1 }),
          metrics('utmMedium', from84, to84, { ...tag, limit: 1 }),
          api.sessions(from84, to84, 'day', tag).then((x) => x.filter((p) => n(p.y) > 0).map((p) => String(p.x).slice(0, 10)).sort()),
        ]);
        const source = src[0]?.x ?? '',
          medium = med[0]?.x ?? '';
        return { name: r.x!, source, medium, type: campaignType(source, medium), visits: v30.get(r.x) ?? 0, joins: j30.get(r.x) ?? 0, first: ran[0] ?? null, last: ran[ran.length - 1] ?? null };
      }),
  );
  const joins30 = sum(srcJoins);

  return {
    range,
    'growth.weekly.visits_by_source': bySource,
    'growth.cities': Object.fromEntries(cities.filter((r) => r.x).map((r) => [r.x, n(r.y)])),
    'growth.sources_30d': SOURCES.map((k, i) => [k, src30[i], srcJoins[i], 0]),
    // the share of visits that bounced, all and by source (null: not measured)
    'growth.bounced': vs?.bounced ?? null,
    'growth.source_bounced': Object.fromEntries(SOURCES.map((k) => [k, vs ? vs.channel(k) : null])),
    // Umami keeps the referring site already, not its full address
    'growth.referrers': refs.filter((r) => r.x).map((r) => [String(r.x).replace(/^www\./, ''), n(r.y)]).slice(0, 6),
    // each landing page's entries, joins, share bounced and average seconds on it (nulls: not measured)
    'growth.landing': landing.map((r) => {
      const p = vs?.page(r.x ?? '/');
      return [r.x ?? '/', n(r.y), pageJoin.get(r.x) ?? 0, p?.bounced ?? null, p?.secs ?? null];
    }),
    'growth.heat': heat,
    'growth.devices': [['Phone', device(/mobile|phone/i)], ['Desktop', device(/desktop|laptop/i)], ['Tablet', device(/tablet/i)]],
    // the top three browsers by visits, the rest as Other
    'growth.browsers': browserRows(browsers),
    'growth.phone_share': phoneShare,
    // a visit by someone already counted in the 30 days is the closest to returning
    'growth.returning': [['New', visitors], ['Returning', Math.max(0, visits - visitors)]],
    'growth.visitors_ratio': visits ? Math.round((visitors / visits) * 100) / 100 : 0,
    'growth.site.pages': pages.map((r) => [r.x ?? '/', n(r.y)]),
    'growth.campaigns': campaigns,
    // everyone the campaigns don't account for, as visitors and joins in the 30 days
    'growth.untagged': [Math.max(0, visitors - sum(campaigns.map((c) => c.visits))), Math.max(0, joins30 - sum(campaigns.map((c) => c.joins)))],
  };
}

export function siteFeed(env: Env = process.env, f: typeof fetch = fetch, now = () => Date.now()): Feed {
  const umami = umamiClient(env, f);
  return {
    id: 'site',
    everyMs: (Number(env.COMMAND_SITE_MINUTES) > 0 ? Number(env.COMMAND_SITE_MINUTES) : 15) * 60_000,
    off: umami.off,
    async sync() {
      const t = now();
      // each site's reads, asked once: the sites together and each on its own share them
      const sites = umami.sites.map((s) => ({ key: s.key, reads: siteReads(umami.websiteOf(s.id)) }));
      const [all, ...each] = await Promise.all([figuresOf(mergedReads(sites.map((s) => s.reads)), t), ...sites.map((s) => figuresOf(s.reads, t))]);
      return {
        figures: {
          ...all,
          // each site's own, for Traffic's side by side: in SITES' order
          'growth.sites': sites.map((s, i) => ({ key: s.key, figures: Object.fromEntries(PER_SITE.map((k) => [k, each[i][k]])) })),
        },
      };
    },
  };
}
