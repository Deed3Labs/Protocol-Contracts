// @ts-nocheck: reads the section data the API fills, which is untyped, as the sections are.
import { BOARDS, CITY_V, COHORTS, DESIGNS, HEAT, LANDING, OTHERS, POSTERS, SHOPS, SRC30, W_ACT, W_INV, W_JOIN, W_SRC, vars } from './data';

/*
 * Growth's datasets, live (growth2.tsx reads these in place of the reference's when REAL): built from what
 * the API's growth section sends (live/sections.ts fills ./data from it). What the API doesn't measure yet
 * is zero or empty, never the reference's figures; docs/ui-redesign-plan.md lists each gap:
 * invites, opens and first spends by source, city, shop and design; weekly opens and first spends;
 * bounce and time on page; browsers; what campaigns cost; the waitlist's people.
 * Traffic's Right now reads GET /growth/now itself (growth2.tsx, pollNow).
 *
 * The visits are Clear's two sites', useclear.org and coop.useclear.org, each its own Umami website: the
 * site feed sends them together and each site's own (growth.sites). Traffic shows the two side by side
 * (SITES), and its property switch draws one site alone: growthLive(lens) then builds Traffic's visit
 * datasets from that site's figures, and everything that isn't a site visit (joins, invites, members,
 * campaigns) stays whole.
 */

/** Each site's name beside its address, and its colour in Traffic, in the order the feed lists them. */
export const SITE_NAMES: Record<string, string> = { 'useclear.org': 'Clear Money', 'coop.useclear.org': 'The co-op' };
const SITE_COLS = ['var(--fg)', 'var(--land)', 'var(--live)'];

/** The days the page draws: twelve weeks to today, as the API's weekly figures count them. */
const DAYS = 12 * 7 - 1;

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** The batches an invite week came from, as the grid labels it; 0 is an account opened without an invite. */
const batchName = (bs) => {
  const n = bs.filter((b) => b > 0);
  const name = !n.length ? '' : n.length === 1 ? `Batch ${n[0]}` : `Batches ${n[0]}–${n[n.length - 1]}`;
  return bs.includes(0) ? (name ? `${name} + no invite` : 'No invite') : name;
};

/** Cohorts' invite weeks (the API's growth.invite_weeks), as renderCohorts reads them: day indexes against `start`, shares of the activated. */
function cohortsLive(c, start) {
  const pc = (v, of) => (of ? Math.round((v / of) * 1000) / 10 : 0);
  return {
    COH: (c?.weeks ?? []).map((w) => {
      const d = new Date(w.start);
      return {
        d: Math.round((w.start - start.getTime()) / 864e5),
        n: `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`,
        b: batchName(w.batches),
        inv: w.inv,
        act: w.act,
        open: w.open,
        keep: pc(w.keep, w.act),
        spent: pc(w.spent, w.act),
        actBy: w.actBy,
        spentBy: w.spentBy,
      };
    }),
    COH_TT: c?.tt ?? [0, 0, 0, 0, 0, 0],
    // how they funded: label, activated, still active %, colour (the reference's three)
    COH_HOW: (c?.how ?? []).map(([n, a, k], i) => [n === 'Deposit' ? 'Direct deposit' : n === 'Bank' ? 'Connected a bank' : 'Spent $5', a, a ? Math.round((k / a) * 100) : 0, ['var(--fg)', 'var(--land)', 'var(--live)'][i]]),
    COH_MEDIAN: c?.medianDays ?? null,
  };
}

