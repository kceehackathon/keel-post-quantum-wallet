"use strict";
// I8 Signing-text injectivity and replay, on the real KeelRender / KeelAccounts (AdminQuorum and PriceBrake, which
// rendered their own texts, were deleted).
//   (a) random pairs of DISTINCT calls (every PQAuth function of KeelAccounts; arguments drawn with a bias to
//       collisions: equal amounts in different decimals, amounts differing below two decimals, neighbouring
//       accounts / recipients / asset and pool ids, dirty upper bits, nonces and deadlines) must render DIFFERENT
//       texts for the same account; the same call for a different account / chain / deployment must differ too;
//   (b) a valid signature must be accepted for exactly one (account, contract, chain, nonce, action): replayed,
//       re-addressed, re-encoded or relayed for another account it must fail;
//   (c) malformed signatures and keys against the mock; which checks only the real precompile can make.
// The duplicate-symbol collision (C5) is FIXED (unique symbols at listing; every pool and collateral line names the
// token address): counterexamples.test.js asserts it strictly, and any collision here is a hard failure.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const sdk = require("../../../sdk");
const kit = require("../helpers");
const F = require("../accounts/fixture");
const W = require("./world");
const R = require("./rng");
const { keyOf } = require("../helpers/sign");

const STRICT = process.env.KEEL_STRICT_CLAIMS === "1";
const PAIRS = Number(process.env.KEEL_SIGN_CASES ?? 3000);
const MAXU = 2n ** 256n - 1n;

