"use strict";
// SDK safe-account acceptance helpers (sdk/keel/safe.js) against the real KeelAccounts (C1 fix: the safe address itself
// must accept an account before the account can name it as its safe account).
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("../accounts/fixture");
const keel = require("../../../sdk/keel");

const S = keel.safe;

describe("sdk safe: acceptance helpers", function () {
  let sys, snap;
  before(async () => { sys = await F.deploySystem(); snap = await kit.rpc("evm_snapshot"); });
  beforeEach(async () => { await kit.rpc("evm_revert", [snap]); snap = await kit.rpc("evm_snapshot"); });

  const manifest = () => ({ contracts: { KeelAccounts: sys.accounts.target } });
  const funded = async () => {
    const w = ethers.Wallet.createRandom().connect(ethers.provider);
    await kit.rpc("hardhat_setBalance", [w.address, "0x" + (10n ** 18n).toString(16)]);
    return w;
  };

  it("safe.read_then_accept_then_withdraw", async () => {
    const safe = await funded();
    const account = ethers.Wallet.createRandom().address;
    expect(await S.hasAcceptedSafe(ethers.provider, manifest(), safe.address, account)).to.equal(false);
    const r = await S.acceptAsSafe({ signer: safe, manifest: manifest(), account });
    expect(r.safe).to.equal(safe.address);
    expect(await S.hasAcceptedSafe(ethers.provider, manifest(), safe.address, account)).to.equal(true);
    // acceptance is per account and per safe address
    expect(await S.hasAcceptedSafe(ethers.provider, manifest(), safe.address, ethers.Wallet.createRandom().address)).to.equal(false);
    expect(await S.hasAcceptedSafe(ethers.provider, manifest(), account, safe.address)).to.equal(false);
    // the KeelAccounts address alone also works, and the acceptance can be withdrawn
    await S.acceptAsSafe({ signer: safe, manifest: sys.accounts.target, account, on: false });
    expect(await S.hasAcceptedSafe(ethers.provider, sys.accounts.target, safe.address, account)).to.equal(false);
  });

  it("safe.link_round_trip_and_bad_queries", async () => {
    const a = ethers.Wallet.createRandom().address, s = ethers.Wallet.createRandom().address;
    const link = S.acceptLink("https://keel.example/", { account: a.toLowerCase(), safe: s });
    expect(link.startsWith("https://keel.example/#/accept-safe?")).to.equal(true);
    const q = Object.fromEntries(new URLSearchParams(link.split("?")[1]));
    expect(S.parseAcceptQuery(q)).to.deep.equal({ account: a, safe: s });
    expect(S.parseAcceptQuery({ account: a })).to.deep.equal({ account: a, safe: null });
    expect(S.parseAcceptQuery({})).to.equal(null);
    expect(S.parseAcceptQuery({ account: "0x12" })).to.equal(null);
    expect(S.parseAcceptQuery({ account: a, safe: "nope" })).to.equal(null);
  });

  // ---- the recovery sheet's safe account accepts from the Approver, in the chain's order (LIVE_GATES W1, W3, W4, W5)
  const { ModelSessionProvider } = require("../../../sdk/keel/session/model");
  const sheetLib = require("../../../sdk/keel/sheet");
  async function sheetSafe(account) {
    const d = sheetLib.deriveSheet(sheetLib.generateWords(), account);
    await kit.rpc("hardhat_setBalance", [d.safe.address, "0x" + (10n ** 18n).toString(16)]);
    return d.safe;
  }
  /** A model session that also advances the EVM nonce for every Cosmos tx (as Diana does) and records the order. */
  function recordingSession(safe, order) {
    const model = new ModelSessionProvider({
      getBlockNumber: () => ethers.provider.getBlockNumber(), withPrivateKey: (a, fn) => fn(safe.privateKey),
      onWindowTx: async (address, what) => {
        order.push(what);
        // the Cosmos sequence IS the EVM nonce: bump it like the chain does
        const n = await ethers.provider.getTransactionCount(address, "pending");
        await kit.rpc("hardhat_setNonce", [address, "0x" + (n + 1).toString(16)]);
      },
    });
    return model;
  }

  it("safe.sheet_safe_registers_then_opens_a_window_then_accepts_then_closes (ADV: order and scope)", async () => {
    const account = ethers.Wallet.createRandom().address;
    const safe = await sheetSafe(account);
    const order = [];
    const model = recordingSession(safe, order);
    const openSpy = model.openWindow.bind(model);
    let opened;
    model.openWindow = async (a) => { opened = a; return openSpy(a); };
    const steps = [];
    const r = await S.acceptAsOwnSafe({ provider: ethers.provider, session: model, manifest: manifest(), account, safe, onStep: (s) => steps.push(s), noncePoll: { pollMs: 5, tries: 5 } });
    expect(r.skipped).to.equal(false);
    expect(r.closeError).to.equal(undefined);
    expect(order).to.deep.equal(["register", "open", "close"]);
    expect(steps).to.deep.equal(["registering", "window", "accepting", "closing"]);
    // the window lists only KeelAccounts, one tx, a small value
    expect(opened.allowedTargets).to.deep.equal([sys.accounts.target.toLowerCase()]);
    expect(opened.maxTxs).to.equal(1);
    expect(opened.maxValueUqor <= 100_000n).to.equal(true);
    // the acceptance happened, FROM the safe address, and registration was its first Cosmos tx (nonce 0 -> 1 -> 2, EVM tx used 2)
    expect(await S.hasAcceptedSafe(ethers.provider, manifest(), safe.address, account)).to.equal(true);
    const receipt = await ethers.provider.getTransactionReceipt(r.hash);
    expect(ethers.getAddress(receipt.from)).to.equal(ethers.getAddress(safe.address));
    expect((await ethers.provider.getTransaction(r.hash)).nonce).to.equal(2);
    // the window was closed afterwards: a second EVM tx from the safe is refused by the model
    expect(await model.queryWindow({ address: safe.address })).to.equal(null);
  });

  it("safe.sheet_safe_skips_when_already_accepted_and_refuses_without_a_window (ADV)", async () => {
    const account = ethers.Wallet.createRandom().address;
    const safe = await sheetSafe(account);
    const order = [];
    const model = recordingSession(safe, order);
    // no window: the model refuses the EVM tx exactly as Diana would
    const w = model.wrapSigner(new ethers.Wallet(safe.privateKey, ethers.provider), { maxFeePerGas: 212_500_000_000n });
    let err; try { await S.acceptAsSafe({ signer: w, manifest: manifest(), account, gasLimit: 100_000n }); } catch (e) { err = e; }
    expect(String(err?.message)).to.match(/OutsideWindow|no window/);
    expect(await S.hasAcceptedSafe(ethers.provider, manifest(), safe.address, account)).to.equal(false);
    // accept once, then the helper sends nothing at all
    await S.acceptAsOwnSafe({ provider: ethers.provider, session: model, manifest: manifest(), account, safe, noncePoll: { pollMs: 5, tries: 5 } });
    const before = order.length;
    const again = await S.acceptAsOwnSafe({ provider: ethers.provider, session: model, manifest: manifest(), account, safe });
    expect(again.skipped).to.equal(true);
    expect(order.length).to.equal(before);
  });

  it("safe.sheet_safe_failure_is_reported_not_swallowed (an unfunded safe)", async () => {
    const account = ethers.Wallet.createRandom().address;
    const d = sheetLib.deriveSheet(sheetLib.generateWords(), account); // never funded
    const model = recordingSession(d.safe, []);
    let err; try { await S.acceptAsOwnSafe({ provider: ethers.provider, session: model, manifest: manifest(), account, safe: d.safe, noncePoll: { pollMs: 5, tries: 5 } }); } catch (e) { err = e; }
    expect(err).to.be.an("error");
    expect(await S.hasAcceptedSafe(ethers.provider, manifest(), d.safe.address, account)).to.equal(false);
  });

  it("safe.client_read_agrees", async () => {
    const safe = await funded();
    const account = ethers.Wallet.createRandom().address;
    await S.acceptAsSafe({ signer: safe, manifest: manifest(), account });
    const client = new keel.client.KeelClient({ manifest: keel.deployments.parseManifest({
      network: "local", chainId: 31337, milestone: "M1", deployer: safe.address,
      contracts: { KeelAccounts: sys.accounts.target, KeelLedger: sys.ledger.target, KeelRender: sys.render.target, KeelPolicy: sys.policy.target, KeelParams: sys.params.target },
      tokens: { fUSD: { address: sys.fUSD.target, decimals: 6, assetId: 0 } },
      windowTargets: [sys.accounts.target.toLowerCase()], buildHash: "0x" + "ab".repeat(32), deployedAt: "2026-11-28T00:00:00Z",
    }), provider: ethers.provider, wallet: safe });
    expect(await client.acceptsAsSafe(safe.address, account)).to.equal(true);
  });
});
