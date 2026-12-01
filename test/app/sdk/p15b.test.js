"use strict";
// P15 second pass: the SDK problems the web app's author found, each against the REAL merged M1 system
// (test/app/accounts/fixture.js: KeelAccounts, KeelPolicy, KeelLedger, ClaimDesk, DepositBoxFactory, KeelParams,
// KeelRender on the base MockPqcPrecompile with real ML-DSA-87), with the SDK's MODEL session provider.
const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");
const hre = require("hardhat");
const { ethers, rpc, sdk } = require("../../helpers");
const keel = require("../../../sdk/keel");
const { KeelClient, gasLimitFor, strongGasLimitFor, defaultGasPolicy, DEST } = require("../../../sdk/keel/client");
const errors = require("../../../sdk/keel/errors");
const { createApprover, SeedHolder, SHEET_NOT_OWN } = require("../../../sdk/keel/approver/core");
const P = require("../../../sdk/keel/approver/protocol");
const { ModelSessionProvider } = require("../../../sdk/keel/session/model");
const sheetLib = require("../../../sdk/keel/sheet");
const { FakeWorld } = require("./mocks/fakeWindow");
const { user, registeringTransport } = require("./fixture");
const F = require("../accounts/fixture");

const ROOT = path.join(__dirname, "../../..");
const U = 10n ** 6n;
const TO = ethers.getAddress("0x" + "71".repeat(20));
const rejects = async (p, re) => { try { await p; } catch (e) { if (re) expect(e.message).to.match(re); return e; } throw new Error("expected a rejection " + re); };

function manifestOf(sys) {
  return keel.deployments.parseManifest({
    network: "local", chainId: 31337, milestone: "M1", deployer: sys.deployer.address,
    contracts: { KeelAccounts: sys.accounts.target, KeelLedger: sys.ledger.target, KeelRender: sys.render.target, KeelPolicy: sys.policy.target, KeelParams: sys.params.target, ClaimDesk: sys.desk.target, DepositBoxFactory: sys.factory.target },
    tokens: { fUSD: { address: sys.fUSD.target, decimals: 6, assetId: 0 } },
    windowTargets: [sys.accounts.target.toLowerCase(), sys.desk.target.toLowerCase()],
    buildHash: "0x" + "ab".repeat(32), deployedAt: "2026-11-28T00:00:00Z",
  });
}