/** The apps' own usage (the API's growth.apps, from Umami), as renderApps reads it: day-indexed against `start`, features as shares of the week's visitors. */
function appsLive(a, start) {
  const days = (u) => {
    const out = new Array(DAYS + 1).fill(0);
    (u?.daily ?? []).forEach((v, i) => {
      const d = Math.round((a.from + i * 864e5 - start.getTime()) / 864e5);
      if (d >= 0 && d <= DAYS) out[d] = v;
    });
    return out;
  };
  const week = (u) => u?.week ?? { visitors: 0, visits: 0 };
  const feats = (u) => (u?.feats ?? []).map(([n, v, s]) => [n, u.week.visitors ? Math.min(100, Math.round((v / u.week.visitors) * 100)) : 0, s]);
  // an error as its kind and page ("TypeError on /send"), most first; nobody owns one yet
  const errs = (u, app) =>
    (u?.errors ?? []).map(([t, n]) => {
      const [page, kind] = t.split(' · ');
      return { t: kind ? `${kind} on ${page}` : t, app, n, sev: n >= 10 ? 'absent' : n >= 3 ? 'underway' : 'live', own: null, prog: null };
    });
  return {
    APPS_ON: { member: !!a?.member, merchant: !!a?.merchant },
    AD: { m: days(a?.member), s: days(a?.merchant) },
    AWEEK: { member: week(a?.member), merchant: week(a?.merchant) },
    FEAT: { member: feats(a?.member), merchant: feats(a?.merchant) },
    ERRS: [...errs(a?.member, 'member'), ...errs(a?.merchant, 'merchant')].sort((x, y) => y.n - x.n),
  };
}

/** One site's 30 days as Traffic's side by side draws them. */
function siteCard(s, i) {
  const f = s.figures ?? {};
  const src = f['growth.sources_30d'] ?? [];
  const visits = src.reduce((a, r) => a + r[1], 0),
    joins = src.reduce((a, r) => a + r[2], 0);
  const top = src.filter((r) => r[1] > 0).sort((a, b) => b[1] - a[1])[0];
  const weekly = Array.from({ length: 12 }, (_, w) => Object.values(f['growth.weekly.visits_by_source'] ?? {}).reduce((a, v) => a + (v[w] ?? 0), 0));
  const dev = f['growth.devices'] ?? [],
    devAll = dev.reduce((a, d) => a + d[1], 0);
  return {
    key: s.key,
    name: SITE_NAMES[s.key] ?? s.key,
    col: SITE_COLS[i] ?? SITE_COLS[0],
    visits,
    joins,
    rate: visits ? Math.round((joins / visits) * 1000) / 10 : 0,
    bounced: f['growth.bounced'] ?? null,
    phone: devAll ? Math.round(((dev.find((d) => d[0] === 'Phone')?.[1] ?? 0) / devAll) * 100) : null,
    weekly,
    top: top ? top[0] : null,
    page: f['growth.landing']?.[0]?.[0] ?? null,
    ref: f['growth.referrers']?.[0]?.[0] ?? null,
  };
}

