"use strict";
// P13 A1: the safe account rule (KeelPolicy 8d64d73, overriding D28). The instant path for the safe account and
// sheet tip exists only inside open(); every later set or change is a held SET_SAFE item (72 h when none is set,
// 14 days to replace one), so a thief holding BOTH keys of an account opened without a safe account cannot point the
// recovery sheet at itself and move the position out.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");
const { makeRng } = require("../lib/prng");

const { Dest, EMPTY, U, H, D, ZERO32, rv } = F;

describe("accounts: safe account after open", function () {
  let sys, w, snap;
  before(async () => {
    sys = await F.deploySystem();
    w = await F.world(sys);
    snap = await kit.rpc("evm_snapshot");
  });
  beforeEach(async () => {
    await kit.rpc("evm_revert", [snap]);
    snap = await kit.rpc("evm_snapshot");
  });
  const A = () => sys.accounts;

  it("accounts.safe_account_after_open_is_held_72h", async () => {
    const { alice, bob } = w; // alice opened without a safe account; the thief has her wallet key and her Approver key
    const thiefSafe = await F.keyedWallet(sys, "thief-safe");
    const chain = F.sheetChain(alice.address, "thief/seed");
    await kit.acceptSafe(A(), thiefSafe.address, alice.address); // the thief controls its own safe address
    const r = await (await F.eq(sys, alice, "setSafeAccount", [thiefSafe.address, chain.tip])).wait();
    const h = F.held(sys, r);
    expect(h.kind).to.equal(6); // SET_SAFE
    expect(h.readyAt - (await kit.now())).to.equal(72 * H);
    expect((await sys.policy.sheetOf(alice.address)).safeAccount).to.equal(ethers.ZeroAddress);
    // the sheet path is closed until the item has waited and executed
    await rv(sys, A().connect(sys.stranger).sheetMove(alice.address, chain.pre(1)), "NoSafeAccount");
    await rv(sys, A().connect(sys.stranger).execute(h.heldId, h.content), "HeldNotExecutable");
    await kit.increaseTime(72 * H - 10);
    await rv(sys, A().connect(sys.stranger).sheetMove(alice.address, chain.pre(1)), "NoSafeAccount");
    // the owner sees the alert and cancels (wallet-key quota, or the strong key, or a relayed signature)
    await (await alice.c.cancel(h.heldId, EMPTY)).wait();
    await kit.increaseTime(H);
    await rv(sys, A().connect(sys.stranger).execute(h.heldId, h.content), "HeldNotExecutable");
    await rv(sys, A().connect(sys.stranger).sheetMove(alice.address, chain.pre(1)), "NoSafeAccount");
    expect(await F.bal(sys, alice.address)).to.equal(10_000n * U);
    expect(await F.bal(sys, thiefSafe.address)).to.equal(0n);
    // re-queuing restarts the full 72 h; a freeze blocks its execution even after it matured
    const h2 = F.held(sys, await (await F.eq(sys, alice, "setSafeAccount", [thiefSafe.address, chain.tip])).wait());
    await kit.increaseTime(72 * H + 1);
    await (await alice.c.freeze()).wait();
    await rv(sys, A().connect(sys.stranger).execute(h2.heldId, h2.content), "AccountFrozen");
    await rv(sys, A().connect(sys.stranger).sheetMove(alice.address, chain.pre(1)), "NoSafeAccount");
    // only an executed item arms the sheet (that is the designed 72 h window in which the owner can react)
    await (await F.eq(sys, alice, "unfreeze", [undefined])).wait();
    await (await A().connect(sys.stranger).execute(h2.heldId, h2.content)).wait();
    expect((await sys.policy.sheetOf(alice.address)).safeAccount).to.equal(thiefSafe.address);
    void bob;
  });

  it("accounts.no_post_open_call_reaches_instant_set_safe", async () => {
    // (a) straight after open, with nothing in between
    const c = await F.keyedWallet(sys, "ss-c");
    await (await F.eq(sys, c, "open", [ZERO32, ethers.ZeroAddress])).wait();
    const s1 = await F.keyedWallet(sys, "ss-s1");
    await kit.acceptSafe(A(), s1.address, c.address);
    const r = await (await F.eq(sys, c, "setSafeAccount", [s1.address, ethers.id("t1")])).wait();
    expect(F.held(sys, r).kind).to.equal(6);
    expect((await sys.policy.sheetOf(c.address)).safeAccount).to.equal(ethers.ZeroAddress);
    // (b) random post-open sequences by the wallet key and the strong key, then a set: always held
    const rng = makeRng(1313);
    const targets = [];
    for (let k = 0; k < 4; k++) {
      const a = await F.newAccount(sys, { label: `ss-${k}` });
      await F.fund(sys, a.address, 3_000n * U);
      targets.push(a);
    }
    const ops = [
      async (a) => a.c.send(w.bob.address, 0, 1n * U, Dest.NEW, ZERO32, EMPTY),
      async (a) => F.eq(sys, a, "send", [w.carol.address, 0, 1_200n * U, Dest.NEW, ZERO32]),
      async (a) => a.c.endSession(),
      async (a) => F.login(sys, a),
      async (a) => a.c.setLimits({ eNewPerDayUsd: 50n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 25_000n * U }, EMPTY),
      async (a) => F.eq(sys, a, "savePayee", [ethers.Wallet.createRandom().address, ZERO32]),
      async (a) => a.c.invalidateNonces(rng.int(10, 20), 1),
      async (a) => a.c.freeze(),
      async (a) => F.eq(sys, a, "unfreeze", [undefined]),
      async (a) => a.c.removePayee(ethers.Wallet.createRandom().address),
      async (a) => a.c.postMemo(ZERO32, "0x"),
      async (a) => a.c.createLink(0, 2n * U, ethers.id(`l${rng.u32()}`), EMPTY),
    ];
    for (const a of targets) {
      const n = rng.int(0, 6);
      for (let i = 0; i < n; i++) {
        try { const t = await rng.pick(ops)(a); if (t && t.wait) await t.wait(); } catch (_) { /* refusals are fine */ }
      }
      if ((await A().frozenUntil(a.address)) !== 0n) await (await F.eq(sys, a, "unfreeze", [undefined])).wait();
      const s = await F.keyedWallet(sys, `ss-safe-${a.address}`);
      await kit.acceptSafe(A(), s.address, a.address);
      const rr = await (await F.eq(sys, a, "setSafeAccount", [s.address, ethers.id("tip")])).wait();
      const hh = F.held(sys, rr);
      expect(hh, a.address).to.not.equal(null);
      expect(hh.kind).to.equal(6);
      expect(hh.readyAt - (await kit.now())).to.equal(72 * H);
      expect((await sys.policy.sheetOf(a.address)).safeAccount).to.equal(ethers.ZeroAddress);
    }
    // (c) an account opened WITH a safe account: a replacement waits 14 days, the committed one keeps working
    const u = await F.keyedWallet(sys, "ss-u");
    const sa = await F.keyedWallet(sys, "ss-sa");
    const sb = await F.keyedWallet(sys, "ss-sb");
    const ch = F.sheetChain(u.address, "ss/u");
    await kit.acceptSafe(A(), sa.address, u.address);
    await kit.acceptSafe(A(), sb.address, u.address);
    await (await F.eq(sys, u, "open", [ch.tip, sa.address])).wait();
    const rep = F.held(sys, await (await F.eq(sys, u, "setSafeAccount", [sb.address, ethers.id("tip-b")])).wait());
    expect(rep.readyAt - (await kit.now())).to.equal(14 * D);
    await F.fund(sys, u.address, 5n * U);
    await (await A().connect(sys.stranger).sheetMove(u.address, ch.pre(1))).wait(); // a pending replacement does not block the rescue
    expect(await F.bal(sys, sa.address)).to.equal(5n * U);
  });
});