describe("P15 second pass (real M1 system)", function () {
  let snap, sys, M;
  before(async () => {
    snap = await rpc("evm_snapshot");
    sys = await F.deploySystem();
    M = manifestOf(sys);
  });
  after(async () => { await rpc("evm_revert", [snap]); });

  /** A registered user with an Approver core (auto-approve, screens recorded), a model session and a client. */
  async function setup(label, { sheet = null, provider = ethers.provider, gasPolicy } = {}) {
    const u = await user("p15b/" + label, sys.mocks);
    const screens = [];
    const seeds = new SeedHolder({ idleMs: 60_000 });
    seeds.set(u.seed.slice());
    const holder = { sheet }; // the Approver's own sheet record (set after the address is known)
    const core = createApprover({ manifest: M, account: u.address, publicKey: u.publicKey, rpcs: [ethers.provider], seeds, sheet: () => holder.sheet, confirm: async (s) => { screens.push(s); return true; } });
    const transport = registeringTransport(core, sys.mocks, u);
    const model = new ModelSessionProvider({ getBlockNumber: () => ethers.provider.getBlockNumber(), withPrivateKey: (a, fn) => fn(u.wallet.privateKey) });
    const sent = [];
    const inner = model.wrapSigner(u.wallet);
    const wallet = { address: u.address, sendTransaction: async (tx) => { sent.push(tx); return inner.sendTransaction(tx); } };
    const client = new KeelClient({ manifest: M, provider, wallet, approver: transport, session: model, gasPolicy });
    await client.registerKey({ pqPublicKey: u.publicKey });
    return { u, core, screens, transport, model, client, sent, seeds, holder };
  }
  /** A recovery sheet for `account`, with the safe account's key registered (open() requires it, D27). */
  async function sheetFor(account) {
    const d = sheetLib.deriveSheet(sheetLib.generateWords(), account);
    await sdk.mock.registerKey(sys.mocks.statusMock, d.safe.address, d.safe.pqPublicKey);
    // the safe account (its secp key derived from the sheet) accepts the account (KeelAccounts.acceptAsSafe)
    const sw = new ethers.Wallet(d.safe.privateKey, ethers.provider);
    await rpc("hardhat_setBalance", [sw.address, "0x" + (10n ** 18n).toString(16)]);
    await (await sys.accounts.connect(sw).acceptAsSafe(account, true)).wait();
    return { sheetTip: d.tip, safeAccount: d.safe.address, safePublicKey: ethers.hexlify(d.safe.pqPublicKey), preimages: d.preimages };
  }
  const openWin = { blocks: 3000, maxTxs: 150, maxValueUqor: 20_000_000n };

  it("client.open_and_login_one_approval (window + OPEN ACCOUNT + START SESSION, nonces n and n+1)", async () => {
    const withSheet = await setup("onboard");
    const s3 = await sheetFor(withSheet.u.address);
    withSheet.holder.sheet = s3; // the Approver made this sheet
    const { transport, screens, client } = withSheet;
    const calls0 = transport.calls.length; // the register-key request
    const r = await client.openAndLogin({ sheetTip: s3.sheetTip, safeAccount: s3.safeAccount, ...openWin });
    transport.calls.splice(0, calls0);
    screens.splice(0, calls0);
    // exactly one request, a bundle of three items, shown on one screen
    expect(transport.calls).to.have.length(1);
    expect(transport.calls[0].kind).to.equal("bundle");
    expect(transport.calls[0].items.map((i) => i.kind)).to.deep.equal(["window-open", "evm-call", "evm-call"]);
    expect(screens).to.have.length(1);
    expect(screens[0].items[1].text).to.match(/^KEEL v1 OPEN ACCOUNT/).and.include(`Recovery sheet tip ${s3.sheetTip}`);
    expect(screens[0].items[2].text).to.match(/^KEEL v1 START SESSION/).and.include(`Wallet key may act until block ${r.untilBlock}`);
    const nonceOf = (cd) => sys.accounts.interface.decodeFunctionData(cd.slice(0, 10) === sys.accounts.interface.getFunction("open").selector ? "open" : "startSession", cd).at(-1).nonce;
    expect(nonceOf(transport.calls[0].items[1].calldata) + 1n).to.equal(nonceOf(transport.calls[0].items[2].calldata));
    // on chain: open, pinned, in a session that ends before the window, sheet committed
    expect(await sys.accounts.isOpen(withSheet.u.address)).to.equal(true);
    expect(await sys.accounts.pinnedKeyHash(withSheet.u.address)).to.equal(ethers.keccak256(withSheet.u.publicKey));
    expect(await sys.accounts.sessionUntil(withSheet.u.address)).to.equal(r.untilBlock);
    expect(r.untilBlock < BigInt(r.window.untilBlock)).to.equal(true);
    const [safe, tip, uses] = await sys.policy.sheetOf(withSheet.u.address);
    expect([safe, tip, Number(uses)]).to.deep.equal([s3.safeAccount, s3.sheetTip, 8]);
    expect(r.open.strong).to.equal(true);
    expect(r.startSession.strong).to.equal(true);
    // without a sheet: OPEN ACCOUNT commits nothing, still one approval
    const own = await setup("onboard/plain");
    const k = own.transport.calls.length;
    const plain = await own.client.openAndLogin(openWin);
    expect(own.transport.calls.length - k).to.equal(1);
    expect(await sys.accounts.isOpen(own.u.address)).to.equal(true);
    expect(plain.untilBlock).to.equal(await sys.accounts.sessionUntil(own.u.address));
  });

  it("client.gas_policy_per_call (strong = estimate x 1.10, everyday = estimate x 1.15, overridable)", async () => {
    const c = await setup("gas");
    await c.client.openAndLogin(openWin);
    await F.fund(sys, c.u.address, 5_000n * U);
    const e = await c.client.send({ to: TO, amount: 2n * U, dest: DEST.NEW });
    expect(e.strong).to.equal(false);
    expect(e.gasLimit).to.equal(gasLimitFor(e.estimate));
    const q = await c.client.savePayee({ payee: TO });
    expect(q.strong).to.equal(true);
    // Diana (docs/LIVE_APP_RUN.md): an Approver-signed send used exactly its estimate, so strong calls get 10% headroom
    expect(q.gasLimit).to.equal(strongGasLimitFor(q.estimate));
    expect(q.receipt.status).to.equal(1);
    expect(defaultGasPolicy({ fn: "send", strong: false, estimate: 100n })).to.equal(115n);
    expect(defaultGasPolicy({ fn: "send", strong: true, estimate: 100n })).to.equal(110n);
    expect(defaultGasPolicy({ fn: "send", strong: true, estimate: 480_978n })).to.equal(529_076n);
    // a custom policy sees each call and decides
    const seen = [];
    const d = await setup("gas/custom", { gasPolicy: (x) => { seen.push(x); return x.estimate + 1234n; } });
    await d.client.openAndLogin(openWin);
    expect(seen.map((x) => [x.fn, x.strong])).to.deep.equal([["open", true], ["startSession", true]]);
    expect(d.sent.at(-1).gasLimit).to.equal(seen.at(-1).estimate + 1234n);
    console.log(`      E send: estimate ${e.estimate} -> gasLimit ${e.gasLimit} (used ${e.receipt.gasUsed}); EQ savePayee: estimate ${q.estimate} -> gasLimit ${q.gasLimit} (used ${q.receipt.gasUsed})`);
  });

  it("client.fresh_nonce_with_default_ethers_provider (ADV: fast blocks, cached transaction count)", async () => {
    // A default ethers provider (250 ms request cache) over the in-process Hardhat node (automine: a block per tx).
    const bp = new ethers.BrowserProvider(hre.network.provider);
    const c = await setup("nonce", { provider: bp });
    await c.client.openAndLogin(openWin);
    await F.fund(sys, c.u.address, 1_000n * U);
    // the hazard is real: the provider's own getTransactionCount answers from its cache right after a mined tx
    const t0 = Date.now();
    const before = await bp.getTransactionCount(c.u.address, "pending");
    await (await c.client.wallet.sendTransaction({ to: sys.accounts.target, data: c.client.encodeE("send", [TO, 0, 1n * U, DEST.NEW, ethers.ZeroHash, null]), gasLimit: 400_000n, nonce: before })).wait();
    const cached = await bp.getTransactionCount(c.u.address, "pending");
    if (Date.now() - t0 < 200) expect(cached, "ethers served a cached count").to.equal(before);
    expect(await c.client.freshNonce()).to.equal(before + 1);
    // back-to-back sends through the client never reuse a nonce
    const nonces = [];
    for (let i = 0; i < 6; i++) nonces.push((await c.client.send({ to: TO, amount: 1n * U, dest: DEST.NEW })).nonce);
    for (let i = 1; i < nonces.length; i++) expect(nonces[i]).to.equal(nonces[i - 1] + 1);
    expect(await ethers.provider.getTransactionCount(c.u.address, "pending")).to.equal(nonces.at(-1) + 1);
  });

  it("approver.facts_protocol_origin_and_window_pinned (ADV)", async () => {
    const APP = "https://keel.app";
    const u = await user("p15b/facts", sys.mocks);
    const sh = await sheetFor(u.address);
    const seeds = new SeedHolder({ idleMs: 60_000 });
    seeds.set(u.seed.slice());
    const core = createApprover({ manifest: M, account: u.address, publicKey: u.publicKey, rpcs: [ethers.provider], seeds, sheet: () => sh, confirm: async () => true });
    const world = new FakeWorld();
    const app = world.window(APP);
    const evil = world.window("https://evil.example");
    let endpoint = null, apWin = null;
    world.page(APP + "/approve.html#/create", (w) => { apWin = w; endpoint = new P.ApproverEndpoint({ self: w, allowedOrigins: [APP], handle: (m) => core.handle(m), facts: () => core.facts() }); });
    const t = new P.SameOriginTransport({ self: app, timeoutMs: 2_000 });
    const got = [], bad = [];
    t.onFacts({ chainId: 31337 }, (f) => got.push(f), (e) => bad.push(e.code));
    await t.openPage("create");
    // asked: the answer is the Approver's own public facts
    const f = await t.facts({ chainId: 31337 });
    expect(f.account).to.equal(u.address);
    expect(f.publicKey).to.equal(ethers.hexlify(u.publicKey));
    expect([f.sheetTip, f.safeAccount, f.safePublicKey]).to.deep.equal([sh.sheetTip, sh.safeAccount, sh.safePublicKey]);
    // pushed by the window this page opened: accepted
    endpoint.pushFacts(await core.facts());
    await new Promise((r) => setTimeout(r, 20));
    expect(got).to.have.length(1);
    // pushed by another origin, or by another window on the pinned origin: ignored (never reaches the listener)
    const forged = P.makeFacts({ chainId: 31337, account: u.address, publicKey: ethers.hexlify(u.publicKey), sheetTip: ethers.id("attacker sheet"), safeAccount: TO });
    evil.proxyTo(app).postMessage(forged, APP);
    const other = world.window(APP);
    other.proxyTo(app).postMessage(forged, APP);
    apWin.proxyTo(app).postMessage({ ...forged, chainId: 9800 }, APP); // right window, wrong chain: refused by validation
    apWin.proxyTo(app).postMessage({ ...forged, text: "trust me" }, APP); // unknown field: refused
    await new Promise((r) => setTimeout(r, 20));
    expect(got).to.have.length(1);
    expect(bad).to.deep.equal(["BadFacts", "BadFacts"]);
    expect(t.rejected).to.be.at.least(2);
    // the message format itself is strict
    expect(() => P.validateFacts({ ...forged, safeAccount: null })).to.throw(/come together/);
    expect(() => P.validateFacts({ ...forged, publicKey: "0x1234" })).to.throw(/publicKey/);
    // the Approver answers facts requests only from its allowed origins
    const evilT = new P.PostMessageTransport({ self: evil, peerOrigin: APP, approverUrl: APP + "/approve.html", timeoutMs: 300 });
    evilT.peer = evil.proxyTo(apWin); evilT.ready = Promise.resolve(); // it even holds a handle to the real Approver window
    await rejects(evilT.facts({ chainId: 31337 }), /Timeout/);
    t.close(); evilT.close();
  });

  it("approver.refuses_open_or_set_safe_with_a_sheet_it_did_not_make (ADV)", async () => {
    const c = await setup("sheet");
    const mine = await sheetFor(c.u.address);
    const theirs = await sheetFor(c.u.address); // e.g. a page that swapped in the attacker's own sheet
    const head = await ethers.provider.getBlockNumber();
    const auth = (n) => ({ nonce: BigInt(n), deadlineBlock: BigInt(head + 300), sig: "0x" });
    const openCd = (s) => sys.accounts.interface.encodeFunctionData("open", [s.sheetTip, s.safeAccount, auth(0)]);
    const req = (calldata) => P.makeRequest({ kind: "evm-call", chainId: 31337, account: c.u.address, app: sys.accounts.target, calldata });
    const coreWith = (sheet) => {
      const seeds = new SeedHolder({ idleMs: 60_000 });
      seeds.set(c.u.seed.slice());
      const screens = [];
      return { screens, core: createApprover({ manifest: M, account: c.u.address, publicKey: c.u.publicKey, rpcs: [ethers.provider], seeds, sheet: () => sheet, confirm: async (s) => { screens.push(s); return true; } }) };
    };
    // 1. an Approver that never made a sheet refuses any sheet, and never shows the request
    const none = coreWith(null);
    let r = await none.core.handle(req(openCd(theirs)));
    expect(r.ok).to.equal(false);
    expect(r.error.code).to.equal("SheetNotOwn");
    expect(r.error.message).to.include(SHEET_NOT_OWN.slice(0, 40));
    expect(none.screens).to.have.length(0);
    // ... but opening WITHOUT a sheet is fine
    r = await none.core.handle(req(sys.accounts.interface.encodeFunctionData("open", [ethers.ZeroHash, ethers.ZeroAddress, auth(0)])));
    expect(r.ok, JSON.stringify(r.error)).to.equal(true);
    // 2. an Approver with its own sheet refuses another tip, another safe account, or a mix of both
    const own = coreWith(mine);
    for (const [label, s] of [["their sheet", theirs], ["my tip, their safe account", { ...mine, safeAccount: theirs.safeAccount }], ["their tip, my safe account", { ...mine, sheetTip: theirs.sheetTip }]]) {
      r = await own.core.handle(req(openCd(s)));
      expect(r.error?.code, label).to.equal("SheetNotOwn");
      r = await own.core.handle(req(sys.accounts.interface.encodeFunctionData("setSafeAccount", [s.safeAccount, s.sheetTip, auth(1)])));
      expect(r.error?.code, label + " (SET SAFE ACCOUNT)").to.equal("SheetNotOwn");
    }
    expect(own.screens).to.have.length(0);
    // inside a bundle the whole approval is refused (nothing at all is signed)
    const bundle = P.makeRequest({ kind: "bundle", chainId: 31337, account: c.u.address, items: [{ kind: "evm-call", app: sys.accounts.target, calldata: sys.accounts.interface.encodeFunctionData("startSession", [BigInt(head + 500), auth(1)]) }, { kind: "evm-call", app: sys.accounts.target, calldata: openCd(theirs) }] });
    expect((await own.core.handle(bundle)).error.code).to.equal("SheetNotOwn");
    // its own sheet passes
    r = await own.core.handle(req(openCd(mine)));
    expect(r.ok, JSON.stringify(r.error)).to.equal(true);
    expect(own.screens).to.have.length(1);
    // 3. end to end: a client asked to open with a foreign sheet gets nothing signed and sends nothing
    const n = c.sent.length;
    c.core = coreWith(mine).core;
    const t2 = registeringTransport(c.core, sys.mocks, c.u);
    const cl = new KeelClient({ manifest: M, provider: ethers.provider, wallet: c.client.wallet, approver: t2, session: c.model });
    const err = await rejects(cl.openAndLogin({ sheetTip: theirs.sheetTip, safeAccount: theirs.safeAccount, ...openWin }), /SheetNotOwn/);
    expect(errors.explainError(err).code).to.equal("SheetNotOwn");
    expect(c.sent.length).to.equal(n);
    expect(await sys.accounts.isOpen(c.u.address)).to.equal(false);
  });

  it("approver.window_text_in_plain_words (no 'EVM window', no 'uqor')", async () => {
    const c = await setup("words");
    await c.client.openAndLogin({ blocks: 15_000, maxTxs: 120, maxValueUqor: 12_000_000n });
    const win = c.screens.find((s) => s.items[0].kind === "window-open").items[0].text;
    expect(win).to.match(/^Log in from this browser for about 6 hours; this browser may then spend up to 12 QOR on fees and send up to 120 transactions, only to Keel\.\nNetwork fee for this step: up to 0\.\d+ QOR\.$/);
    await c.client.logout();
    const close = c.screens.at(-1).items[0].text;
    expect(close).to.match(/^Log this browser out of QoreChain\./);
    for (const t of [win, close]) { expect(t).to.not.match(/EVM window/i); expect(t).to.not.match(/uqor/i); }
    const k = require("../../../sdk/keel/approver/core");
    expect(k.aboutDuration(17_280)).to.equal("about 7 hours");
    expect(k.aboutDuration(1_000)).to.equal("about 24 minutes");
    expect(k.qorWords(20_000_000n)).to.equal("20 QOR");
    expect(k.qorWords(1n)).to.equal("0.01 QOR"); // rounded up: never understates a cost
  });

  it("errors.table_covers_every_contract_error (exhaustive against the ABIs and KeelErrors.sol)", async () => {
    // every custom error declared in KeelErrors.sol ...
    const src = fs.readFileSync(path.join(ROOT, "contracts/app/interfaces/KeelErrors.sol"), "utf8").replace(/\/\/[^\n]*/g, "");
    const declared = [...src.matchAll(/\berror\s+(\w+)\s*\(([^)]*)\)\s*;/g)].map((m) => `${m[1]}(${m[2].split(",").map((p) => p.trim().split(/\s+/)[0]).filter(Boolean).join(",")})`);
    expect(declared.length).to.be.at.least(58); // 58 since the admin and brake errors were deleted (FORMAL_SAFETY C6); a parse floor, not the check
    // ... and every error in the ABI of every merged contract (PhaseNotDeployed, QorePQC's, library errors)
    const merged = ["KeelAccounts", "KeelPolicy", "KeelLedger", "ClaimDesk", "DepositBoxFactory", "DepositBox", "KeelParams", "KeelRender", "WQOR", "QorePQC"];
    const fromAbi = new Set();
    for (const n of merged) {
      const art = await hre.artifacts.readArtifact(n);
      for (const e of art.abi.filter((x) => x.type === "error")) fromAbi.add(`${e.name}(${e.inputs.map((i) => i.type).join(",")})`);
    }
    expect(fromAbi.has("PhaseNotDeployed(bytes4)")).to.equal(true);
    const all = [...new Set([...declared, ...fromAbi])];
    const missing = all.filter((s) => !errors.CONTRACT[s]);
    expect(missing, "errors with no plain-words entry").to.deep.equal([]);
    // each one decodes from real revert data to its stable code and a short sentence
    const iface = new ethers.Interface(all.map((s) => `error ${s}`));
    const codes = new Set();
    for (const s of all) {
      const frag = iface.getError(s);
      const args = frag.inputs.map((i) => (i.type === "uint8" ? 1 : i.type === "bytes4" ? "0x12345678" : i.type === "address" ? TO : 7n));
      const x = errors.explainError({ data: iface.encodeErrorResult(frag, args) });
      expect(x.kind, s).to.equal("refused");
      expect(x.title.length, s).to.be.within(5, 70);
      expect(x.plain.length, s).to.be.within(8, 260);
      expect(x.plain, s).to.not.match(/uqor|EVM window|revert|0x[0-9a-f]{8}/i);
      codes.add(x.code);
    }
    expect(codes.size).to.be.at.least(all.length - 1); // LimitExceeded's code depends on its bucket
    // LimitExceeded: one entry per bucket; 8 has two readings, told apart by the pending count
    const lim = (w) => ({ data: iface.encodeErrorResult("LimitExceeded", [w]) });
    for (let w = 1; w <= 8; w++) expect(errors.explainError(lim(w)).code).to.equal(`LimitExceeded.${errors.BUCKETS[w]}`);
    expect(errors.explainError(lim(8), { pendingOutflows: 3 }).code).to.equal("LimitExceeded.total");
    expect(errors.explainError(lim(8), { pendingOutflows: 8 }).code).to.equal("LimitExceeded.pendingCap");
    // the chain's admission refusals, by their measured TEXT (LIVE_GATES W2, W4, W6, W9): code 27 has four meanings
    const chain = [
      ["account qor1q5pt… has no open EVM authorisation window; open one with MsgOpenEVMWindow", "Chain.LoggedOut"],
      ["(remaining: 293 blocks, 0 transactions, 993174 uqor; this transaction needs 3413 uqor): EVM authorisation window exhausted", "Chain.BudgetUsed"],
      ["the window does not list 0x0Bbb… as an allowed recipient: EVM authorisation window exhausted", "Chain.NotInLogin"],
      ["the window admits listed recipients only, not contract creation: EVM authorisation window exhausted", "Chain.CreationRefused"],
      ["(remaining: 853 blocks, 0 transactions, 1334314 uqor): EVM authorisation window exhausted", "Chain.TxsUsed"],
      ["account … has no usable registered post-quantum key; the EVM lane requires one", "Chain.NoKey"],
      ["account has a registered PQC key and must include the hybrid signature extension (hybrid mode: required)", "Chain.NeedsApprover"],
      ["PQC signature verification failed", "Chain.BadApproverSig"],
      ["account … has a registered PQC key; register and migrate need its hybrid signature", "Chain.AlreadyRegistered"],
      ["nonce too low: next nonce 40, tx nonce 39", "Chain.NonceOutOfStep"],
    ];
    for (const [text, code] of chain) {
      const x = errors.explainError({ code: -32000, message: text, shortMessage: "could not coalesce error", info: { error: { code: -32000, message: text } } });
      expect(x.code, text).to.equal(code);
      expect(x.plain, text).to.not.match(/uqor|EVM window/i);
    }
    for (const k of Object.keys(errors.LOCAL)) expect(errors.explainError({ code: k, message: k }).code).to.equal(k);
  });

  it("errors.limit_exceeded_8_daily_total_vs_pending_cap (real KeelPolicy)", async () => {
    const c = await setup("lim8");
    await c.client.openAndLogin(openWin);
    await F.fund(sys, c.u.address, 20_000n * U);
    // eight sends to someone new above the instant 1,000 are held 24 h; the ninth hits the cap of 8 waiting items
    for (let i = 0; i < 8; i++) {
      const r = await c.client.send({ to: TO, amount: 1_001n * U, dest: DEST.NEW, strong: true });
      expect(F.held(sys, r.receipt).kind).to.equal(F.Kind.SEND);
    }
    const capErr = await rejects(c.client.send({ to: TO, amount: 1_001n * U, dest: DEST.NEW, strong: true }));
    expect(errors.decodeRevert(errors.revertData(capErr))).to.deep.include({ name: "LimitExceeded" });
    const cap = await c.client.explainError(capErr);
    expect(cap.code).to.equal("LimitExceeded.pendingCap");
    expect(cap.plain).to.match(/At most 8 sends or withdrawals can wait at once/);
    // the daily total: lower it (wallet key, instant) below the next send
    const d = await setup("lim8/total");
    await d.client.openAndLogin(openWin);
    await F.fund(sys, d.u.address, 100n * U);
    await d.client.setLimits({ eNewPerDayUsd: 100n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 5n * U }, { strong: false });
    const totErr = await rejects(d.client.send({ to: TO, amount: 6n * U, dest: DEST.NEW }));
    const tot = await d.client.explainError(totErr);
    expect(tot.code).to.equal("LimitExceeded.total");
    // and a plain eNew refusal names its own bucket
    const e1 = await d.client.explainError(await rejects(d.client.send({ to: TO, amount: 101n * U, dest: DEST.NEW })));
    expect(["LimitExceeded.eNew", "LimitExceeded.total"]).to.include(e1.code);
  });

  it("sdk.encoder_reached_through_one_file_inside_sdk_keel", () => {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.(js|mjs|cjs)$/.test(e.name) ? [path.join(d, e.name)] : []));
    const SDK = path.join(ROOT, "sdk/keel");
    const outside = [];
    for (const f of walk(SDK)) {
      const code = fs.readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const m of code.matchAll(/(?:require\(|import\(|from\s+)\s*["'](\.[^"']+)["']/g)) {
        const target = path.resolve(path.dirname(f), m[1]);
        if (!target.startsWith(SDK + path.sep)) outside.push(`${path.relative(ROOT, f)} -> ${m[1]}`.split(path.sep).join("/"));
      }
    }
    expect(outside).to.deep.equal(["sdk/keel/session/qore-cosmos.mjs -> ../../../scripts/lib/qore-cosmos.mjs"]);
  });
});
