"use strict";
// P15 S1: KeelClient end to end against contracts (A2.3, A3.4, A7.2). Contracts: KeelRender (real) behind
// MiniAccountsHarness (P03: exact IKeelAccounts.send, render(msg.data) + PQGate) and AccountsClientMock (P15: every
// function the S1 client calls, same strong-key check). Real ML-DSA-87; the session is the labelled MODEL provider.
const { expect } = require("chai");
const { ethers, withMocks } = require("../../helpers");
const keel = require("../../../sdk/keel");
const { KeelClient, gasLimitFor, DEST } = require("../../../sdk/keel/client");
const { ModelSessionProvider } = require("../../../sdk/keel/session/model");
const sheet = require("../../../sdk/keel/sheet");
const { deployClientSystem, user, approverFor, registeringTransport } = require("./fixture");

const RENDER_SEL = ethers.id("render(address,bytes)").slice(0, 10);
const rejects = async (p, re) => { try { await p; } catch (e) { expect(e.message).to.match(re); return e; } throw new Error("expected a rejection " + re); };
const TO = ethers.getAddress("0x" + "77".repeat(20));

describe("P15 KeelClient", function () {
  const mocks = withMocks();
  let S;
  before(async () => { S = await deployClientSystem(); });

  /** A client for a fresh user: Approver core + registering transport, model session (window rules enforced on every tx). */
  async function setup(label, { open = true, login = true, manifest = S.manifest } = {}) {
    const u = await user(label, mocks);
    const appr = approverFor(u, manifest);
    const transport = registeringTransport(appr.core, mocks, u);
    const model = new ModelSessionProvider({ getBlockNumber: () => ethers.provider.getBlockNumber(), withPrivateKey: (a, fn) => fn(u.wallet.privateKey) });
    const sent = [];
    const inner = model.wrapSigner(u.wallet);
    const wallet = { address: u.address, sendTransaction: async (tx) => { sent.push(tx); return inner.sendTransaction(tx); } };
    const client = new KeelClient({ manifest, provider: ethers.provider, wallet, approver: transport, session: model });
    await client.registerKey({ pqPublicKey: u.publicKey });
    if (open || login) await client.ensureWindow();
    if (open) await client.open();
    if (login) await client.login({ blocks: 3000, maxTxs: 100, maxValueUqor: 10_000_000n, minSessionBlocks: 10 });
    return { u, appr, transport, model, client, sent };
  }
  const calledEvents = async (rc) => rc.logs.map((l) => { try { return S.accounts.interface.parseLog(l); } catch { return null; } }).filter((e) => e && e.name === "Called");

  it("client.render_sign_matches_contract", async () => {
    // 1. MiniAccountsHarness: the exact IKeelAccounts.send, verified by PQGate over render(msg.data)
    const miniManifest = keel.deployments.parseManifest({ ...S.manifestJson, contracts: { ...S.manifestJson.contracts, KeelAccounts: S.A.mini }, windowTargets: [S.A.mini.toLowerCase(), S.A.render.toLowerCase()] });
    const u = await user("client/mini", mocks);
    await (await S.mini.pin(u.address, ethers.keccak256(u.publicKey))).wait();
    const appr = approverFor(u, miniManifest);
    const mt = registeringTransport(appr.core, mocks, u);
    const client = new KeelClient({ manifest: miniManifest, provider: ethers.provider, wallet: u.wallet, approver: mt });
    const args = [TO, 0, 1_250_000_000n, DEST.NEW, ethers.ZeroHash, null];
    const { data, text } = await client.strongCall("send", args, { auth: { nonce: 42n } }); // Mini has no nonce bitmap
    const data0 = mt.calls[0].calldata; // what the Approver was asked about: the call with an EMPTY signature
    expect(S.mini.interface.decodeFunctionData("send", data0)[5].sig).to.equal("0x");
    const contractText = ethers.getBytes(await S.mini.render(u.address, data0));
    expect(ethers.hexlify(text)).to.equal(ethers.hexlify(contractText));
    expect(ethers.toUtf8String(text)).to.include("Amount 1250.00 fUSD").and.include("Nonce 42");
    expect(appr.screens[0].items[0].text).to.equal(ethers.toUtf8String(contractText)); // the Approver showed the contract's text
    // the signed calldata renders to the same bytes (the renderer ignores sig) and the contract verifies it
    expect(ethers.hexlify(ethers.getBytes(await S.mini.render(u.address, data)))).to.equal(ethers.hexlify(contractText));
    const sent = await client.sendTx(data, { to: S.A.mini });
    const ev = S.mini.interface.parseLog(sent.receipt.logs[0]);
    expect(ev.args.textHash).to.equal(ethers.keccak256(text));
    // tamper with the signed amount: the contract re-renders and the signature no longer verifies
    const d = S.mini.interface.decodeFunctionData("send", data);
    const tampered = S.mini.interface.encodeFunctionData("send", [d[0], d[1], 125_000_000_000n, d[3], d[4], d[5]]);
    await expect(u.wallet.sendTransaction({ to: S.A.mini, data: tampered, gasLimit: 2_000_000n })).to.be.revertedWithCustomError(S.mini, "BadSignature");

    // 2. AccountsClientMock: every strong-key method of the client; the verified text is the contract's render
    const c = await setup("client/strong");
    c.appr.own.sheet = { sheetTip: ethers.id("tip"), safeAccount: TO }; // the Approver signs SET SAFE ACCOUNT only for its own sheet
    const strong = [
      () => c.client.send({ to: TO, amount: 5_000_000n, dest: DEST.NEW, strong: true }),
      () => c.client.withdraw({ to: TO, amount: 7_000_000n, dest: DEST.NEW }),
      () => c.client.savePayee({ payee: TO }),
      () => c.client.setLimits({ eNewPerDayUsd: 200_000_000n, ePayeePerDayUsd: 500_000_000n, eSwapPerDayUsd: 500_000_000n, eBorrowMaxUsd: 250_000_000n, dailyTotalUsd: 25_000_000_000n }),
      () => c.client.cancel(3, { strong: true }),
      () => c.client.setSafeAccount({ safeAccount: TO, sheetTip: ethers.id("tip") }),
    ];
    for (const fn of strong) {
      const before = c.transport.calls.length;
      const r = await fn();
      const [ev2] = await calledEvents(r.receipt);
      expect(ev2.args.strong).to.equal(true);
      const asked = c.transport.calls[before];
      expect(asked.kind).to.equal("evm-call");
      expect(Object.keys(asked).sort()).to.deep.equal(["account", "app", "calldata", "chainId", "kind"]); // no text is sent to the Approver
      const t = ethers.getBytes(await S.accounts.render(c.u.address, asked.calldata));
      expect(ev2.args.textHash).to.equal(ethers.keccak256(t));
      expect(c.appr.screens.at(-1).items[0].text).to.equal(ethers.toUtf8String(t));
    }
    // nonces: lowest unused first, each consumed once
    expect(await S.accounts.nonceUsed(c.u.address, 0)).to.equal(true);
    expect(await c.client.pickNonce()).to.equal(BigInt(2 + strong.length)); // open (0), startSession (1), then six
  });

  it("client.no_signature_if_render_mismatch (ADV, stubbed RPC returns altered text)", async () => {
    const u = await user("client/mismatch", mocks);
    let asked = 0;
    const approver = { request: async () => { asked++; throw new Error("the Approver must not be asked"); } };
    const sent = [];
    const wallet = { address: u.address, sendTransaction: async (tx) => { sent.push(tx); return u.wallet.sendTransaction(tx); } };
    const hex = (s) => Buffer.from(s).toString("hex");
    const tamper = (from, to) => ({
      call: async (tx) => { const raw = await ethers.provider.call(tx); return tx.data.startsWith(RENDER_SEL) ? raw.replace(hex(from), hex(to)) : raw; },
      estimateGas: (tx) => ethers.provider.estimateGas(tx), getBlockNumber: () => ethers.provider.getBlockNumber(), getTransactionCount: (a, b) => ethers.provider.getTransactionCount(a, b),
    });
    const cases = [
      ["amount", tamper("Amount 10.00 fUSD", "Amount 1.000 fUSD"), {}],
      ["recipient", tamper(TO.slice(2, 12), "9999999999"), {}],
      ["destination type", tamper("Destination type NEW (over", "Destination type NEW (ovex"), {}],
      ["second endpoint lies", ethers.provider, { extraRpcs: [tamper("Amount 10.00", "Amount 99.00")] }],
      ["first endpoint lies", tamper("Nonce 0", "Nonce 1"), { extraRpcs: [ethers.provider] }],
    ];
    for (const [label, provider, extra] of cases) {
      const client = new KeelClient({ manifest: S.manifest, provider, wallet, approver, ...extra });
      await rejects(client.send({ to: TO, amount: 10_000_000n, dest: DEST.NEW, strong: true }), /RenderMismatch/);
      expect(asked, label).to.equal(0);
      expect(sent, label).to.have.length(0);
    }
    // local and contract disagree because the bundled manifest describes the asset differently: refused too
    const m2 = keel.deployments.parseManifest({ ...S.manifestJson, tokens: { fUSD: { ...S.manifestJson.tokens.fUSD, decimals: 18 } } });
    await rejects(new KeelClient({ manifest: m2, provider: ethers.provider, wallet, approver }).send({ to: TO, amount: 10_000_000n, strong: true }), /RenderMismatch/);
    expect(asked).to.equal(0);
    // an Approver (or transport) that returns a signature over anything else: refused before sending
    const appr = approverFor(u, S.manifest);
    const liar = { request: async (f) => { const other = { ...f, calldata: S.accounts.interface.encodeFunctionData("unfreeze", [[0n, 10n ** 6n, "0x"]]) }; return new keel.protocol.DirectTransport(appr.core).request(other); } };
    await rejects(new KeelClient({ manifest: S.manifest, provider: ethers.provider, wallet, approver: liar }).send({ to: TO, amount: 10_000_000n, strong: true }), /BadApproverSignature/);
    expect(sent).to.have.length(0);
  });

  it("client.gas_limit_estimate_x1_15", async () => {
    expect(gasLimitFor(1_000_000n)).to.equal(1_150_000n);
    expect(gasLimitFor(100n)).to.equal(115n);
    expect(gasLimitFor(101n)).to.equal(117n); // 116.15 rounded up
    expect(gasLimitFor(1n)).to.equal(2n);
    expect(gasLimitFor(420_000)).to.equal(483_000n);
    const c = await setup("client/gas");
    const n = c.sent.length;
    const r = await c.client.send({ to: TO, amount: 1_000_000n, dest: DEST.NEW });
    const tx = c.sent[n];
    const est = await ethers.provider.estimateGas({ from: c.u.address, to: S.A.accounts, data: tx.data });
    expect(tx.gasLimit).to.equal(gasLimitFor(est)).and.equal(r.gasLimit);
    expect(r.estimate).to.equal(est);
    expect(r.receipt.gasUsed <= tx.gasLimit).to.equal(true);
    // a strong-key action: the per-call policy sends it with gasLimit = estimate x 1.10 (on Diana an Approver-signed
    // send used exactly its estimate, so the plain estimate had no headroom; docs/LIVE_APP_RUN.md)
    const r2 = await c.client.savePayee({ payee: TO });
    expect(r2.strong).to.equal(true);
    expect(r2.gasLimit).to.equal(keel.client.strongGasLimitFor(r2.estimate));
    expect(r2.receipt.gasUsed <= r2.gasLimit).to.equal(true);
    console.log(`      E send: estimate ${r.estimate}, gasLimit ${r.gasLimit}, used ${r.receipt.gasUsed}; EQ savePayee: estimate ${r2.estimate}, gasLimit ${r2.gasLimit}, used ${r2.receipt.gasUsed}`);
  });

  it("client.methods_end_to_end", async () => {
    const c = await setup("client/e2e", { open: false, login: false });
    const { client, u, appr, model } = c;
    const words = sheet.generateWords();
    const sh = sheet.deriveSheet(words, u.address);
    appr.own.sheet = { sheetTip: sh.tip, safeAccount: sh.safe.address }; // made in this Approver
    // onboarding: window, open with the sheet tip, login (ONE approval: window + START SESSION)
    await client.ensureWindow();
    await client.open({ sheetTip: sh.tip, safeAccount: sh.safe.address });
    expect(await S.accounts.isOpen(u.address)).to.equal(true);
    expect(await S.accounts.pinnedKeyHash(u.address)).to.equal(ethers.keccak256(u.publicKey));
    const nScreens = appr.screens.length;
    const login = await client.login({ blocks: 3000, maxTxs: 100, maxValueUqor: 10_000_000n, minSessionBlocks: 10 });
    expect(login.reusedWindow).to.equal(true); // ensureWindow's window is reused
    const login2 = await (async () => { await model.closeWindow({ address: u.address, coSign: async (b) => ethers.getBytes((await new keel.protocol.DirectTransport(appr.core).request({ kind: "window-close", chainId: 31337, account: u.address, calldata: ethers.hexlify(b) }))[0]) }); return client.login({ blocks: 3000, maxTxs: 100, maxValueUqor: 10_000_000n, minSessionBlocks: 10 }); })();
    expect(login2.reusedWindow).to.equal(false);
    const bundle = appr.screens.at(-1);
    expect(bundle.items.map((i) => i.kind)).to.deep.equal(["window-open", "evm-call"]);
    expect(bundle.items[1].text).to.match(/^KEEL v1 START SESSION/).and.include(`Wallet key may act until block ${login2.untilBlock}`);
    expect(appr.screens.length).to.equal(nScreens + 3); // reuse (1), close (1), bundled login (1)
    expect(await S.accounts.sessionUntil(u.address)).to.equal(login2.untilBlock);
    const w = await model.queryWindow({ address: u.address });
    expect(login2.untilBlock <= w.untilBlock).to.equal(true); // the session never outlasts the window (D38)

    const ev = async (p) => (await calledEvents((await p).receipt))[0].args;
    // wallet-key (E) actions: no Approver involved
    const asked = c.transport.calls.length;
    expect((await ev(client.send({ to: TO, amount: 1_000_000n }))).strong).to.equal(false);
    expect((await ev(client.withdraw({ to: TO, amount: 1_000_000n, dest: DEST.SAVED_PAYEE }))).strong).to.equal(false);
    expect((await ev(client.removePayee(TO))).strong).to.equal(false);
    expect((await ev(client.setLimits({ eNewPerDayUsd: 1n, ePayeePerDayUsd: 1n, eSwapPerDayUsd: 1n, eBorrowMaxUsd: 1n, dailyTotalUsd: 1n }, { strong: false }))).strong).to.equal(false);
    expect((await ev(client.cancel(9))).strong).to.equal(false);
    expect((await ev(client.execute(9, "0x1234"))).selector).to.equal(S.accounts.interface.getFunction("execute").selector);
    expect(c.transport.calls.length).to.equal(asked);
    // the contract refuses E withdrawals to new addresses, and the client defaults those to the strong key
    await rejects(client.withdraw({ to: TO, amount: 1n, dest: DEST.NEW, strong: false }), /OutsideNeedsPayee|reverted/);
    expect((await ev(client.withdraw({ to: TO, amount: 1n, dest: DEST.NEW }))).strong).to.equal(true);
    // strong-key actions
    expect((await ev(client.send({ to: TO, amount: 2_000_000n, strong: true }))).strong).to.equal(true);
    expect((await ev(client.savePayee({ payee: TO }))).strong).to.equal(true);
    expect((await ev(client.cancel(9, { strong: true }))).strong).to.equal(true);
    // recovery sheet: anyone may submit the next preimage; the derivation agrees with the contract's W check
    const stranger = await user("client/e2e/stranger");
    const sc = new KeelClient({ manifest: S.manifest, provider: ethers.provider, wallet: stranger.wallet });
    await rejects(sc.sheetMove(u.address, sh.preimages[1]), /BadSheet|reverted/); // out of order
    await sc.sheetMove(u.address, sh.preimages[0]);
    expect(await S.accounts.sheetTip(u.address)).to.equal(sh.preimages[0]);
    await rejects(sc.sheetMove(u.address, sh.preimages[0]), /BadSheet|reverted/); // a used link cannot be replayed
    expect(await S.accounts.frozen(u.address)).to.equal(true); // the sheet froze the account and ended the session
    // unfreeze (EQ), new tip, logout, then everything outside a window is refused by the model before it is sent
    await client.unfreeze();
    expect(await S.accounts.frozen(u.address)).to.equal(false);
    const sh2 = sheet.deriveSheet(sheet.generateWords(), u.address);
    appr.own.sheet = { sheetTip: sh2.tip, safeAccount: sh2.safe.address };
    await client.setSafeAccount({ safeAccount: sh2.safe.address, sheetTip: sh2.tip });
    await sc.sheetMove(u.address, sh2.preimages[0]);
    await client.unfreeze();
    await client.login({ blocks: 3000, maxTxs: 100, maxValueUqor: 10_000_000n, minSessionBlocks: 10 });
    await client.logout();
    expect(await S.accounts.sessionUntil(u.address)).to.equal(0n);
    expect(await model.queryWindow({ address: u.address })).to.equal(null);
    await rejects(client.execute(1, "0x"), /OutsideWindow/); // the contract would accept it (ANY); the window model refuses it
    // freeze: closes the window too
    await client.login({ blocks: 3000, maxTxs: 100, maxValueUqor: 10_000_000n, minSessionBlocks: 10 });
    await client.freeze();
    expect(await S.accounts.frozen(u.address)).to.equal(true);
    expect(await model.queryWindow({ address: u.address })).to.equal(null);
    const kinds = model.log.map((l) => l.kind);
    expect(kinds[0]).to.equal("register");
    expect(kinds.at(-1)).to.equal("close");
  });
});
