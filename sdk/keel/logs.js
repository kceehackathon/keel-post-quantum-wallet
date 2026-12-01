"use strict";
// Event reads that work on Diana's public EVM RPC (MEASURED 2026-11-29, docs/LIVE_APP_RUN.md): eth_getLogs refuses
// any [fromBlock, toBlock] span over 10,000 blocks ("maximum [from, to] blocks distance: 10000"), about 4 hours of
// Diana blocks. A deployment older than that cannot be read with one getLogs from its creation block, so this reader
//   - splits the range into spans of at most `maxSpan` blocks each (default 9,000, clear of the RPC's 10,000),
//   - remembers, per (address, topics) query, the logs already read and the last block read, so a screen that refreshes
//     every few seconds reads only the new blocks.
// A reader belongs to one provider and one chain; logs are never invented: a failed span throws.

const DEFAULT_SPAN = 9_000;

/**
 * @param {{provider: {getLogs: Function, getBlockNumber: Function}, maxSpan?: number, fromBlock: () => Promise<number>}} o
 */
function createLogReader(o) {
  const maxSpan = o.maxSpan ?? DEFAULT_SPAN;
  if (!Number.isInteger(maxSpan) || maxSpan < 1) throw new RangeError("maxSpan must be a positive integer");
  const cache = new Map(); // key -> {next: number, logs: any[], busy: Promise|null}
  const keyOf = (address, topics) => JSON.stringify([String(address).toLowerCase(), topics ?? []]);

  async function readRange(address, topics, from, to) {
    const out = [];
    for (let a = from; a <= to; a += maxSpan) {
      const b = Math.min(to, a + maxSpan - 1);
      out.push(...(await o.provider.getLogs({ address, topics, fromBlock: a, toBlock: b })));
    }
    return out;
  }

  /** All logs of `address` matching `topics` from the reader's start block to `head` (default: the latest block). */
  async function logs(address, topics, head) {
    const k = keyOf(address, topics);
    let c = cache.get(k);
    if (!c) { c = { next: null, logs: [], busy: null }; cache.set(k, c); }
    while (c.busy) await c.busy; // one reader per query at a time: no duplicate spans
    const run = (async () => {
      const h = head ?? Number(await o.provider.getBlockNumber());
      if (c.next === null) c.next = await o.fromBlock();
      if (h >= c.next) {
        const got = await readRange(address, topics, c.next, h);
        c.logs.push(...got);
        c.next = h + 1;
      }
      return c.logs.slice();
    })();
    c.busy = run.then(() => undefined, () => undefined);
    try { return await run; } finally { c.busy = null; }
  }

  return { logs, readRange, maxSpan, clear: () => cache.clear() };
}

module.exports = { createLogReader, DEFAULT_SPAN };
