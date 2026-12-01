"use strict";
// P15 S1/S1b: session providers (A3.4): the model, the in-page provider and its byte parity with @qorechain/sdk 0.14.0
// (D73), and the nonce trap (DEPLOY_RUNBOOK 2.4).
const { expect } = require("chai");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { ethers, withMocks } = require("../../helpers");
const official = require("@qorechain/sdk");
const keel = require("../../../sdk/keel");
const { ModelSessionProvider, LABEL } = require("../../../sdk/keel/session/model");
const { assertSessionProvider } = require("../../../sdk/keel/session/provider");
const { WalletKey, memoryStore } = require("../../../sdk/keel/walletkey");
const { KeelClient } = require("../../../sdk/keel/client");
const { deployClientSystem, user, approverFor, registeringTransport, det } = require("./fixture");
const { stubLcd } = require("./mocks/stubs");

const INPAGE = pathToFileURL(path.join(__dirname, "../../../sdk/keel/session/inpage.mjs")).href;
const rejects = async (p, re) => { try { await p; } catch (e) { expect(e.message).to.match(re); return e; } throw new Error("expected a rejection " + re); };

describe("P15 session providers", function () {
  const mocks = withMocks();
  let S, ip, qc;
  before(async () => { S = await deployClientSystem(); ip = await import(INPAGE); qc = ip.qoreCosmos; });

  const modelFor = (u, extra = {}) => new ModelSessionProvider({ getBlockNumber: () => ethers.provider.getBlockNumber(), withPrivateKey: (a, fn) => fn(u.wallet.privateKey), ...extra });
  const coSignVia = (t, u, kind) => async (bytes) => ethers.getBytes((await t.request({ kind, chainId: 31337, account: u.address, calldata: ethers.hexlify(bytes) }))[0]);

  it("session.providers_implement_interface", async () => {
    const u = await user("session/iface", mocks);
    const model = modelFor(u);
    const inpage = ip.createInpageProvider({ withPrivateKey: (a, fn) => fn(u.wallet.privateKey), fetch: stubLcd().fetch });
    for (const p of [model, inpage]) {
      expect(assertSessionProvider(p)).to.equal(p);
      expect(p.capabilities()).to.deep.equal({ registerKey: true, openWindow: true, closeWindow: true, queryWindow: true });
    }
    expect(model.id).to.equal("model");
    expect(model.isModel).to.equal(true);
    expect(model.label).to.equal(LABEL).and.match(/^MODEL .*not the chain/);
    expect(inpage.id).to.equal("inpage");
    expect(inpage.advancesEvmNonce).to.equal(true);
    for (const bad of [{}, { ...model, id: "other", capabilities: model.capabilities }, { id: "inpage", capabilities: () => ({}), registerKey() {}, openWindow() {}, closeWindow() {}, queryWindow() {} },
      { id: "model", capabilities: () => ({ registerKey: true, openWindow: true, closeWindow: true, queryWindow: true }), registerKey() {}, openWindow() {}, closeWindow() {} }]) {
      expect(() => assertSessionProvider(bad)).to.throw(/NotAProvider/);
    }
    expect(() => new KeelClient({ manifest: S.manifest, provider: ethers.provider, wallet: u.wallet, session: {} })).to.throw(/NotAProvider/);
    // the device-bound wallet key feeds a provider the same way (the key is unwrapped only per signature)
    const store = memoryStore();
    const wk = await WalletKey.create({ store });
    const again = await WalletKey.load({ store });
    expect(again.address).to.equal(wk.address);
    expect(await again.withPrivateKey(async (h) => new ethers.Wallet(h).address)).to.equal(wk.address);
    await rejects(WalletKey.create({ store }), /already exists/);
    const rec = await store.get("walletkey");
    expect(rec.wrapKey.extractable).to.equal(false); // the wrapping key's bytes can never be read by script
    await rejects(globalThis.crypto.subtle.exportKey("raw", rec.wrapKey), /not extractable|extractable/i);
  });

  it("session.model_refuses_outside_window", async () => {
    const u = await user("session/model", mocks);
    const { core } = approverFor(u, S.manifest);
    const t = new keel.protocol.DirectTransport(core);
    const model = modelFor(u);
    // no key, no window
    await rejects(model.openWindow({ address: u.address, blocks: 50, maxTxs: 2, maxValueUqor: 1000n, allowedTargets: [...S.manifest.windowTargets], coSign: coSignVia(t, u, "window-open") }), /NoPqKey/);
    await rejects(model.admit({ from: u.address, to: S.A.accounts }), /no window/);
    // possession proof checked by the Approver (own key, own account) and by the model
    await rejects(model.registerKey({ address: u.address, pqPublicKey: u.publicKey, proveOwnership: async () => new Uint8Array(4627) }), /BadPossession/);
    expect((await model.registerKey({ address: u.address, pqPublicKey: u.publicKey, proveOwnership: coSignVia(t, u, "register-key") })).txHash).to.match(/^0x/);
    // a co-signature that is not by the registered key is refused (W2 as modelled)
    const other = await user("session/model/other");
    await rejects(model.openWindow({ address: u.address, blocks: 50, maxTxs: 2, maxValueUqor: 1000n, allowedTargets: [...S.manifest.windowTargets], coSign: async (b) => keel.pqkey.signWithSeed(other.seed, b).sig }), /BadHybridSignature/);
    // bounds are refused before anything is signed
    await rejects(model.openWindow({ address: u.address, blocks: 17281, maxTxs: 2, maxValueUqor: 1000n, allowedTargets: [...S.manifest.windowTargets], coSign: coSignVia(t, u, "window-open") }), /BadWindow/);
    await rejects(model.openWindow({ address: u.address, blocks: 50, maxTxs: 201, maxValueUqor: 1000n, allowedTargets: [...S.manifest.windowTargets], coSign: coSignVia(t, u, "window-open") }), /BadWindow/);
    await rejects(model.openWindow({ address: u.address, blocks: 50, maxTxs: 2, maxValueUqor: 20_000_001n, allowedTargets: [...S.manifest.windowTargets], coSign: coSignVia(t, u, "window-open") }), /BadWindow/);

    const w = await model.openWindow({ address: u.address, blocks: 50, maxTxs: 3, maxValueUqor: 1000n, allowedTargets: [...S.manifest.windowTargets], coSign: coSignVia(t, u, "window-open") });
    expect(w.untilBlock - w.openedAtBlock).to.equal(50n);
    const q = await model.queryWindow({ address: u.address });
    expect(q).to.deep.include({ txsLeft: 3, valueLeftUqor: 1000n });
    expect(q.targets).to.deep.equal([...S.manifest.windowTargets]);
    // inside: admitted; recipient outside the targets: refused; value over the remaining cap (1 uqor = 1e12 wei): refused
    expect(await model.admit({ from: u.address, to: S.A.accounts })).to.equal(true);
    await rejects(model.admit({ from: u.address, to: S.A.mini }), /not an allowed target/);
    await rejects(model.admit({ from: u.address, to: S.A.accounts, gasLimit: 1_000_000n, maxFeePerGas: 1_000_000_000_000n }), /value exhausted/);
    expect(await model.admit({ from: u.address, to: S.A.accounts, value: 999n * 10n ** 12n })).to.equal(true);
    await rejects(model.admit({ from: u.address, to: S.A.accounts, value: 2n * 10n ** 12n }), /value exhausted/);
    // a real Hardhat tx through the wrapped signer: refused before it is sent when outside
    const signer = model.wrapSigner(u.wallet);
    const n0 = await ethers.provider.getTransactionCount(u.address);
    await rejects(signer.sendTransaction({ to: S.A.mini, data: "0x" }), /OutsideWindow/);
    expect(await ethers.provider.getTransactionCount(u.address)).to.equal(n0);
    await (await signer.sendTransaction({ to: S.A.accounts, data: S.accounts.interface.encodeFunctionData("endSession") })).wait();
    // transactions exhausted
    await rejects(model.admit({ from: u.address, to: S.A.accounts }), /no transactions left/);
    expect(await model.queryWindow({ address: u.address })).to.equal(null);
    // expiry: a fresh window, then past its end block
    const w2 = await model.openWindow({ address: u.address, blocks: 5, maxTxs: 10, maxValueUqor: 1000n, allowedTargets: [...S.manifest.windowTargets], coSign: coSignVia(t, u, "window-open") });
    expect(await model.admit({ from: u.address, to: S.A.accounts, blockNumber: w2.untilBlock })).to.equal(true);
    await rejects(model.admit({ from: u.address, to: S.A.accounts, blockNumber: w2.untilBlock + 1n }), /window ended/);
    await ethers.provider.send("hardhat_mine", ["0x6"]);
    await rejects(model.admit({ from: u.address, to: S.A.accounts }), /window ended/);
    expect(await model.queryWindow({ address: u.address })).to.equal(null);
    // closed: refused
    await model.openWindow({ address: u.address, blocks: 50, maxTxs: 10, maxValueUqor: 1000n, allowedTargets: [...S.manifest.windowTargets], coSign: coSignVia(t, u, "window-open") });
    await model.closeWindow({ address: u.address, coSign: coSignVia(t, u, "window-close") });
    await rejects(model.admit({ from: u.address, to: S.A.accounts }), /no window/);
    expect(model.log.map((l) => l.kind)).to.deep.equal(["register", "open", "open", "open", "close"]);
  });

  it("session.inpage_encoder_equals_official_sdk (D73)", async () => {
    // a throwaway key pair (public test labels; never funded, nothing is broadcast)
    const privateKey = ethers.hexlify(det("parity/secp"));
    const kp = keel.pqkey.keygen(det("parity/mldsa"));
    const wallet = new ethers.Wallet(privateKey);
    const sender = qc.evmToQor(wallet.address);
    const compressedHex = new ethers.SigningKey(privateKey).compressedPublicKey;
    const ecdsaPubkey = ethers.getBytes(compressedHex);
    const T = official.qorechainTypes.pqc;
    const eq = (a, b, what) => expect(ethers.hexlify(a), what).to.equal(ethers.hexlify(b));
    const targets = ["0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", "0xfb6916095ca1df60bb79ce92ce3ea74c37c5d359"];
    expect(official.VERSION ?? "0.14.0").to.equal("0.14.0");

    // addresses (three implementations: qore-cosmos, the Approver's decoder, the official SDK)
    expect(sender).to.equal(official.evmToQor(wallet.address)).and.equal(keel.session.cosmos.qorOf(wallet.address));
    expect(qc.qorToEvm(sender)).to.equal(wallet.address.toLowerCase());
    // proof-of-possession text
    eq(qc.popSignBytes({ chainId: "qorechain-diana", account: sender, publicKey: kp.publicKey }), official.proofOfPossessionSignBytes({ chainId: "qorechain-diana", account: sender, publicKey: kp.publicKey }), "pop");
    // messages
    for (const tg of [targets, []]) {
      const mine = qc.msgOpenEVMWindow({ sender, blocks: 15000, maxTxs: 120, maxValue: 12_000_000n, allowedTargets: tg });
      const theirs = official.openEvmWindowMsg({ sender, blocks: 15000, maxTxs: 120, maxValue: "12000000", allowedTargets: tg });
      expect(mine.typeUrl).to.equal(theirs.typeUrl);
      eq(mine.value, T.MsgOpenEVMWindow.encode(theirs.value).finish(), `MsgOpenEVMWindow targets=${tg.length}`);
    }
    const close = qc.msgCloseEVMWindow({ sender });
    eq(close.value, T.MsgCloseEVMWindow.encode(official.closeEvmWindowMsg(sender).value).finish(), "MsgCloseEVMWindow");
    const pop = qc.popSignBytes({ chainId: "qorechain-diana", account: sender, publicKey: kp.publicKey });
    const proof = keel.pqkey.signWithSecret(pop, kp.secretKey);
    expect(official.verifyProofOfPossession({ chainId: "qorechain-diana", account: sender, publicKey: kp.publicKey, proof })).to.equal(true); // the official verifier accepts the SDK's proof
    eq(proof, official.signProofOfPossession({ chainId: "qorechain-diana", account: sender, keypair: kp }), "deterministic possession proof");
    const reg = qc.msgRegisterPQCKeyV2({ sender, publicKey: kp.publicKey, ecdsaPubkey, keyType: "hybrid", proofOfPossession: proof });
    const regOfficial = official.buildRegisterPqcKeyMsg(sender, { pqcKeypair: kp, ecdsaPubkey, keyType: "hybrid", proofOfPossession: proof });
    expect(reg.typeUrl).to.equal(regOfficial.typeUrl);
    eq(reg.value, T.MsgRegisterPQCKeyV2.encode(regOfficial.value).finish(), "MsgRegisterPQCKeyV2");

    // full transactions, built by the in-page PROVIDER itself against a stub LCD (the bytes it would broadcast)
    const lcd = stubLcd({ accountNumber: 7n, sequence: 3n });
    const provider = ip.createInpageProvider({ withPrivateKey: (a, fn) => fn(privateKey), fetch: lcd.fetch, poll: { pollMs: 1, tries: 3 } });
    const fee = (gas) => ({ amount: [{ denom: "uqor", amount: String(Math.ceil(gas * 0.15)) }], gas: String(gas) });
    const account = { privateKey, publicKey: compressedHex, pqc: kp };
    const pre = (m) => ({ typeUrl: m.typeUrl, value: m.value });

    // classical registration (bootstrap-exempt first tx)
    const r1 = await provider.registerKey({ address: wallet.address, pqPublicKey: kp.publicKey, proveOwnership: async (b) => keel.pqkey.signWithSecret(b, kp.secretKey) });
    expect(r1.txHash).to.be.a("string");
    const regTx = official.signClassicalEth({ account, chainId: "qorechain-diana", accountNumber: 7n, sequence: 3n, messages: [pre(reg)], fee: fee(600_000) });
    eq(lcd.broadcasts[0], regTx.txRawBytes, "registration TxRaw");
    lcd.register(kp.publicKey);

    // hybrid window: the ML-DSA half comes from a real Approver core with a Diana manifest
    const dianaManifest = keel.deployments.parseManifest({ ...S.manifestJson, chainId: 9800, network: "diana", windowTargets: targets, contracts: { ...S.manifestJson.contracts, KeelAccounts: ethers.getAddress(targets[0]) } });
    const appr = approverFor({ address: wallet.address, seed: det("parity/mldsa"), publicKey: kp.publicKey }, dianaManifest);
    const t = new keel.protocol.DirectTransport(appr.core);
    const coSign = async (b) => ethers.getBytes((await t.request({ kind: "window-open", chainId: 9800, account: wallet.address, calldata: ethers.hexlify(b) }))[0]);
    const w = await provider.openWindow({ address: wallet.address, blocks: 15000, maxTxs: 120, maxValueUqor: 12_000_000n, allowedTargets: targets, coSign });
    expect(w.untilBlock).to.equal(1000n + 15000n);
    const winOfficial = official.signHybridEth({ account, chainId: "qorechain-diana", accountNumber: 7n, sequence: 3n, messages: [pre(qc.msgOpenEVMWindow({ sender, blocks: 15000, maxTxs: 120, maxValue: 12_000_000n, allowedTargets: targets }))], fee: fee(400_000), signBytesVersion: "v2" });
    eq(lcd.broadcasts[1], winOfficial.txRawBytes, "hybrid window TxRaw");
    expect(appr.screens[0].items[0].text).to.match(/^Log in from this browser for about 6 hours; this browser may then spend up to 12 QOR on fees and send up to 120 transactions, only to Keel\.\n/);
    // the v2 sign bytes and framing are the official ones, and the Approver's decoder reads them back
    const parts = ip.hybridParts({ privateKey, messages: [qc.msgOpenEVMWindow({ sender, blocks: 15000, maxTxs: 120, maxValue: 12_000_000n, allowedTargets: targets })], fee: qc.feeFor(400_000), sequence: 3n, accountNumber: 7n });
    eq(parts.signBytes, official.hybridSignBytesV2("qorechain-diana", parts.bodyBytes, parts.authInfoBytes), "hybrid v2 sign bytes");
    const dec = keel.session.cosmos.decodeHybridSignBytes(parts.signBytes);
    expect(dec).to.deep.include({ chainId: "qorechain-diana", signer: wallet.address, sequence: 3n });
    expect(dec.message).to.deep.include({ type: "open-window", sender, blocks: 15000n, maxTxs: 120n, maxValueUqor: 12_000_000n, nativeOnly: false });
    // and the provider's composition equals qore-cosmos's own buildTx with the secret key (wrap, not fork)
    eq(lcd.broadcasts[1], qc.buildTx({ privateKey, pqc: kp, messages: [qc.msgOpenEVMWindow({ sender, blocks: 15000, maxTxs: 120, maxValue: 12_000_000n, allowedTargets: targets })], fee: qc.feeFor(400_000), sequence: 3n, accountNumber: 7n }).txBytes, "qore-cosmos buildTx");

    // close window
    const coSignClose = async (b) => ethers.getBytes((await t.request({ kind: "window-close", chainId: 9800, account: wallet.address, calldata: ethers.hexlify(b) }))[0]);
    await provider.closeWindow({ address: wallet.address, coSign: coSignClose });
    const closeOfficial = official.signHybridEth({ account, chainId: "qorechain-diana", accountNumber: 7n, sequence: 3n, messages: [pre(close)], fee: fee(300_000), signBytesVersion: "v2" });
    eq(lcd.broadcasts[2], closeOfficial.txRawBytes, "close window TxRaw");
    // every broadcast went to the same-origin /lcd rewrite by default (D72)
    expect(lcd.urls.every((x) => x.startsWith("/lcd/"))).to.equal(true);
    // a signature by another key is refused by the provider before broadcast
    await rejects(provider.openWindow({ address: wallet.address, blocks: 10, maxTxs: 1, maxValueUqor: 1000n, allowedTargets: targets, coSign: async (b) => keel.pqkey.signWithSeed(det("x"), b).sig }), /BadHybridSignature/);
    expect(lcd.broadcasts).to.have.length(3);
  });

  it("session.nonce_reread_after_window_tx (ADV: the nonce trap)", async () => {
    const u = await user("session/nonce", mocks);
    const { core } = approverFor(u, S.manifest);
    const transport = registeringTransport(core, mocks, u);
    // the chain consumes the account sequence (= EVM nonce) with each Cosmos window tx: reproduce it with a real tx,
    // and make the EVM RPC lag behind it for a few reads, as a node that has not yet seen the Cosmos tx would
    const lag = { left: 0, stale: null, reads: 0 };
    const lagging = {
      call: (tx) => ethers.provider.call(tx), estimateGas: (tx) => ethers.provider.estimateGas(tx), getBlockNumber: () => ethers.provider.getBlockNumber(),
      getTransactionCount: async (a, b) => { lag.reads++; if (lag.left > 0) { lag.left--; return lag.stale; } return ethers.provider.getTransactionCount(a, b); },
    };
    const onWindowTx = async () => {
      lag.stale = await ethers.provider.getTransactionCount(u.address, "pending");
      await (await u.wallet.sendTransaction({ to: u.address, value: 0n, nonce: lag.stale })).wait(); // the Cosmos tx took this nonce
      lag.left = 3;
    };
    const model = modelFor(u, { onWindowTx });
    const sent = [];
    const wallet = { address: u.address, sendTransaction: async (tx) => { sent.push(tx); return u.wallet.sendTransaction(tx); } };
    const client = new KeelClient({ manifest: S.manifest, provider: lagging, wallet, approver: transport, session: model, noncePoll: { pollMs: 5, tries: 20 } });
    await client.registerKey({ pqPublicKey: u.publicKey });
    await client.open();
    const res = await client.login({ blocks: 2000, maxTxs: 50, maxValueUqor: 10_000_000n, minSessionBlocks: 10 });
    // the session tx used the nonce AFTER the one the window consumed, although the RPC answered stale 3 times
    const startTx = sent[sent.length - 1];
    expect(startTx.nonce).to.equal(lag.stale + 1);
    expect(res.startSession.receipt.status).to.equal(1);
    expect(await S.accounts.sessionUntil(u.address)).to.equal(res.untilBlock);
    // the hazard is real: a tx with the stale nonce is refused by the node
    await rejects(u.wallet.sendTransaction({ to: u.address, value: 0n, gasLimit: 21000n, nonce: lag.stale }), /nonce/i);
    // logout closes the window (another sequence) and the client waits again
    await client.logout();
    expect(sent[sent.length - 1].data).to.equal(S.accounts.interface.encodeFunctionData("endSession"));
    // a nonce that never moves: the client refuses to send rather than send with a stale nonce
    const stuck = { ...lagging, getTransactionCount: async () => 5 };
    const c2 = new KeelClient({ manifest: S.manifest, provider: stuck, wallet, approver: transport, session: modelFor(u, { onWindowTx: async () => {} }), noncePoll: { pollMs: 1, tries: 3 } });
    c2.session.keys.set(u.address.toLowerCase(), u.publicKey);
    const before = sent.length;
    await rejects(c2.login({ blocks: 2000, maxTxs: 50, maxValueUqor: 10_000_000n, minSessionBlocks: 10 }), /NonceStuck/);
    expect(sent.length).to.equal(before);
  });
});
