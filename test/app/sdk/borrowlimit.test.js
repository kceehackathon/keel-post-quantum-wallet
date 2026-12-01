"use strict";
// SDK: the per-account borrowing limit (eBorrowMaxUsd, default 0). Raising it is an Approver-signed setLimits that the
// contract holds for 48 hours and the owner can cancel; lowering is instant with the wallet key. Real KeelPolicy.
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers, rpc } = require("../../helpers");
const keel = require("../../../sdk/keel");
const { KeelClient } = require("../../../sdk/keel/client");
const { createApprover, SeedHolder } = require("../../../sdk/keel/approver/core");
const { ModelSessionProvider } = require("../../../sdk/keel/session/model");
const { user, registeringTransport } = require("./fixture");
const F = require("../accounts/fixture");

const U = 10n ** 6n;
const openWin = { blocks: 3000, maxTxs: 150, maxValueUqor: 20_000_000n };
const rejects = async (p, re) => { try { await p; } catch (e) { expect(e.message).to.match(re); return e; } throw new Error("expected a rejection " + re); };

describe("sdk borrowing limit (real KeelPolicy)", function () {
  let snap, sys, M;
  before(async () => {
    snap = await rpc("evm_snapshot");
    sys = await F.deploySystem();
    M = keel.deployments.parseManifest({
      network: "local", chainId: 31337, milestone: "M1", deployer: sys.deployer.address,
      contracts: { KeelAccounts: sys.accounts.target, KeelLedger: sys.ledger.target, KeelRender: sys.render.target, KeelPolicy: sys.policy.target, KeelParams: sys.params.target, ClaimDesk: sys.desk.target, DepositBoxFactory: sys.factory.target },
      tokens: { fUSD: { address: sys.fUSD.target, decimals: 6, assetId: 0 } },
      windowTargets: [sys.accounts.target.toLowerCase(), sys.desk.target.toLowerCase()],
      buildHash: "0x" + "ab".repeat(32), deployedAt: "2026-11-28T00:00:00Z",
    });
  });
  after(async () => { await rpc("evm_revert", [snap]); });

  async function open(label) {
    const u = await user("borrowlimit/" + label, sys.mocks);
    const seeds = new SeedHolder({ idleMs: 60_000 });
    seeds.set(u.seed.slice());
    const core = createApprover({ manifest: M, account: u.address, publicKey: u.publicKey, rpcs: [ethers.provider], seeds, sheet: () => null, confirm: async () => true });
    const model = new ModelSessionProvider({ getBlockNumber: () => ethers.provider.getBlockNumber(), withPrivateKey: (a, fn) => fn(u.wallet.privateKey) });
    const client = new KeelClient({ manifest: M, provider: ethers.provider, wallet: model.wrapSigner(u.wallet), approver: registeringTransport(core, sys.mocks, u), session: model });
    await client.registerKey({ pqPublicKey: u.publicKey });
    await client.openAndLogin(openWin);
    return client;
  }

  it("borrowlimit.starts_at_zero_raise_waits_48h_and_can_be_cancelled_lower_is_instant", async () => {
    const c = await open("flow");
    // a new account has a borrowing limit of 0 and no room
    expect(await c.borrowRoom()).to.deep.equal({ limit: 0n, roomLeft: 0n, debtAtLeast: 0n });
    // raising: Approver-signed, held; nothing changes yet
    const r = await c.setBorrowLimit(100n * U);
    expect(r.raise).to.equal(true);
    const h = F.held(sys, r.receipt);
    expect(h.kind).to.equal(F.Kind.RAISE_LIMITS);
    expect(h.readyAt - (await ethers.provider.getBlock("latest")).timestamp).to.be.within(48 * 3600 - 120, 48 * 3600 + 120);
    expect((await c.borrowRoom()).limit).to.equal(0n);
    // and the other limits are exactly as they were
    const before = await c.limits();
    expect(before.eBorrowMaxUsd).to.equal(0n);
    // after the 48 hours anyone may run it
    await rpc("evm_increaseTime", [48 * 3600 + 60]); await rpc("evm_mine", []);
    await c.execute(h.heldId, h.content);
    const after = await c.limits();
    expect(after.eBorrowMaxUsd).to.equal(100n * U);
    expect({ ...after, eBorrowMaxUsd: 0n }).to.deep.equal({ ...before, eBorrowMaxUsd: 0n });
    expect(await c.borrowRoom()).to.deep.equal({ limit: 100n * U, roomLeft: 100n * U, debtAtLeast: 0n });
    // lowering is instant with the wallet key, no Approver and nothing held
    const low = await c.setBorrowLimit(40n * U);
    expect(low.raise).to.equal(false);
    expect(F.held(sys, low.receipt)).to.equal(null);
    expect((await c.borrowRoom()).limit).to.equal(40n * U);
    // setting the same value again is refused in plain words
    const e = await rejects(c.setBorrowLimit(40n * U), /NoChange/);
    expect(keel.errors.explainError(e).title).to.equal("Nothing to change");
    // a pending raise can be cancelled before it takes effect
    const r2 = await c.setBorrowLimit(90n * U);
    const h2 = F.held(sys, r2.receipt);
    await c.cancel(h2.heldId);
    await rpc("evm_increaseTime", [48 * 3600 + 60]); await rpc("evm_mine", []);
    await rejects(c.execute(h2.heldId, h2.content), /./);
    expect((await c.borrowRoom()).limit).to.equal(40n * U);
  });
});
