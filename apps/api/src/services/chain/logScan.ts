import { ethers } from 'ethers';
import { coalesce } from './readCache.js';
import { isRateLimited } from './provider.js';
import { HISTORY_GAP, explorerHistory, historyApi, type RawLog } from '../command/indexer.js';

/*
 * Reading a member's event history without asking for the whole chain.
 *
 * Three queries on the Earn page asked for `fromBlock: 0, toBlock: 'latest'` -- pool deposits, pool
 * withdrawals, bond redemptions. The provider caps `eth_getLogs` at a 10,000 block range, so all
 * three failed on every single read, and the catch around them returned 0. The Earn page has
 * therefore been showing zero realised gains for the pool and for bonds since it was written: not a
 * stale figure, a fabricated one, and silent because a swallowed error looks exactly like no gains.
 *
 * Paging alone does not fix it. These contracts are around 516,000 blocks old, which is 58 pages
 * each and roughly 174 requests per read of the page -- worse than the read volume just removed.
 *
 * So the events are cached, which is sound here in a way caching a balance is not: a log that has
 * been mined cannot change. Past ranges are never re-fetched; each read asks only for the blocks
 * since the last one. The first read after a restart pays the full scan, everything after it costs
 * one request. Held in memory, so a deploy pays that cost again -- worth persisting if it becomes
 * noticeable, but a cache that is merely cold is a different problem from a figure that is wrong.
 */

/** The provider's cap is 10,000; leave room rather than sit exactly on a boundary. */
const MAX_SPAN = 9_500;

/*
 * Not every provider allows 10,000. The API falls back between RPCs, and one caps eth_getLogs at
 * 1,000 blocks ("eth_getLogs is limited to a 1,000 range"): every page of 9,500 was refused, on every
 * scan. So the cap is learned from the refusal, per chain, and the page asked again at the smaller
 * size -- nothing is skipped, and later scans start at the size that works.
 */
const spanByChain = new Map<number, number>();
const MIN_SPAN = 100;

/** How many blocks to ask for at once on this chain: what has worked, or the provider's usual cap. */
export function logSpan(chainId: number): number {
  return spanByChain.get(chainId) ?? MAX_SPAN;
}

/**
 * A refusal that was about the range, learned from: the stated cap (less a margin), or half the span
 * when it names none. True when there's a smaller span to try; false when this wasn't a range refusal.
 */
export function learnLogSpan(chainId: number, error: unknown, triedSpan: number): boolean {
  const text = error instanceof Error ? `${error.message} ${String((error as { error?: unknown }).error ?? '')}` : String(error);
  const stated = /limited to (?:a )?([\d,]+)[- ](?:block )?range|max(?:imum)? (?:block )?range (?:of |is )?([\d,]+)|range (?:limit|exceeds?)[^\d]{0,20}([\d,]+)/i.exec(text);
  const aboutRange = stated || /block range|getLogs.*range|range.*too (?:large|wide)|too many blocks/i.test(text);
  if (!aboutRange) return false;
  const cap = stated ? Number((stated[1] ?? stated[2] ?? stated[3] ?? '').replace(/,/g, '')) : 0;
  const next = cap > 0 ? Math.floor(cap * 0.9) : Math.floor(triedSpan / 2);
  if (!(next >= MIN_SPAN && next < triedSpan)) return false;
  spanByChain.set(chainId, next);
  return true;
}

/*
 * Where to start looking, per chain.
 *
 * Scanning from genesis is 46 million blocks and thousands of requests, so a start block is not an
 * optimisation here -- without one this cannot run at all. These are the deployment blocks; nothing
 * involving these contracts exists before them.
 */
const START_BLOCK: Record<number, number> = {
  84532: 45_799_000, // Base Sepolia: pool and bond deployed at ~45,799,600
};

/** Fallback span when a chain has no configured start block: enough to be useful, small enough to run. */
const FALLBACK_LOOKBACK = 500_000;

