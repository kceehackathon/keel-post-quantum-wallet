"use strict";
// P15 S1: Approver protocol, transports and checks (A3.3). Real KeelRender behind AccountsClientMock; real ML-DSA-87.
const { expect } = require("chai");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { ethers, withMocks } = require("../../helpers");
const keel = require("../../../sdk/keel");
const { createApprover, SeedHolder, MISMATCH } = require("../../../sdk/keel/approver/core");
const P = require("../../../sdk/keel/approver/protocol");
const { FakeWorld } = require("./mocks/fakeWindow");
const { deployClientSystem, user, approverFor } = require("./fixture");

const INPAGE = pathToFileURL(path.join(__dirname, "../../../sdk/keel/session/inpage.mjs")).href;
const APP = "https://keel.app";
const tick = () => new Promise((r) => setImmediate(r));
const settle = async (n = 10) => { for (let i = 0; i < n; i++) await tick(); };

// minimal protobuf writer for hand-made (malicious) messages the real encoder refuses to build
const pb = {
  varint(n) { const o = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; o.push(b); } while (v); return o; },
  len(f, b) { return [...pb.varint((f << 3) | 2), ...pb.varint(b.length), ...b]; },
  str(f, s) { return pb.len(f, [...new TextEncoder().encode(s)]); },
  uint(f, n) { return [...pb.varint(f << 3), ...pb.varint(n)]; },
};
function openMsgBytes({ sender, blocks = 100, maxTxs = 10, maxValue = "1000000", nativeOnly = false, targets = [], validators = [] }) {
  return Uint8Array.from([...pb.str(1, sender), ...pb.uint(2, blocks), ...pb.uint(3, maxTxs), ...pb.str(4, maxValue), ...(nativeOnly ? pb.uint(5, 1) : []),
    ...targets.flatMap((t) => pb.str(6, t)), ...validators.flatMap((v) => pb.str(7, v))]);
}

