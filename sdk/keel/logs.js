"use strict";
// Event reads that work on Diana's public EVM RPC (MEASURED 2026-11-29, docs/LIVE_APP_RUN.md): eth_getLogs refuses
// any [fromBlock, toBlock] span over 10,000 blocks ("maximum [from, to] blocks distance: 10000"), about 4 hours of
// Diana blocks. A deployment older than that cannot be read with one getLogs from its creation block, so this reader
//   - splits the range into spans of at most `maxSpan` blocks each (default 9,000, clear of the RPC's 10,000),
//   - reads up to `concurrency` spans at a time across all queries (a deployment a week old is about 50 spans a query),
//   - remembers, per (address, topics, start) query, the logs already read and the last block read, so a screen that
//     refreshes every few seconds reads only the new blocks,
//   - with a `store`, keeps that memory across page loads, so a reload reads only the blocks since the last visit.
// A query may name its own start block (`from`): an account's events cannot be older than the account's key.
// A reader belongs to one provider and one chain; logs are never invented: a failed span throws and nothing is kept.

const DEFAULT_SPAN = 9_000;
const DEFAULT_CONCURRENCY = 12; // one page load asks about 12 queries at once: none of them waits behind another
const KEEP_EVERY_BLOCKS = 500; // with nothing new, move the stored cursor about every 12 minutes of Diana blocks

/** The fields the app reads from a log, as plain JSON (what a store can keep). */
function plainLog(l) {
  return {
    address: l.address,
    topics: Array.from(l.topics ?? []),
    data: l.data,
    blockNumber: Number(l.blockNumber),
    transactionHash: l.transactionHash,
    index: Number(l.index ?? l.logIndex ?? 0),
  };
}

/**
 * @param {{provider: {getLogs: Function, getBlockNumber: Function}, maxSpan?: number, concurrency?: number,
 *   fromBlock: () => Promise<number>,
 *   store?: {get: (key: string) => string | null | undefined, set: (key: string, value: string) => void}}} o
 * With a `store`, logs are returned as plain objects (plainLog) whether they were just read or restored.
 */
function createLogReader(o) {
  const maxSpan = o.maxSpan ?? DEFAULT_SPAN;
  if (!Number.isInteger(maxSpan) || maxSpan < 1) throw new RangeError("maxSpan must be a positive integer");
  const concurrency = o.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be a positive integer");
  const cache = new Map(); // key -> {next: number, logs: any[], busy: Promise|null}
  const keyOf = (address, topics, from) => JSON.stringify([String(address).toLowerCase(), topics ?? [], from ?? null]);

  // At most `concurrency` getLogs calls in flight, started in the order they were asked for.
  let active = 0;
  const waiting = [];
  const limited = (fn) => new Promise((resolve, reject) => {
    const go = () => {
      active++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; const n = waiting.shift(); if (n) n(); });
    };
    if (active < concurrency) go(); else waiting.push(go);
  });

  async function readRange(address, topics, from, to) {
    const spans = [];
    for (let a = from; a <= to; a += maxSpan) spans.push([a, Math.min(to, a + maxSpan - 1)]);
    const parts = await Promise.all(spans.map(([a, b]) => limited(() => o.provider.getLogs({ address, topics, fromBlock: a, toBlock: b }))));
    return parts.flat();
  }

  function restore(k) {
    if (!o.store) return null;
    try {
      const v = JSON.parse(o.store.get(k) ?? "null");
      if (v && Number.isInteger(v.next) && Array.isArray(v.logs)) return { next: v.next, logs: v.logs, busy: null, kept: v.next };
    } catch { /* unreadable: read from the chain again */ }
    return null;
  }
  function keep(k, c) {
    if (!o.store) return;
    try { o.store.set(k, JSON.stringify({ next: c.next, logs: c.logs })); } catch { /* full or unavailable: the chain is still the source */ }
  }

  /**
   * All logs of `address` matching `topics` from the start block to `head` (default: the latest block).
   * `from` overrides the reader's start block for this query.
   */
  async function logs(address, topics, head, from) {
    const k = keyOf(address, topics, from);
    let c = cache.get(k);
    if (!c) { c = restore(k) ?? { next: null, logs: [], busy: null }; cache.set(k, c); }
    while (c.busy) await c.busy; // one reader per query at a time: no duplicate spans
    const run = (async () => {
      const h = head ?? Number(await o.provider.getBlockNumber());
      if (c.next === null) c.next = from ?? (await o.fromBlock());
      if (h >= c.next) {
        const got = await readRange(address, topics, c.next, h);
        c.logs.push(...(o.store ? got.map(plainLog) : got));
        c.next = h + 1;
        if (got.length || c.next - (c.kept ?? 0) >= KEEP_EVERY_BLOCKS) { keep(k, c); c.kept = c.next; }
      }
      return c.logs.slice();
    })();
    c.busy = run.then(() => undefined, () => undefined);
    try { return await run; } finally { c.busy = null; }
  }

  return { logs, readRange, maxSpan, concurrency, clear: () => cache.clear() };
}

module.exports = { createLogReader, plainLog, DEFAULT_SPAN, DEFAULT_CONCURRENCY };