export function logStartBlock(chainId: number, latestBlock: number): number {
  const configured = Number(process.env[`LOGS_START_BLOCK_${chainId}`] ?? '');
  if (Number.isFinite(configured) && configured > 0) return configured;
  const known = START_BLOCK[chainId];
  if (known !== undefined) return known;
  /*
   * Said out loud rather than assumed. A wrong start block does not fail -- it silently omits
   * everything before it, which is the same shape of bug as the one this file exists to fix.
   */
  console.warn(
    `[logs] no start block configured for chain ${chainId}; scanning the last ${FALLBACK_LOOKBACK} blocks only.`,
    `Events before that will be missed — set LOGS_START_BLOCK_${chainId} to the deployment block.`,
  );
  return Math.max(0, latestBlock - FALLBACK_LOOKBACK);
}

/*
 * The public node allows 25 requests a second. The shared provider sends what it refuses to the
 * backup, so a page refused for that normally never gets here -- but with no backup configured, or
 * the backup refusing too, it does. A per-second limit clears in a second, so the page is asked
 * again after a pause rather than the whole figure given up on. The same pauses the credit read
 * retries on. Only a rate limit is retried; anything else is thrown as before.
 *
 * Each pause must be longer than ethers' 250 ms cache of an identical request (`cacheTimeout`), or
 * the retry is handed the same refusal without the node being asked again.
 */
let rateLimitDelaysMs = [1_000, 2_500];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function rateLimited(error: unknown): boolean {
  const e = error as { message?: unknown; code?: unknown; error?: { message?: unknown; code?: unknown } };
  const inner = e?.error;
  return (
    isRateLimited(String(e?.message ?? error), e?.code) ||
    (inner !== undefined && isRateLimited(String(inner?.message ?? ''), inner?.code))
  );
}

type CacheEntry = { scannedTo: number; events: ethers.Log[] };
const cache = new Map<string, CacheEntry>();
/** Scans under way, by key: a second caller waits on the first rather than starting its own. */
const running = new Map<string, Promise<(ethers.Log | ethers.EventLog)[]>>();

/*
 * History from the block explorer, as the Command indexer reads it (indexer.ts).
 *
 * Base Sepolia's public node answers eth_getLogs 200 blocks at a time, and the chain makes about
 * 450,000 blocks a day. The Housing Allowance Record, deployed on 25 Nov, was 4.65 million blocks
 * old by 6 Dec: two scans of ~25,800 pages each, about two hours, and the Command Center's Money
 * page waited on it until Railway cut the request at five minutes. The explorer answers a contract's
 * logs over any range in one call, so a gap wider than HISTORY_GAP is read there, up to HISTORY_TAIL
 * blocks short of the head (an explorer indexes a little behind), and the RPC pages the rest.
 * A failed explorer read falls back to paging the RPC, as before.
 */
const HISTORY_TAIL = 3_000;
type History = (chainId: number, address: string, from: number, to: number) => Promise<RawLog[]>;
let history: History | null = (chainId, address, from, to) => explorerHistory(historyApi(chainId), address as `0x${string}`, from, to);

type TopicFilter = Array<string | string[] | null>;
/** The filter's topics, or null when it can't be told here (then the explorer isn't used). */
async function topicsOf(contract: ethers.Contract, filter: ethers.ContractEventName): Promise<TopicFilter | null> {
  const f = filter as { getTopicFilter?: () => Promise<TopicFilter> };
  if (f && typeof f.getTopicFilter === 'function') return f.getTopicFilter();
  if (typeof filter === 'string' && !filter.startsWith('0x')) {
    const ev = contract.interface?.getEvent(filter);
    return ev ? [ev.topicHash] : null;
  }
  return null;
}
const lc = (v: string | undefined) => (v ?? '').toLowerCase();
const matches = (want: TopicFilter, topics: string[]) =>
  want.every((w, i) => w == null || (Array.isArray(w) ? w.some((x) => lc(x) === lc(topics[i])) : lc(w) === lc(topics[i])));

/** The explorer's logs as queryFilter returns them: an EventLog, decoded, when the contract knows the event. */
function asEventLogs(contract: ethers.Contract, raw: RawLog[]): ethers.Log[] {
  const provider = contract.runner as ethers.Provider;
  return raw
    .sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex)
    .map((r) => {
      const log = new ethers.Log(
        { address: r.address, blockHash: r.blockHash, blockNumber: r.blockNumber, transactionHash: r.transactionHash, index: r.logIndex, transactionIndex: 0, topics: r.topics, data: r.data, removed: false },
        provider,
      );
      const fragment = r.topics[0] ? contract.interface.getEvent(r.topics[0]) : null;
      return fragment ? new ethers.EventLog(log, contract.interface, fragment) : log;
    });
}