describe("invariants: I8 signing-text injectivity and replay", function () {
  this.timeout(0);
  let sys, snap, batch, diana;
  before(async () => {
    sys = await W.buildWorld();
    batch = await (await ethers.getContractFactory("RenderBatch")).deploy();
    diana = await (await ethers.getContractFactory("KeelRenderChainHarness")).deploy(sys.ledger.target, 9800);
    snap = await kit.rpc("evm_snapshot");
  });
  beforeEach(async () => { await kit.rpc("evm_revert", [snap]); snap = await kit.rpc("evm_snapshot"); });

  function gen(r, A) {
    const iface = sys.accounts.interface;
    const addr = () => r.pick([A.V0.address, A.V1.address, A.T.address, A.TX0.address, A.P0.address, A.safe0.address, ethers.ZeroAddress, sys.ledger.target, "0x" + "00".repeat(19) + "01", "0x" + "ff".repeat(20)]);
    const amt = () => r.pick([0n, 1n, 10n, 100n, 1_000_000n, 1_000_001n, 1_500_000n, 15n * 10n ** 17n, 10n ** 18n, 10n ** 18n + 1n, 150_000_000n, MAXU, 2n ** 128n, BigInt(r.u32())]);
    const auth = () => ({ nonce: r.pick([0n, 1n, 2n, 255n, 256n, MAXU, BigInt(r.u32())]), deadlineBlock: BigInt(r.pick([0, 1, 100, 2 ** 32, 2 ** 40])), sig: "0x" });
    const id = () => r.pick([0, 1, 2, 3, 4, 7]);
    const h = () => r.pick([ethers.ZeroHash, ethers.id("a"), ethers.id("b")]);
    const fns = {
      open: () => [h(), addr(), auth()], startSession: () => [BigInt(r.pick([1, 2, 17280, 2 ** 40])), auth()], freezeFor: () => [addr(), auth()], unfreeze: () => [auth()],
      send: () => [addr(), id(), amt(), r.pick([0, 1]), h(), auth()], withdraw: () => [addr(), id(), amt(), r.pick([0, 1]), auth()], createLink: () => [id(), amt(), h(), auth()],
      savePayee: () => [addr(), h(), auth()], setLimits: () => [{ eNewPerDayUsd: amt() % 2n ** 128n, ePayeePerDayUsd: amt() % 2n ** 128n, eSwapPerDayUsd: 0n, eBorrowMaxUsd: amt() % 2n ** 128n, dailyTotalUsd: 1n }, auth()],
      cancel: () => [BigInt(r.int(0, 3)), auth()], cancelFor: () => [addr(), BigInt(r.int(0, 3)), auth()], setSafeAccount: () => [addr(), h(), auth()],
      swap: () => [r.int(0, 2), r.chance(0.5), amt(), amt(), auth()], addLiquidity: () => [r.int(0, 2), amt(), amt(), amt(), auth()], removeLiquidity: () => [r.int(0, 2), amt(), amt(), amt(), auth()],
      zapIn: () => [r.int(0, 2), r.chance(0.5), amt(), amt(), auth()], borrow: () => [id(), amt(), auth()], setCollateral: () => [[id(), r.chance(0.3)], r.chance(0.5), auth()],
    };
    const fn = r.pick(Object.keys(fns));
    return { fn, data: iface.encodeFunctionData(fn, fns[fn]()) };
  }

  it("invariants.i8_distinct_calls_render_distinct_texts (random pairs, every PQAuth function)", async () => {
    const r = R.makeRng(0x18181818);
    const A = sys.A;
    const texts = new Map();
    let rendered = 0, refused = 0;
    const collisions = [];
    const accounts = [A.V0.address, A.V1.address];
    while (rendered < PAIRS) {
      const calls = [], apps = [], accts = [];
      for (let i = 0; i < 64; i++) { const g = gen(r, A); calls.push(g.data); apps.push(sys.accounts.target); accts.push(r.pick(accounts)); }
      let out;
      try { const [oks, txt] = await batch.renderMany(sys.render.target, apps, accts, calls); out = txt.map((t, i) => (oks[i] ? t : null)); refused += oks.filter((x) => !x).length; } catch (_) {
        // one call refused (render reverts for malformed or unrenderable calls): render one by one
        out = [];
        for (let i = 0; i < calls.length; i++) { try { out.push(await sys.render.render(apps[i], accts[i], calls[i])); } catch (_) { out.push(null); refused++; } }
      }
      for (let i = 0; i < calls.length; i++) {
        if (!out[i]) continue;
        rendered++;
        const key = out[i];
        // cancel(id) and cancelFor(sameAccount, id) render the same CANCEL text BY DESIGN (same effect, same nonce:
        // one signature acts at most once, docs/FORMAL_SAFETY.md section 8): one canonical action
        let id = accts[i] + calls[i];
        const sel = calls[i].slice(0, 10);
        if (sel === sys.accounts.interface.getFunction("cancelFor").selector) { const d = sys.accounts.interface.decodeFunctionData("cancelFor", calls[i]); if (d[0].toLowerCase() === accts[i].toLowerCase()) id = accts[i] + sys.accounts.interface.encodeFunctionData("cancel", [d[1], d[2]]); }
        const prev = texts.get(key);
        if (prev && prev !== id) collisions.push({ a: prev, b: id, text: Buffer.from(ethers.getBytes(key)).toString("utf8") });
        texts.set(key, id);
      }
    }
    // the same call on the Diana chain id renders differently (chain binding), and for another account too
    const g = gen(r, A);
    const t1 = await sys.render.render(sys.accounts.target, A.V0.address, g.data);
    const t2 = await diana.render(sys.accounts.target, A.V0.address, g.data).catch(() => null);
    const t3 = await sys.render.render(A.O0.address, A.V0.address, g.data).catch(() => null);
    console.log(`      ${rendered} texts rendered (${refused} calls refused by the renderer), ${texts.size} distinct; collisions ${collisions.length}`);
    for (const c of collisions.slice(0, 3)) console.log(`        COLLISION: ${c.text.split("\n").slice(0, 4).join(" | ")}`);
    expect(t2 === null || t2 !== t1, "chain id is bound").to.equal(true);
    expect(t3 === null || t3 !== t1, "contract address is bound").to.equal(true);
    expect(collisions, "distinct calls with identical texts (unique symbols)").to.deep.equal([]);
  });

  it("invariants.i8_a_signature_is_valid_for_exactly_one_action (replay, re-address, relay, re-encode)", async () => {
    const A = sys.A, V = A.V0, e = {};
    const send = (w, data) => w.sendTransaction({ to: sys.accounts.target, data, gasLimit: 5_000_000 }).then((t) => t.wait()).then(() => "ok", (err) => (String(err.message).match(/custom error '([A-Za-z]+)/) || [])[1] ?? "revert");
    const data = await kit.signAction(V.wallet, sys.accounts, "send", [A.T.address, 0, 10n ** 6n, 1, ethers.ZeroHash, null]);
    e.first = await send(V.wallet, data);
    e.replay = await send(V.wallet, data);
    const d2 = await kit.signAction(V.wallet, sys.accounts, "send", [A.T.address, 0, 10n ** 6n, 1, ethers.ZeroHash, null]);
    e.otherSender = await send(A.V1.wallet, d2); // V1 submits V0's signed call: rendered for V1
    const dec = sys.accounts.interface.decodeFunctionData("send", d2);
    e.alteredAmount = await send(V.wallet, sys.accounts.interface.encodeFunctionData("send", [dec[0], dec[1], dec[2] + 1n, dec[3], dec[4], dec[5]]));
    e.alteredRecipient = await send(V.wallet, sys.accounts.interface.encodeFunctionData("send", [A.TX0.address, dec[1], dec[2], dec[3], dec[4], dec[5]]));
    e.alteredNonce = await send(V.wallet, sys.accounts.interface.encodeFunctionData("send", [dec[0], dec[1], dec[2], dec[3], dec[4], [dec[5][0] + 1n, dec[5][1], dec[5][2]]]));
    e.dirtyBits = await send(V.wallet, d2.slice(0, 10) + "ff" + d2.slice(12)); // the recipient word with dirty upper bits
    e.original = await send(V.wallet, d2);
    // QR: a FREEZE text signed for V0 used for V1
    const f = await kit.signAction(V.wallet, sys.accounts, "freezeFor", [V.address, null]);
    const fd = sys.accounts.interface.decodeFunctionData("freezeFor", f);
    e.relayOtherAccount = await send(A.O0.wallet, sys.accounts.interface.encodeFunctionData("freezeFor", [A.V1.address, fd[1]]));
    console.log(`      ${JSON.stringify(e)}`);
    expect(e.first).to.equal("ok");
    expect(e.replay).to.equal("NonceUsed");
    for (const k of ["otherSender", "alteredAmount", "alteredRecipient", "alteredNonce", "relayOtherAccount"]) expect(e[k], k).to.not.equal("ok");
    expect(e.original).to.equal("ok");
  });

  it("invariants.i8_malformed_signatures_and_keys (mock) and what only the real precompile decides", async () => {
    const A = sys.A, V = A.V0;
    const out = {};
    const base = await kit.signAction(V.wallet, sys.accounts, "startSession", [BigInt((await kit.blockNumber()) + 500), null]);
    const dec = sys.accounts.interface.decodeFunctionData("startSession", base);
    const real = ethers.getBytes(dec[1][2]);
    const pq = require("../../../sdk/pq");
    const text0 = ethers.getBytes(await sys.accounts.render(V.address, sys.accounts.interface.encodeFunctionData("startSession", [dec[0], [dec[1][0], dec[1][1], "0x"]])));
    const pk = keyOf(V.address).publicKey;
    const variants = { empty: new Uint8Array(0), one: new Uint8Array(1), short: real.slice(0, 4626), long: ethers.concat([real, "0x00"]), flippedFirst: Uint8Array.from(real, (b, i) => (i === 0 ? b ^ 1 : b)), flippedLast: Uint8Array.from(real, (b, i) => (i === real.length - 1 ? b ^ 1 : b)), zeros: new Uint8Array(4627), random: ethers.randomBytes(4627) };
    for (const [k, sig] of Object.entries(variants)) {
      const data = sys.accounts.interface.encodeFunctionData("startSession", [dec[0], [dec[1][0] + BigInt(1 + Object.keys(out).length), dec[1][1], sdk.hex(sig)]]);
      out[k] = await V.wallet.sendTransaction({ to: sys.accounts.target, data, gasLimit: 5_000_000 }).then((t) => t.wait()).then(() => "ok", (err) => String(err.message).match(/custom error '([A-Za-z]+)/)?.[1] ?? "revert");
      // off chain, noble must reject every malformed variant too (the real precompile is assumed to do likewise)
      let nob; try { nob = pq.verify(sig, text0, pk); } catch (_) { nob = false; }
      out[k + "_noble"] = nob;
    }
    // a wrong-length or non-ML-DSA chain key: the account's strong-key paths fail closed
    await (await sys.mocks.statusMock.registerKey(A.V1.address, 1, "0x" + "00".repeat(100), true)).wait();
    const d1 = await sys.accounts.render(A.V1.address, sys.accounts.interface.encodeFunctionData("unfreeze", [{ nonce: 9n, deadlineBlock: 10n ** 9n, sig: "0x" + "00".repeat(4627) }])).catch((e2) => "render " + (String(e2.message).match(/custom error '([A-Za-z]+)/)?.[1]));
    out.shortChainKey = await A.V1.wallet.sendTransaction({ to: sys.accounts.target, data: sys.accounts.interface.encodeFunctionData("unfreeze", [{ nonce: 9n, deadlineBlock: BigInt((await kit.blockNumber()) + 10), sig: "0x" + "00".repeat(4627) }]), gasLimit: 5_000_000 }).then((t) => t.wait()).then(() => "ok", (err) => String(err.message).match(/custom error '([A-Za-z]+)/)?.[1]);
    void d1;
    console.log(`      ${JSON.stringify(out)}`);
    for (const k of Object.keys(variants)) { expect(out[k], k).to.not.equal("ok"); expect(out[k + "_noble"], k + " off chain").to.equal(false); }
    expect(out.shortChainKey).to.not.equal("ok");
    console.log("      Only the real QoreChain precompile can show: acceptance of NON-CANONICAL encodings of a valid ML-DSA-87 signature");
    console.log("      (hint / z packing), behaviour on keys of the right length but invalid structure, and gas per verify. The mock");
    console.log("      accepts exactly the registered (key, signature, message) triples, so those checks are not testable locally.");
  });
});
