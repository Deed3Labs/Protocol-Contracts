import { describe, expect, test, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { learnLogSpan, logSpan, scanLogs, logStartBlock, resetLogScan, setLogHistory } from './logScan.js';
import { ethers } from 'ethers';
import { resetReadCache } from './readCache.js';

const code = (p: string) =>
  readFileSync(join(import.meta.dir, p), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

/*
 * The Earn page asked for `fromBlock: 0, toBlock: 'latest'` in three places. The provider caps
 * eth_getLogs at 10,000 blocks, so all three failed on every read and the catch returned zero. Pool
 * and bond realised gains have been reporting zero since they were written -- not stale, fabricated,
 * and silent because a swallowed error is indistinguishable from having earned nothing.
 */
type Call = { from: number; to: number };

function fakeContract(head: number, calls: Call[], logs: Record<number, unknown[]> = {}) {
  return {
    runner: { getBlockNumber: async () => head },
    queryFilter: async (_f: unknown, from: number, to: number) => {
      calls.push({ from, to });
      return logs[from] ?? [];
    },
    getAddress: async () => '0xpool',
  } as never;
}

describe('scanLogs', () => {
  beforeEach(() => { resetLogScan(); resetReadCache(); });

  test('never asks for more than the provider allows', async () => {
    const calls: Call[] = [];
    const head = 45_799_000 + 30_000;
    await scanLogs('k', fakeContract(head, calls), 'Ev' as never, 84532);
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(c.to - c.from + 1).toBeLessThanOrEqual(10_000);
    // And it covers the whole span rather than stopping at the first page.
    expect(calls[0].from).toBe(45_799_000);
    expect(calls[calls.length - 1].to).toBe(head);
  });

  test('a second read only asks for the new blocks', async () => {
    /*
     * The reason caching is sound here: a mined log cannot change. Without this, paging would cost
     * ~58 requests per read per query -- worse than the volume problem it sits next to.
     */
    const calls: Call[] = [];
    const head = 45_799_000 + 20_000;
    await scanLogs('k', fakeContract(head, calls), 'Ev' as never, 84532);
    const first = calls.length;
    calls.length = 0;
    // The head block is coalesced for a second, which is deliberate -- clear it so this reads a
    // genuinely later chain rather than the same one twice.
    resetReadCache();
    await scanLogs('k', fakeContract(head + 50, calls), 'Ev' as never, 84532);
    expect(first).toBeGreaterThan(1);
    expect(calls).toEqual([{ from: head + 1, to: head + 50 }]);
  });

  test('previously found logs survive the incremental read', async () => {
    const calls: Call[] = [];
    const head = 45_799_000 + 5_000;
    const c1 = fakeContract(head, calls, { 45_799_000: ['a', 'b'] });
    expect((await scanLogs('k', c1, 'Ev' as never, 84532)).length).toBe(2);
    resetReadCache();
    const again = await scanLogs('k', fakeContract(head + 10, calls), 'Ev' as never, 84532);
    expect(again.length).toBe(2);
  });

  test('a failed page is not cached as a complete scan', async () => {
    /*
     * Caching a partial scan would under-report gains permanently, and silently -- the exact failure
     * mode being fixed, just with a different cause.
     */
    const boom = {
      runner: { getBlockNumber: async () => 45_799_000 + 20_000 },
      queryFilter: async () => { throw new Error('rpc down'); },
    } as never;
    await expect(scanLogs('k', boom, 'Ev' as never, 84532)).rejects.toThrow('rpc down');
    const calls: Call[] = [];
    await scanLogs('k', fakeContract(45_799_000 + 20_000, calls), 'Ev' as never, 84532);
    expect(calls[0].from).toBe(45_799_000); // started over, not resumed from a partial cursor
  });

  test('an unknown chain says so rather than silently missing history', () => {
    const start = logStartBlock(999_999, 1_000_000);
    expect(start).toBe(500_000);
  });
});

describe('the earn reader no longer asks for the whole chain', () => {
  test('no unbounded queryFilter remains', () => {
    const src = code('earnReader.ts');
    expect(/queryFilter\([^)]*0,\s*'latest'/.test(src)).toBe(false);
  });

  test('a failed gains read reports unknown, not zero earnings', () => {
    // Zero reads to a member as "you earned nothing", which is a claim, not an absence of one.
    const src = code('earnReader.ts');
    expect(src).toContain('redeemedGains !== null');
  });
});

describe('a provider that allows fewer blocks than 10,000', () => {
  beforeEach(() => { resetLogScan(); resetReadCache(); });
  // The refusal the dev API's logs showed, wrapped the way ethers wraps it.
  const refusal = (cap: string) =>
    Object.assign(new Error(`could not coalesce error (error={ "code": -32614, "message": "eth_getLogs is limited to a ${cap} range" })`), { code: 'UNKNOWN_ERROR' });

  function cappedContract(head: number, cap: number, calls: Call[]) {
    return {
      runner: { getBlockNumber: async () => head },
      queryFilter: async (_f: unknown, from: number, to: number) => {
        if (to - from + 1 > cap) throw refusal(cap.toLocaleString('en-US'));
        calls.push({ from, to });
        return [];
      },
      getAddress: async () => '0xpool',
    } as never;
  }

  test('learns the cap from the refusal, asks again smaller, and misses no block', async () => {
    const calls: Call[] = [];
    const head = 45_799_000 + 5_000;
    await scanLogs('k', cappedContract(head, 1_000, calls), 'Ev' as never, 84532);
    for (const c of calls) expect(c.to - c.from + 1).toBeLessThanOrEqual(1_000);
    // Contiguous, first block to head.
    expect(calls[0]!.from).toBe(45_799_000);
    expect(calls[calls.length - 1]!.to).toBe(head);
    for (let i = 1; i < calls.length; i++) expect(calls[i]!.from).toBe(calls[i - 1]!.to + 1);
    // And later scans start at the size that works.
    expect(logSpan(84532)).toBe(900);
  });

  test('which refusals are about the range', () => {
    expect(learnLogSpan(1, refusal('1,000'), 9_500)).toBe(true);
    expect(logSpan(1)).toBe(900);
    expect(learnLogSpan(2, new Error('query exceeds max block range 2000'), 9_500)).toBe(true);
    expect(logSpan(2)).toBe(1_800);
    // No number stated: halve it.
    expect(learnLogSpan(3, new Error('eth_getLogs block range too large'), 9_500)).toBe(true);
    expect(logSpan(3)).toBe(4_750);
    // Not about the range: not a reason to shrink, so it's thrown as before.
    expect(learnLogSpan(4, new Error('rate limited'), 9_500)).toBe(false);
    expect(logSpan(4)).toBe(9_500);
  });

  test('any other failure is thrown, not taken as an empty page', async () => {
    const broken = {
      runner: { getBlockNumber: async () => 45_799_100 },
      queryFilter: async () => {
        throw new Error('connection reset');
      },
      getAddress: async () => '0xpool',
    } as never;
    await expect(scanLogs('k', broken, 'Ev' as never, 84532)).rejects.toThrow('connection reset');
  });
});

describe('a long gap is read from the explorer, the rest from the RPC', () => {
  beforeEach(() => { resetLogScan(); resetReadCache(); });
  const iface = new ethers.Interface(['event Opened(address indexed member, uint256 homeId)', 'event Other(uint256 x)']);
  const address = '0x26D8540881249bcD253810aBC2242b5a572729B5';
  const member = '0x00000000000000000000000000000000000000aa';
  const opened = (block: number, m = member) => {
    const e = iface.encodeEventLog('Opened', [m, 7n]);
    return { address, blockNumber: block, blockHash: '0x' + '11'.repeat(32), transactionHash: '0x' + block.toString(16).padStart(64, '0'), logIndex: 0, topics: e.topics, data: e.data } as never;
  };
  function contract(head: number, calls: Call[]) {
    const c = new ethers.Contract(address, iface, { getBlockNumber: async () => head } as never);
    (c as unknown as { queryFilter: unknown }).queryFilter = async (_f: unknown, from: number, to: number) => {
      calls.push({ from, to });
      return [];
    };
    return c;
  }

  test('history over the gap comes in one explorer read, decoded and filtered; the RPC pages only the tail', async () => {
    const start = 63_636_000;
    const head = start + 4_650_000;
    const asked: Array<[number, number]> = [];
    setLogHistory(async (_chain, _addr, from, to) => {
      asked.push([from, to]);
      const other = iface.encodeEventLog('Other', [1n]);
      return [opened(start + 10), opened(start + 20, '0x00000000000000000000000000000000000000bb'), { ...(opened(start + 30) as object), topics: other.topics, data: other.data } as never];
    });
    const calls: Call[] = [];
    const c = contract(head, calls);
    const logs = await scanLogs('h', c, c.filters.Opened(member), 84532, start);
    expect(asked).toEqual([[start, head - 3_000]]);
    expect(logs.length).toBe(1);
    expect((logs[0] as ethers.EventLog).args.member.toLowerCase()).toBe(member);
    expect((logs[0] as ethers.EventLog).args.homeId).toBe(7n);
    expect(calls[0]!.from).toBe(head - 3_000 + 1);
    expect(calls[calls.length - 1]!.to).toBe(head);
  });

  test('an explorer that fails leaves the RPC to page it, as before', async () => {
    setLogHistory(async () => { throw new Error('explorer down'); });
    const calls: Call[] = [];
    const head = 45_799_000 + 30_000;
    const c = contract(head, calls);
    await scanLogs('h', c, c.filters.Opened(), 84532);
    expect(calls[0]!.from).toBe(45_799_000);
    expect(calls[calls.length - 1]!.to).toBe(head);
  });
});

describe('a scan keeps its progress and is shared', () => {
  beforeEach(() => { resetLogScan(); resetReadCache(); });

  test('pages read before a failure are not read again', async () => {
    const head = 45_799_000 + 30_000;
    let n = 0;
    const flaky = {
      runner: { getBlockNumber: async () => head },
      queryFilter: async (_f: unknown, from: number, to: number) => {
        if (++n === 3) throw new Error('rpc down');
        return from === 45_799_000 ? ['a'] : [];
      },
    } as never;
    await expect(scanLogs('k', flaky, 'Ev' as never, 84532)).rejects.toThrow('rpc down');
    const calls: Call[] = [];
    resetReadCache();
    const logs = await scanLogs('k', fakeContract(head, calls), 'Ev' as never, 84532);
    expect(calls[0]!.from).toBe(45_799_000 + 2 * 9_500);
    expect(logs).toEqual(['a'] as never);
  });

  test('two callers at once share one scan', async () => {
    const calls: Call[] = [];
    const c = fakeContract(45_799_000 + 20_000, calls);
    const [a, b] = await Promise.all([scanLogs('k', c, 'Ev' as never, 84532), scanLogs('k', c, 'Ev' as never, 84532)]);
    expect(a).toBe(b);
    expect(calls.length).toBe(3);
  });
});