/**
 * Every log matching `filter`, fetched in provider-sized pages and cached across calls.
 *
 * `key` must identify the contract, event and any indexed argument, since entries are reused
 * verbatim -- two different filters sharing a key would serve each other's history.
 *
 * Progress is kept page by page: a scan that fails, or whose caller has gone, leaves what it read
 * for the next one to carry on from. Only blocks actually read are recorded as scanned, so nothing
 * is skipped; the caller of a scan that fails still gets the failure, never a partial answer.
 */
export function scanLogs(
  key: string,
  contract: ethers.Contract,
  filter: ethers.ContractEventName,
  chainId: number,
  /** Where to start for a contract deployed long after the chain's start block. */
  startBlock?: number,
): Promise<(ethers.Log | ethers.EventLog)[]> {
  const already = running.get(key);
  if (already) return already;
  const scan = scanOnce(key, contract, filter, chainId, startBlock).finally(() => running.delete(key));
  running.set(key, scan);
  return scan;
}

async function scanOnce(
  key: string,
  contract: ethers.Contract,
  filter: ethers.ContractEventName,
  chainId: number,
  startBlock?: number,
): Promise<(ethers.Log | ethers.EventLog)[]> {
  /*
   * Resolved here rather than threaded through the readers, and coalesced so the three scans a
   * single Earn read performs ask for the head block once between them instead of three times.
   */
  const provider = contract.runner as ethers.Provider;
  const latestBlock = await coalesce(`head:${chainId}`, () => provider.getBlockNumber());
  const cached = cache.get(key);
  let from = cached ? cached.scannedTo + 1 : Math.max(startBlock ?? 0, logStartBlock(chainId, latestBlock));
  let events: ethers.Log[] = cached ? cached.events : [];
  if (from > latestBlock) return events as (ethers.Log | ethers.EventLog)[];
  // a long gap: the explorer's history first, then the RPC for the last few thousand blocks
  if (history && latestBlock - from > HISTORY_GAP && typeof contract.getAddress === 'function') {
    const to = latestBlock - HISTORY_TAIL;
    try {
      const want = await topicsOf(contract, filter);
      if (want) {
        const raw = (await history(chainId, await contract.getAddress(), from, to)).filter((l) => l.blockNumber >= from && l.blockNumber <= to && matches(want, l.topics));
        events = [...events, ...asEventLogs(contract, raw)];
        from = to + 1;
        cache.set(key, { scannedTo: to, events });
      }
    } catch (error) {
      console.warn(`[logs] explorer history failed for ${key}; paging the RPC instead:`, (error as Error)?.message ?? error);
    }
  }
  let waits = 0;
  for (let start = from; start <= latestBlock; ) {
    const span = logSpan(chainId);
    const end = Math.min(start + span - 1, latestBlock);
    let page: (ethers.Log | ethers.EventLog)[];
    try {
      page = await contract.queryFilter(filter, start, end);
    } catch (error) {
      // Refused for the range: ask for the same blocks again, smaller.
      if (learnLogSpan(chainId, error, span)) continue;
      // Refused for the rate: ask for the same blocks again, after a pause. A budget per scan, not
      // per page, so a node that stays refusing ends the scan rather than stalling it page by page.
      if (waits < rateLimitDelaysMs.length && rateLimited(error)) {
        await sleep(rateLimitDelaysMs[waits++]!);
        continue;
      }
      // Anything else is not caught here. What was read so far stays cached as read (to `start - 1`),
      // never as complete, and the caller treats the failure as "no figure" rather than "zero".
      throw error;
    }
    events = [...events, ...page];
    cache.set(key, { scannedTo: end, events });
    start = end + 1;
  }
  return events as (ethers.Log | ethers.EventLog)[];
}
/** Tests only. */
export function resetLogScan(): void {
  cache.clear();
  running.clear();
  history = null;
  spanByChain.clear();
  rateLimitDelaysMs = [1_000, 2_500];
}

/** Tests only: the pauses before a rate-limited page is asked again. */
export function setLogScanRateLimitDelays(delaysMs: number[]): void {
  rateLimitDelaysMs = delaysMs;
}

/** Tests only: where history over a long gap comes from (null: page the RPC, as tests expect by default). */
export function setLogHistory(h: History | null): void {
  history = h;
}
