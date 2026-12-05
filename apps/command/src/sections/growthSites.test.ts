import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { SRC30, vars } from './data';
import { growthLive } from './growthLive';

/* Growth › Traffic, live: Clear's two sites (useclear.org and coop.useclear.org) side by side, and the
   property switch drawing one site from its own figures (growth.sites), never a share of both scaled down. */

const site = (visits: number[], joins: number[], landing: unknown[], bounced: number | null) => ({
  'growth.sources_30d': ['Posters', 'Direct', 'Social', 'Search'].map((n, i) => [n, visits[i], joins[i], 0]),
  'growth.weekly.visits_by_source': { Posters: Array(12).fill(visits[0]), Direct: Array(12).fill(visits[1]), Social: Array(12).fill(0), Search: Array(12).fill(0) },
  'growth.cities': { Redlands: visits[1] },
  'growth.landing': landing,
  'growth.bounced': bounced,
  'growth.source_bounced': { Posters: null, Direct: bounced, Social: null, Search: null },
  'growth.devices': [['Phone', 3], ['Desktop', 1], ['Tablet', 0]],
  'growth.heat': [],
  'growth.visitors_ratio': 0.5,
});
const MONEY = site([10, 90, 0, 0], [2, 3, 0, 0], [['/', 60, 3, 40, 30], ['/card', 20, 2, 25, null]], 40);
const COOP = site([0, 30, 0, 0], [0, 1, 0, 0], [['/shops', 20, 1, 50, 70]], 60);

describe('Traffic, both sites', () => {
  vars.growthFigures = { 'growth.sites': [{ key: 'useclear.org', figures: MONEY }, { key: 'coop.useclear.org', figures: COOP }] };
  SRC30.splice(0, SRC30.length, ['Posters', 10, 2, 0], ['Direct', 120, 4, 0], ['Social', 0, 0, 0], ['Search', 0, 0, 0]);

  test('each site is a property with its own 30 days, and its card side by side', () => {
    const L = growthLive();
    expect(L.LENS).toBe('all');
    expect(L.PROPS.map((p) => p.slice(0, 2))).toEqual([['useclear.org', 100], ['coop.useclear.org', 30]]);
    expect(L.SITES.map((s) => [s.key, s.name, s.visits, s.joins, s.rate, s.bounced, s.phone, s.top, s.page])).toEqual([
      ['useclear.org', 'Clear Money', 100, 5, 5, 40, 75, 'Direct', '/'],
      ['coop.useclear.org', 'The co-op', 30, 1, 3.3, 60, 75, 'Direct', '/shops'],
    ]);
    expect(L.SITES[0].weekly).toEqual(Array(12).fill(100));
    // the pages are each site's, marked with it
    expect(L.PAGES.map((p) => [p[0], p[1]])).toEqual([['/', 'useclear.org'], ['/card', 'useclear.org'], ['/shops', 'coop.useclear.org']]);
  });

  test('one site alone: Traffic’s datasets are that site’s own figures', () => {
    const L = growthLive('coop.useclear.org');
    expect(L.LENS).toBe('coop.useclear.org');
    expect(L.CHANNELS.map((c) => [c[0], c[1], c[2]])).toEqual([['Posters', 0, null], ['Direct', 30, 60], ['Social', 0, null], ['Search', 0, null]]);
    expect(L.PAGES.map((p) => p[0])).toEqual(['/shops']);
    expect(L.BOUNCED).toBe(60);
    expect(L.W_VIS).toEqual(Array(12).fill(30));
    expect(L.D.source.rows.slice(0, 4).map((r) => [r.n, r.f[0]])).toEqual([['Posters', 0], ['Direct', 30], ['Social', 0], ['Search', 0]]);
    // the switch still offers both sites
    expect(L.PROPS.map((p) => p[0])).toEqual(['useclear.org', 'coop.useclear.org']);
  });

  test('a site the feed no longer sends is both', () => {
    expect(growthLive('old.example').LENS).toBe('all');
  });

  test('the page builds again for a site, and every tab but Traffic draws both', () => {
    const g = readFileSync(new URL('./growth2.tsx', import.meta.url), 'utf8');
    expect(g).toContain("growthLive(String(keptValue('growth.TS', 'prop') ?? 'all'))");
    expect(g).toContain("if (L && L.LENS !== 'all' && S.tab !== 'traffic') return lensTo('all');");
    expect(g).toContain('const propShare = () => L || TS.prop');
  });
});
