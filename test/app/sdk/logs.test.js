"use strict";
// Regression for a Diana finding (docs/LIVE_APP_RUN.md, bug 1): the public RPC refuses eth_getLogs over more than
// 10,000 blocks. The app read every event from the KeelAccounts creation block in ONE call, which breaks about four
// hours after a deployment. sdk/keel/logs.js splits and remembers.
const { expect } = require("chai");
const { createLogReader } = require("../../../sdk/keel/logs");

/** A provider that behaves like Diana's: refuses spans over 10,000 blocks; one log every 1,000 blocks. */
function dianaLike(head) {
  const calls = [];
  const p = {
    head,
    calls,
    async getBlockNumber() { return p.head; },
    async getLogs({ fromBlock, toBlock }) {
      calls.push([fromBlock, toBlock]);
      if (toBlock - fromBlock > 10_000) throw Object.assign(new Error("maximum [from, to] blocks distance: 10000"), { code: -32000 });
      const out = [];
      for (let b = Math.ceil(fromBlock / 1000) * 1000; b <= toBlock; b += 1000) out.push({ blockNumber: b });
      return out;
    },
  };
  return p;
}

describe("sdk/keel/logs (Diana getLogs span limit)", () => {
  it("unit.logs_span_at_most_10000_blocks", async () => {
    const p = dianaLike(150_000);
    const r = createLogReader({ provider: p, fromBlock: async () => 100_000 });
    const got = await r.logs("0x0000000000000000000000000000000000000001", [null]);
    expect(got.map((l) => l.blockNumber)).to.deep.equal(Array.from({ length: 51 }, (_, i) => 100_000 + i * 1000));
    for (const [a, b] of p.calls) expect(b - a).to.be.at.most(10_000);
    // contiguous, no gaps, no overlap
    for (let i = 1; i < p.calls.length; i++) expect(p.calls[i][0]).to.equal(p.calls[i - 1][1] + 1);
    // the next refresh reads only the new blocks
    p.calls.length = 0;
    p.head = 152_500;
    const again = await r.logs("0x0000000000000000000000000000000000000001", [null]);
    expect(p.calls).to.deep.equal([[150_001, 152_500]]);
    expect(again.length).to.equal(53);
    // a different query has its own cursor
    p.calls.length = 0;
    await r.logs("0x0000000000000000000000000000000000000002", [null]);
    expect(p.calls[0][0]).to.equal(100_000);
  });

  it("unit.logs_failed_span_is_not_skipped", async () => {
    const p = dianaLike(30_000);
    let fail = true;
    const inner = p.getLogs;
    p.getLogs = async (q) => { if (fail && q.fromBlock > 5_000) throw new Error("rate limited"); return inner(q); };
    const r = createLogReader({ provider: p, fromBlock: async () => 0 });
    let err; try { await r.logs("0x0000000000000000000000000000000000000001", []); } catch (e) { err = e; }
    expect(String(err)).to.match(/rate limited/);
    fail = false;
    const got = await r.logs("0x0000000000000000000000000000000000000001", []);
    expect(got.length).to.equal(31); // blocks 0, 1000, ..., 30000: nothing lost, nothing doubled
  });
});