/** Growth's datasets, live; `lens` a site's address to draw Traffic for that site alone, or 'all'. */
export function growthLive(lens = 'all') {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - DAYS);
  const fig0 = vars.growthFigures ?? {};
  const SITE_LIST = fig0['growth.sites'] ?? [];
  const one = lens === 'all' ? null : SITE_LIST.find((s) => s.key === lens);
  // the visit datasets: one site's own when Traffic draws it alone, else both together (./data, from the feed's figures)
  const vf = one ? one.figures ?? {} : fig0;
  const V_SRC = one ? vf['growth.weekly.visits_by_source'] ?? {} : W_SRC,
    V_SRC30 = one ? vf['growth.sources_30d'] ?? [] : SRC30,
    V_CITY = one ? vf['growth.cities'] ?? {} : CITY_V,
    V_LANDING = one ? vf['growth.landing'] ?? [] : LANDING,
    V_HEAT = one ? vf['growth.heat'] ?? [] : HEAT;
  const W_VIS = W_JOIN.map((_, i) => Object.values(V_SRC).reduce((a, s) => a + (s[i] ?? 0), 0));
  const zeros = W_JOIN.map(() => 0);
  const postersIn = (city) => POSTERS.filter((p) => p.city === city).length;
  // the last four weeks: the 30-day figures' window, near enough for the stages counted by week
  const last4 = (W) => W.slice(-4).reduce((a, v) => a + v, 0);
  const shops = [...SHOPS, ...(BOARDS?.length ? [BOARDS] : []), ...(OTHERS?.length ? [OTHERS] : [])].filter((s) => s.length);
  const sources = V_SRC30.map(([n, v, j, a]) => ({ n, f: [v, j, 0, 0, a, 0] }));
  // invites aren't counted by source: they're a row of their own, so the funnel's totals stay whole
  const fig = fig0;
  // opened and first $10 spends by week, from the members (the API counts them); not by source either
  const W_OPEN = fig['growth.weekly.opened'] ?? zeros,
    W_SPEND = fig['growth.weekly.spent'] ?? zeros;
  const inv = last4(W_INV),
    opened = last4(W_OPEN),
    spent = last4(W_SPEND);
  if (inv || opened || spent) sources.push({ n: 'Not by source', f: [0, 0, inv, opened, 0, spent] });
  const visits = V_SRC30.reduce((a, r) => a + r[1], 0),
    allVisits = SRC30.reduce((a, r) => a + r[1], 0);
  // each landing page with its site (the feed's per-site lists; before it sent them, useclear.org's alone)
  const pagesOf = (s) => (s.figures?.['growth.landing'] ?? []).map(([p, e, j, b, t]) => [p, s.key, e, b ?? null, t ?? null, j]);
  const sum = vars.memberSummary ?? {};
  const funded = sum.funded ? (sum.funded.bank ?? 0) + (sum.funded.five ?? 0) + (sum.funded.deposit ?? 0) : 0;
  return {
    TODAY: DAYS,
    D0: [start.getFullYear(), start.getMonth(), start.getDate()],
    W_VIS,
    W_JOIN: [...W_JOIN],
    W_INV: [...W_INV],
    W_ACT: [...W_ACT],
    W_OPEN: [...W_OPEN],
    W_SPEND: [...W_SPEND],
    D: {
      source: { name: 'Source', rows: sources },
      city: { name: 'City', rows: Object.entries(V_CITY).map(([n, v]) => ({ n, f: [v, 0, 0, 0, 0, 0], s: postersIn(n) ? `${postersIn(n)} posters` : 'No posters' })) },
      shop: { name: 'Shop', posters: 1, rows: shops.map((s) => ({ n: s[1], s: `${s[7]} · ${s[2]} posters`, f: [s[3], s[4], 0, 0, s[5], s[6]] })) },
      design: {
        name: 'Design',
        posters: 1,
        rows: Object.entries(DESIGNS).map(([code, d]) => ({ n: `${code} · ${d.name}`, s: `${d.posters} posters`, f: [d.scans ?? 0, d.joined ?? 0, 0, 0, 0, 0] })),
      },
      page: { name: 'Page', onlyStep: 0, rows: V_LANDING.map(([n, e, j]) => ({ n, f: [e, j] })) },
      week: { name: 'Invite week', minStep: 2 },
    },
    COHORT: COHORTS.map((c) => [c[0], c[1], [...c[2]]]),
    ...cohortsLive(fig['growth.invite_weeks'], start),
    ...appsLive(fig['growth.apps'], start),
    // Traffic's properties: each site and its 30-day visits, always both (the switch and the visits bar)
    PROPS: SITE_LIST.length ? SITE_LIST.map((s, i) => [s.key, (s.figures?.['growth.sources_30d'] ?? []).reduce((a, r) => a + r[1], 0), SITE_COLS[i] ?? SITE_COLS[0]]) : allVisits ? [['useclear.org', allVisits, 'var(--fg)']] : [],
    // the sites side by side, and the one Traffic draws alone ('all' for both)
    SITES: SITE_LIST.map(siteCard),
    LENS: one ? lens : 'all',
    // bounces and time on page from the site feed's events; null where it measured none
    // a channel's change against the previous period isn't recorded: null, so the page shows none (not +0.0%)
    CHANNELS: V_SRC30.map(([n, v, j]) => [n, v, vf['growth.source_bounced']?.[n] ?? null, v ? Math.round((j / v) * 1000) / 10 : 0, null, []]),
    PAGES: SITE_LIST.length ? SITE_LIST.filter((s) => !one || s === one).flatMap(pagesOf) : LANDING.map(([p, e, j, b, t]) => [p, 'useclear.org', e, b ?? null, t ?? null, j]),
    BOUNCED: vf['growth.bounced'] ?? null,
    DEV: vf['growth.devices'] ?? [],
    // the top browsers by visits from the site feed (Umami); none until it's read
    BROWSERS: vf['growth.browsers'] ?? [],
    TF_CITY: Object.entries(V_CITY).map(([n, v]) => [n, v, postersIn(n)]),
    W_CH: Object.fromEntries(Object.entries(V_SRC).map(([k, v]) => [k, [...v]])),
    LIVE: [],
    // until the site feed counts the untagged, all of the 30 days is untagged
    ...campaigns(fig, start, [allVisits, SRC30.reduce((a, r) => a + r[2], 0)]),
    ONB: [
      ['Opened the invite', sum.opened ?? 0],
      ['Funded: bank, $5 or direct deposit', funded],
      ['Active', sum.active ?? 0],
      // first $10 spends over the twelve weeks counted (the member app opened inside them)
      ['First $10 spend', W_SPEND.reduce((a, v) => a + v, 0)],
    ],
    WAIT_NEXT: [],
    WAIT_NEW: [],
    LIVE_POOL: [],
    // the waitlist now (the API counts it from command.waitlist); a median of null is no one invited yet
    // each hour of the week's share of visits, Monday first; visitors per visit
    HEAT: V_HEAT.map((x) => ({ d: x.d, v: [...x.v] })),
    visitorsRatio: vf['growth.visitors_ratio'] ?? 0,
    WL: { waiting: 0, joined: 0, medianDays: null, ...(fig['growth.waitlist'] ?? {}) },
  };
}