describe("P15 Approver", function () {
  const mocks = withMocks();
  let S, u, ip, qc, signBytesFor;

  before(async () => {
    S = await deployClientSystem();
    u = await user("approver/u", mocks);
    ip = await import(INPAGE);
    qc = ip.qoreCosmos;
    signBytesFor = ({ messages, privateKey = u.wallet.privateKey, chainId = "keel-local-model", fee = qc.feeFor(400_000), memo }) => {
      if (memo) return qc.hybridSignBytesV2(chainId, ...(() => { const t = qc.buildTx({ privateKey, pqc: null, messages, fee, sequence: 1n, accountNumber: 2n, chainId, memo }); return [t.bodyBytes, t.authInfoBytes]; })());
      return ip.hybridParts({ privateKey, messages, fee, sequence: 1n, accountNumber: 2n, chainId }).signBytes;
    };
  });

  const unfreezeCall = async (nonce = 5n) => {
    const dl = (await ethers.provider.getBlockNumber()) + 100;
    return S.accounts.interface.encodeFunctionData("unfreeze", [[nonce, dl, "0x"]]);
  };
  const req = (fields) => P.makeRequest({ chainId: 31337, account: u.address, ...fields });

  it("approver.rejects_wrong_origin (ADV)", async () => {
    const world = new FakeWorld();
    const app = world.window(APP);
    const evil = world.window("https://evil.example");
    const { core, screens } = approverFor(u, S.manifest);
    const rejected = [];
    const handled = [];
    let gate = null; // when set, the Approver waits on it before answering
    let approverWin = null;
    world.page(APP + "/approve.html", (w) => {
      approverWin = w;
      new P.ApproverEndpoint({ self: w, allowedOrigins: [APP], onRejected: (why, ev) => rejected.push([why, ev.origin]),
        handle: async (m) => { handled.push(m.id); if (gate) await gate; return core.handle(m); } });
    });
    const t = new P.SameOriginTransport({ self: app, timeoutMs: 2_000 });

    // the honest path works: the response is correlated by id and the signature is over the contract's text
    const data = await unfreezeCall();
    const [sig] = await t.request({ kind: "evm-call", chainId: 31337, account: u.address, app: S.A.accounts, calldata: data });
    const text = ethers.getBytes(await S.accounts.render(u.address, data));
    expect(keel.pqkey.verify(ethers.getBytes(sig), text, u.publicKey)).to.equal(true);
    expect(screens).to.have.length(1);

    // (1) a request from another origin is never handled and gets no answer
    const evilToApprover = evil.proxyTo(approverWin);
    evilToApprover.postMessage(req({ kind: "evm-call", app: S.A.accounts, calldata: data }), APP);
    evilToApprover.postMessage(req({ kind: "evm-call", app: S.A.accounts, calldata: data }), "*");
    await settle();
    expect(rejected.filter(([w]) => w === "origin")).to.have.length(2);
    expect(rejected.every(([, o]) => o === "https://evil.example")).to.equal(true);
    expect(handled).to.have.length(1);
    expect(screens).to.have.length(1);
    expect(evil.delivered).to.have.length(0);

    // (2) a forged response (right id, wrong origin; or right origin, wrong window) is ignored by the app transport
    let release; gate = new Promise((r) => { release = r; });
    const d6 = await unfreezeCall(6n);
    const pending = t.request({ kind: "evm-call", chainId: 31337, account: u.address, app: S.A.accounts, calldata: d6 });
    await settle();
    const id = handled[handled.length - 1];
    const forged = { protocol: P.PROTOCOL, type: "response", id, ok: true, sigs: ["0x" + "00".repeat(4627)] };
    evil.proxyTo(app).postMessage(forged, APP);
    const otherTab = world.window(APP); // same origin, but not the window the transport opened
    otherTab.proxyTo(app).postMessage(forged, APP);
    await settle();
    expect(t.rejected).to.be.at.least(2);
    release(); gate = null;
    const [sig2] = await pending;
    expect(sig2).to.not.equal(forged.sigs[0]);
    expect(keel.pqkey.verify(ethers.getBytes(sig2), ethers.getBytes(await S.accounts.render(u.address, d6)), u.publicKey)).to.equal(true);

    // (3) a replayed request id is refused by the Approver
    const replay = req({ kind: "evm-call", app: S.A.accounts, calldata: await unfreezeCall(7n) });
    const appToApprover = app.proxyTo(approverWin);
    appToApprover.postMessage(replay, APP);
    appToApprover.postMessage(replay, APP);
    // Wait for BOTH answers: the genuine one needs an ML-DSA signature, which can take seconds on a busy machine.
    const answersNow = () => app.delivered.filter((e) => e.data.id === replay.id).map((e) => e.data);
    for (let i = 0; i < 600 && answersNow().length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    await settle(40); // and give a (wrong) third answer the chance to show up
    const answers = answersNow();
    expect(answers.map((a) => a.ok).sort()).to.deep.equal([false, true]); // the refusal is immediate, so it may arrive first
    expect(answers.find((a) => !a.ok).error.code).to.equal("Replay");

    // (4) if the Approver window ends up on another origin, the pinned targetOrigin drops the request: nothing leaks
    approverWin.navigate("https://evil.example");
    const before = approverWin.delivered.length;
    let err;
    try { await t.request({ kind: "evm-call", chainId: 31337, account: u.address, app: S.A.accounts, calldata: await unfreezeCall(8n) }); } catch (e) { err = e; }
    expect(err?.code).to.equal("Timeout");
    expect(approverWin.delivered.length).to.equal(before);
    t.close();

    // (5) phase 2: CrossOriginTransport with both origins pinned works with the same messages and the same core
    const w2 = new FakeWorld();
    const app2 = w2.window(APP);
    w2.page("https://approve.keel.example/approve.html", (w) => new P.ApproverEndpoint({ self: w, allowedOrigins: [APP], handle: core.handle }));
    const t2 = new P.CrossOriginTransport({ self: app2, approverOrigin: "https://approve.keel.example", timeoutMs: 2_000 });
    const [sig3] = await t2.request({ kind: "evm-call", chainId: 31337, account: u.address, app: S.A.accounts, calldata: data.replace(/^0x/, "0x") });
    expect(sig3).to.equal(sig); // deterministic signing over the same rendered text
    t2.close();
    // a wrongly configured Approver (pinned to another app origin) ignores this app
    const w3 = new FakeWorld();
    const app3 = w3.window(APP);
    const rej3 = [];
    w3.page("https://approve.keel.example/approve.html", (w) => new P.ApproverEndpoint({ self: w, allowedOrigins: ["https://other.app"], handle: core.handle, onRejected: (why) => rej3.push(why) }));
    const t3 = new P.CrossOriginTransport({ self: app3, approverOrigin: "https://approve.keel.example", timeoutMs: 300, readyTimeoutMs: 300 });
    let err3;
    try { await t3.request({ kind: "evm-call", chainId: 31337, account: u.address, app: S.A.accounts, calldata: data }); } catch (e) { err3 = e; }
    expect(err3?.code).to.equal("Timeout"); // its "ready" went to the pinned origin only, so the app never saw it
    t3.close();

    // (6) configuration guards
    expect(() => new P.CrossOriginTransport({ self: app, approverOrigin: APP })).to.throw(/different, pinned/);
    expect(() => new P.CrossOriginTransport({ self: app, approverOrigin: "http://approve.keel.example" })).to.throw(/https/);
    expect(() => new P.PostMessageTransport({ self: app, peerOrigin: "https://keel.app/path", approverUrl: "/a" })).to.throw(/no path/);
    expect(() => new P.ApproverEndpoint({ self: app, allowedOrigins: [], handle: core.handle })).to.throw(/allowedOrigins/);
    expect(() => new P.RelayTransport()).to.throw(/NotImplemented/);
  });

  it("approver.rejects_app_not_in_manifest (ADV)", async () => {
    const { core, screens } = approverFor(u, S.manifest);
    const dl = (await ethers.provider.getBlockNumber()) + 100;
    const sendArgs = [ethers.getAddress("0x" + "77".repeat(20)), 0, 10_000_000n, 1, ethers.ZeroHash, [1n, dl, "0x"]];
    // MiniAccountsHarness renders a perfectly valid SEND text for itself, but it is not in this Approver's manifest
    const miniCall = S.mini.interface.encodeFunctionData("send", sendArgs);
    expect(ethers.toUtf8String(await S.mini.render(u.address, miniCall))).to.match(/^KEEL v1 SEND/);
    for (const app of [S.A.mini, S.A.render, S.A.reg, ethers.getAddress("0x" + "12".repeat(20))]) {
      const r = await core.handle(req({ kind: "evm-call", app, calldata: miniCall }));
      expect(r.ok, app).to.equal(false);
      expect(r.error.code).to.equal("AppNotInManifest");
    }
    // the same inside a bundle: the whole bundle is refused, nothing is signed
    const b = await core.handle(req({ kind: "bundle", items: [{ kind: "evm-call", app: S.A.accounts, calldata: await unfreezeCall() }, { kind: "evm-call", app: S.A.mini, calldata: miniCall }] }));
    expect(b.ok).to.equal(false);
    expect(b.error.code).to.equal("AppNotInManifest");
    // wrong chain, another account, malformed or extra fields
    expect((await core.handle(P.makeRequest({ kind: "evm-call", chainId: 9800, account: u.address, app: S.A.accounts, calldata: miniCall }))).error.code).to.equal("WrongChain");
    expect((await core.handle(P.makeRequest({ kind: "evm-call", chainId: 31337, account: S.A.mini, app: S.A.accounts, calldata: miniCall }))).error.code).to.equal("WrongAccount");
    expect((await core.handle({ ...req({ kind: "evm-call", app: S.A.accounts, calldata: miniCall }), text: "KEEL v1 SEND\n..." })).error.code).to.equal("BadRequest");
    expect(screens).to.have.length(0); // nothing reached the approval screen

    // a page-supplied hint is never shown as what is signed: the screen carries the CONTRACT's text only
    const accCall = S.accounts.interface.encodeFunctionData("send", sendArgs);
    const ok = await core.handle(req({ kind: "evm-call", app: S.A.accounts, calldata: accCall, hint: "Send 0.01 fUSD to Mum" }));
    expect(ok.ok).to.equal(true);
    expect(screens).to.have.length(1);
    const contractText = ethers.toUtf8String(await S.accounts.render(u.address, accCall));
    expect(screens[0].items[0].text).to.equal(contractText);
    expect(JSON.stringify(screens[0])).to.not.include("Mum");
    expect(contractText).to.include("Amount 10.00 fUSD");
  });

  it("approver.render_mismatch_nothing_signed (ADV)", async () => {
    const data = S.accounts.interface.encodeFunctionData("send", [ethers.getAddress("0x" + "77".repeat(20)), 0, 10_000_000n, 1, ethers.ZeroHash, [2n, (await ethers.provider.getBlockNumber()) + 100, "0x"]]);
    const lying = { call: async (tx) => { const raw = await ethers.provider.call(tx); return raw.replace(Buffer.from("10.00 fUSD").toString("hex"), Buffer.from("01.00 fUSD").toString("hex")); } };
    for (const rpcs of [[lying], [ethers.provider, lying], [lying, ethers.provider]]) {
      let confirmed = 0;
      const seeds = new SeedHolder(); seeds.set(u.seed.slice());
      const core = createApprover({ manifest: S.manifest, account: u.address, publicKey: u.publicKey, rpcs, seeds, confirm: async () => { confirmed++; return true; } });
      const r = await core.handle(req({ kind: "evm-call", app: S.A.accounts, calldata: data }));
      expect(r.ok).to.equal(false);
      expect(r.error.code).to.equal("RenderMismatch");
      expect(r.error.message).to.include(MISMATCH);
      expect(confirmed).to.equal(0);
    }
    // a manifest whose asset registry differs from the chain's (wrong decimals) also disagrees: refused
    const m2 = keel.deployments.parseManifest({ ...S.manifestJson, tokens: { fUSD: { ...S.manifestJson.tokens.fUSD, decimals: 4 } } });
    const { core } = approverFor(u, m2);
    expect((await core.handle(req({ kind: "evm-call", app: S.A.accounts, calldata: data }))).error.code).to.equal("RenderMismatch");
    // declining signs nothing; a locked Approver without an unlock path refuses
    const declined = approverFor(u, S.manifest, { confirm: async () => false });
    expect((await declined.core.handle(req({ kind: "evm-call", app: S.A.accounts, calldata: data }))).error.code).to.equal("Declined");
    const locked = approverFor(u, S.manifest);
    locked.seeds.lock();
    expect((await locked.core.handle(req({ kind: "evm-call", app: S.A.accounts, calldata: data }))).error.code).to.equal("Locked");
  });

  it("approver.window_targets_must_equal_manifest (ADV)", async () => {
    const { core, screens } = approverFor(u, S.manifest);
    const sender = keel.session.cosmos.qorOf(u.address);
    const want = [...S.manifest.windowTargets];
    const open = (targets) => signBytesFor({ messages: [qc.msgOpenEVMWindow({ sender, blocks: 15000, maxTxs: 120, maxValue: 12_000_000n, allowedTargets: targets })] });
    const ask = async (sb) => core.handle(req({ kind: "window-open", calldata: ethers.hexlify(sb) }));
    // exact: accepted, and the signature is over exactly the sign bytes
    const sb = open(want);
    const ok = await ask(sb);
    expect(ok.ok, JSON.stringify(ok.error)).to.equal(true);
    expect(keel.pqkey.verify(ethers.getBytes(ok.sigs[0]), sb, u.publicKey)).to.equal(true);
    expect(screens[0].items[0].text).to.include("send up to 120 transactions, only to Keel.");
    const evilTarget = "0x" + "e1".repeat(20);
    for (const [label, targets] of [
      ["unscoped (no targets)", []], ["subset", want.slice(0, 4)], ["superset", [...want, evilTarget]], ["one replaced", [...want.slice(0, 4), evilTarget]],
      ["reordered", [want[1], want[0], ...want.slice(2)]], ["duplicate", [...want.slice(0, 4), want[0]]],
    ]) {
      const r = await ask(open(targets));
      expect(r.ok, label).to.equal(false);
      expect(r.error.code, label).to.equal("TargetsNotManifest");
    }
    // a hand-made message with the right targets in upper case (the real encoder lowercases) is refused too
    const upper = { typeUrl: qc.TYPE.openWindow, value: openMsgBytes({ sender, targets: want.map((t) => "0x" + t.slice(2).toUpperCase()) }) };
    expect((await ask(signBytesFor({ messages: [upper] }))).error.code).to.equal("TargetsNotManifest");
    expect(screens).to.have.length(1);
  });

  it("approver.window_bounds_and_sign_bytes_checked (ADV)", async () => {
    const { core, screens } = approverFor(u, S.manifest);
    const sender = keel.session.cosmos.qorOf(u.address);
    const targets = [...S.manifest.windowTargets];
    const hand = (o) => ({ typeUrl: qc.TYPE.openWindow, value: openMsgBytes({ sender, targets, ...o }) });
    const ask = async (sb, kind = "window-open") => core.handle(req({ kind, calldata: ethers.hexlify(sb) }));
    const other = await user("approver/other");
    const cases = [
      ["blocks > 17,280", signBytesFor({ messages: [hand({ blocks: 17281 })] }), "WindowOverBounds"],
      ["max_txs > 200", signBytesFor({ messages: [hand({ maxTxs: 201 })] }), "WindowOverBounds"],
      ["max_value > 20 QOR", signBytesFor({ messages: [hand({ maxValue: "20000001" })] }), "WindowOverBounds"],
      ["native_only", signBytesFor({ messages: [hand({ nativeOnly: true })] }), "WindowOverBounds"],
      ["validator list", signBytesFor({ messages: [hand({ validators: ["qorvaloper1xyz"] })] }), "WindowOverBounds"],
      ["other sender", signBytesFor({ messages: [hand({ sender: keel.session.cosmos.qorOf(other.address) })] }), "WrongAccount"],
      ["other signer", signBytesFor({ messages: [hand({})], privateKey: other.wallet.privateKey }), "WrongAccount"],
      ["other chain", signBytesFor({ messages: [hand({})], chainId: "qorechain-diana" }), "WrongChain"],
      ["fee > 1 QOR", signBytesFor({ messages: [hand({})], fee: qc.feeFor(10_000_000) }), "BadFee"],
      ["memo", signBytesFor({ messages: [hand({})], memo: "hi" }), "BadSignBytes"],
      ["two messages", signBytesFor({ messages: [hand({}), hand({})] }), "BadSignBytes"],
      ["other message type", signBytesFor({ messages: [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: Uint8Array.from(pb.str(1, sender)) }] }), "BadSignBytes"],
      ["unknown field", signBytesFor({ messages: [{ typeUrl: qc.TYPE.openWindow, value: Uint8Array.from([...openMsgBytes({ sender, targets }), ...pb.uint(15, 1)]) }] }), "BadSignBytes"],
      ["close as open", signBytesFor({ messages: [qc.msgCloseEVMWindow({ sender })] }), "WrongMessage"],
      ["random bytes", ethers.randomBytes(300), "BadSignBytes"],
    ];
    for (const [label, sb, code] of cases) {
      const r = await ask(sb);
      expect(r.ok, label).to.equal(false);
      expect(r.error.code, `${label}: ${r.error.message}`).to.equal(code);
    }
    // trailing byte after a valid framing
    const good = signBytesFor({ messages: [hand({})] });
    expect((await ask(Uint8Array.from([...good, 0]))).error.code).to.equal("BadSignBytes");
    expect((await ask(good)).ok).to.equal(true);
    // window-close: only a MsgCloseEVMWindow of the own account
    expect((await ask(signBytesFor({ messages: [qc.msgCloseEVMWindow({ sender })] }), "window-close")).ok).to.equal(true);
    expect((await ask(good, "window-close")).error.code).to.equal("WrongMessage");
    // register-key: the chain's possession text, own account, own key only
    const pop = (o = {}) => qc.popSignBytes({ chainId: "keel-local-model", account: sender, publicKey: u.publicKey, ...o });
    expect((await ask(pop(), "register-key")).ok).to.equal(true);
    expect((await ask(pop({ publicKey: other.publicKey }), "register-key")).error.code).to.equal("NotOwnKey");
    expect((await ask(pop({ account: keel.session.cosmos.qorOf(other.address) }), "register-key")).error.code).to.equal("WrongAccount");
    expect((await ask(pop({ chainId: "qorechain-diana" }), "register-key")).error.code).to.equal("WrongChain");
    expect((await ask(ethers.toUtf8Bytes("please sign"), "register-key")).error.code).to.equal("BadSignBytes");
    expect(screens).to.have.length(3);
  });
});