/**
 * Campaigns, live: each poster design (Command's own posters and waitlist) and each tagged link the site
 * feed counted (utm_campaign), on the page's day grid, with Untagged the rest. What it cost is what people recorded
 * (growth.campaign_costs) plus, for a poster design, the $10 offers its people spent at the poster's shop; a
 * campaign with neither has no known cost (costs empty, offers null). A step nothing measures is null.
 */
function campaigns(fig, start, all) {
  const DAY = 864e5;
  const dayOf = (t) => {
    const d = new Date(t);
    return Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - start) / DAY);
  };
  // a site feed day ('2026-10-24', UTC) on the local grid
  const isoDay = (s) => {
    const [y, m, d] = s.split('-').map(Number);
    return Math.round((new Date(y, m - 1, d) - start) / DAY);
  };
  const today = dayOf(Date.now());
  const none = { print: null, offer: null, ads: null, credit: null };
  // each recorded cost on the day grid, by campaign
  const costs = (key) => (fig['growth.campaign_costs'] ?? []).filter((c) => c.campaign === key).map((c) => ({ ...c, d: dayOf(c.on) }));
  const posters = (fig['growth.poster_campaigns'] ?? []).map((c) => ({
    id: `d:${c.code}`,
    key: `design:${c.code}`,
    costs: costs(`design:${c.code}`),
    offers: c.offers ? c.offers.map(dayOf) : null,
    code: c.code,
    n: c.name,
    sub: `Poster design ${c.code}`,
    type: 'Posters',
    start: dayOf(c.first),
    end: null,
    posters: c.posters,
    ...none,
    f: [c.visits, c.joins, c.invited, c.opened, c.active, c.spent],
    utm: `utm_source=poster · design ${c.code}`,
    note: '',
  }));
  const tagged = (fig['growth.campaigns'] ?? [])
    .filter((c) => c.first)
    .map((c, i) => {
      const last = isoDay(c.last);
      return {
        id: `u:${i}`,
        key: `utm:${c.name}`,
        costs: costs(`utm:${c.name}`),
        offers: null,
        n: c.name,
        sub: [c.source, c.medium].filter(Boolean).join(' · ') || 'Tagged links',
        type: c.type,
        start: isoDay(c.first),
        // nobody from it in a week: it has ended
        end: today - last > 7 ? last : null,
        posters: 0,
        ...none,
        f: [c.visits, c.joins, null, null, null, null],
        utm: ['campaign=' + c.name, c.source && 'source=' + c.source, c.medium && 'medium=' + c.medium].filter(Boolean).join(' · '),
        note: '',
      };
    });
  const [uv, uj] = fig['growth.untagged'] ?? all;
  return { CAMPS: [...posters, ...tagged], UNTAGGED: { n: 'Untagged', sub: 'Direct, search and links without tags', f: [uv, uj, null, null, null, null] } };
}
