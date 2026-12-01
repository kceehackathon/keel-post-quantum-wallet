"use strict";
// P13 A1: fail-closed precompile handling, the constructor's chain guard and known-answer test, the full-width PQC
// references, interface conformance, reentrancy, bytecode hygiene and the A1 gas report.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const kit = require("../helpers");
const F = require("./fixture");

const { Dest, EMPTY, U, H, ZERO32, rv } = F;
const Mode = { Normal: 0, Empty: 1, ZeroWord: 2, Revert: 3, NonBoolWord: 4, Short31: 5, Long64: 6 };
const IFACE_ABI = require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi;

describe("accounts: fail-closed, constructor, conformance, gas", function () {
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

  it("accounts.failclosed_all_precompile_modes", async () => {
    const { alice, carol } = w;
    const safe = await F.keyedWallet(sys, "fc-safe");
    const user = await F.keyedWallet(sys, "fc-user");
    const chain = F.sheetChain(user.address, "seed/fc");
    await kit.acceptSafe(A(), safe.address, user.address);
    await (await F.eq(sys, user, "open", [chain.tip, safe.address])).wait();
    await F.fund(sys, user.address, 100n * U);
    await (await F.eq(sys, alice, "send", [carol.address, 0, 1_000n * U, Dest.NEW, ZERO32])).wait();
    const h = F.held(sys, await (await F.eq(sys, alice, "send", [carol.address, 0, 10n * U, Dest.NEW, ZERO32])).wait());
    const { verifyMock, statusMock } = await kit.currentMocks();
    let sheetUse = 1;
    const run = async (mock, mode, expectErr) => {
      const label = `${mock === statusMock ? "0xa02" : "0xa01"} mode ${mode}`;
      const eqSend = await F.sign(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32]);
      const eqSess = await F.sign(sys, alice, "startSession", [(await kit.blockNumber()) + 60]);
      const qr = await F.sign(sys, alice, "freezeFor", [alice.address]);
      const open = await F.sign(sys, carol, "open", [ZERO32, ethers.ZeroAddress]);
      await (await mock.setMode(mode)).wait();
      try {
        await rv(sys, F.sendData(sys, alice.wallet, eqSend), expectErr);
        await rv(sys, F.sendData(sys, alice.wallet, eqSess), expectErr);
        await rv(sys, F.sendData(sys, sys.stranger, qr), expectErr);
        if (mock === statusMock || expectErr !== "BadSignature") await rv(sys, F.sendData(sys, carol.wallet, open), expectErr);
        // what never needs the precompile keeps working: E in the existing session, E cancel, the sheet, freeze
        await (await alice.c.send(carol.address, 0, 1n * U, Dest.NEW, ZERO32, EMPTY)).wait();
        if (sheetUse <= 8) await (await A().connect(sys.stranger).sheetMove(user.address, chain.pre(sheetUse++))).wait();
        await (await user.c.freeze()).wait();
      } catch (e) {
        throw new Error(`${label}: ${e.message}`);
      } finally {
        await (await mock.setMode(Mode.Normal)).wait();
      }
    };
    for (const m of [Mode.Empty, Mode.ZeroWord, Mode.Revert, Mode.NonBoolWord, Mode.Short31, Mode.Long64]) await run(statusMock, m, "PrecompileUnavailable");
    for (const m of [Mode.Empty, Mode.Revert, Mode.NonBoolWord, Mode.Short31, Mode.Long64]) await run(verifyMock, m, "PrecompileUnavailable");
    await run(verifyMock, Mode.ZeroWord, "BadSignature"); // a clean 32-byte zero is "invalid", never "valid"
    await (await alice.c.cancel(h.heldId, EMPTY)).wait();

    // LowGas: below 260,000 gas left at the verify call the action reverts LowGas, never verifies
    const data = await F.sign(sys, alice, "send", [carol.address, 0, 1n * U, Dest.NEW, ZERO32]);
    const seen = new Set();
    for (let g = 200_000; g <= 700_000; g += 20_000) {
      try {
        await ethers.provider.call({ from: alice.address, to: A().target, data, gasLimit: g });
        seen.add(`ok@${g}`);
        break;
      } catch (e) {
        const d = e.data ?? e.error?.data;
        let name = "out-of-gas";
        try { if (d && d !== "0x") name = A().interface.parseError(d).name; } catch (_) { name = "other"; }
        expect(["LowGas", "out-of-gas", "PrecompileUnavailable"], `gas ${g}: ${name}`).to.include(name);
        seen.add(name);
      }
    }
    expect(seen.has("LowGas"), [...seen].join(",")).to.equal(true);
  });

  it("accounts.kat_refuses_verifier_accepting_tampered_vector", async () => {
    const f = await ethers.getContractFactory("KeelAccounts");
    const args = [...sys.ctorArgs];
    const pred = async () => ethers.getCreateAddress({ from: sys.deployer.address, nonce: (await ethers.provider.getTransactionCount(sys.deployer.address)) + 1 });
    const freshDesk = async () => F.deploy("ClaimDesk", [sys.ledger.target, await pred()], sys.deployer);
    // the honest vector deploys (with a ClaimDesk that names the new contract)
    const d0 = await freshDesk();
    args[5] = d0.target;
    await (await f.deploy(...args)).waitForDeployment();
    // a ClaimDesk wired to another KeelAccounts is refused
    await expect(f.deploy(...args)).to.be.revertedWithCustomError(A(), "Unauthorized");
    // a verifier that also accepts the vector with one flipped message bit (accept-all-like) is refused
    const { verifyMock } = await kit.currentMocks();
    await (await verifyMock.allowTriple(kit.sdk.mock.tripleHash(ethers.getBytes(sys.kat.katPk), ethers.getBytes(sys.kat.katSig), ethers.getBytes(sys.kat.katMsgFlipped)))).wait();
    const d1 = await freshDesk(); args[5] = d1.target;
    await expect(f.deploy(...args)).to.be.revertedWithCustomError(A(), "KnownAnswerFailed");
    // a verifier that rejects the valid vector (tampered signature), and an empty message
    const badSig = ethers.getBytes(sys.kat.katSig).slice(); badSig[10] ^= 1;
    await expect(f.deploy(...args.slice(0, 9), ethers.hexlify(badSig), args[10])).to.be.revertedWithCustomError(A(), "KnownAnswerFailed");
    await expect(f.deploy(...args.slice(0, 10), "0x")).to.be.revertedWithCustomError(A(), "KnownAnswerFailed");
    // an inactive precompile (mainnet: success with empty data) fails closed at deployment
    await (await verifyMock.setMode(Mode.Empty)).wait();
    await expect(f.deploy(...args)).to.be.revertedWithCustomError(A(), "PrecompileUnavailable");
    await (await verifyMock.setMode(Mode.Normal)).wait();
    // missing core modules are refused
    const z = [...args]; z[1] = ethers.ZeroAddress;
    await expect(f.deploy(...z)).to.be.revertedWithCustomError(A(), "Unauthorized");
  });

  it("accounts.refuses_chain_9801", async () => {
    const h = await ethers.getContractFactory("P13ChainHarness");
    await expect(h.deploy(...sys.ctorArgs)).to.be.revertedWithCustomError(A(), "WrongChain");
    expect((await ethers.provider.getNetwork()).chainId).to.equal(31337n); // the real contract accepted this chain
  });

  it("accounts.pqc_refs_full_width", async () => {
    const code = (await ethers.provider.getCode(A().target)).toLowerCase();
    expect(code).to.include("0000000000000000000000000000000000000a01");
    expect(code).to.include("0000000000000000000000000000000000000a02");
    expect(await A().PQC_VERIFY()).to.equal(ethers.getAddress("0x0000000000000000000000000000000000000a01"));
    expect(await A().PQC_KEY_STATUS()).to.equal(ethers.getAddress("0x0000000000000000000000000000000000000a02"));
  });

  it("accounts.interface_conformance", async () => {
    const I = new ethers.Interface(IFACE_ABI);
    const C = A().interface;
    const later = [];
    for (const f of I.fragments.filter((x) => x.type === "function")) {
      const mine = C.getFunction(f.selector);
      if (mine) {
        expect(mine.format("sighash"), f.name).to.equal(f.format("sighash"));
        expect(mine.stateMutability, f.name).to.equal(f.stateMutability);
        expect(mine.outputs.map((o) => o.type), f.name).to.deep.equal(f.outputs.map((o) => o.type));
        continue;
      }
      later.push(f.name);
      const args = f.inputs.map((i) => ethers.AbiCoder.defaultAbiCoder().decode([i], new Uint8Array(32 * 8))[0]);
      const data = I.encodeFunctionData(f, args.map((a, k) => (f.inputs[k].baseType === "tuple" && f.inputs[k].components.some((c) => c.name === "sig") ? EMPTY : a)));
      await expect(w.alice.wallet.sendTransaction({ to: A().target, data }), f.name).to.be.revertedWithCustomError(A(), "PhaseNotDeployed").withArgs(f.selector);
    }
    expect(later.sort()).to.deep.equal(["addLiquidity", "agentRepay", "agentSwapToRepay", "borrow", "cancelWithPinnedKey", "guardianFreeze", "liquidate",
      "payRequest", "proposeKeyAdoption", "removeAgent", "removeLiquidity", "repay", "requestMoney", "setAgent", "setAutoRepay", "setCollateral",
      "setGuardians", "swap", "zapIn"].sort());
    for (const e of I.fragments.filter((x) => x.type === "event")) expect(C.getEvent(e.topicHash), e.name).to.not.equal(null);
    // nothing outside IKeelAccounts except the module getters
    const extra = C.fragments.filter((x) => x.type === "function" && !I.getFunction(x.selector)).map((x) => x.name).sort();
    expect(extra).to.deep.equal(["CREDIT", "DESK", "EXT", "GUARDIANS", "LEDGER", "PARAMS", "POLICY", "POOLS", "RENDER", "UNIT"]);
    expect(await A().EXT()).to.equal(ethers.ZeroAddress); // M1: no KeelPools, no extension: A2 selectors are PhaseNotDeployed
    // no value can be sent to it
    await expect(w.alice.wallet.sendTransaction({ to: A().target, value: 1n })).to.be.reverted;
  });

  it("accounts.bytecode_one_delegatecall_to_immutable_ext_no_create_selfdestruct", async () => {
    // Runtime code of KeelAccounts (M1 and M2 deployments) and of its extension. KeelAccounts: no CREATE, CREATE2,
    // CALLCODE or SELFDESTRUCT, and exactly ONE DELEGATECALL. KeelAccountsExt: none of the five. The single
    // delegatecall's target is the immutable EXT: checked in the source (one delegatecall, its target the local
    // loaded from EXT, nothing else assigned to it) and behaviourally (EXT is the first CREATE of KeelAccounts,
    // made by its constructor, so nobody chooses it; the A2 functions run there; with EXT == 0 they are refused).
    const ops = async (addr) => {
      const code = ethers.getBytes(await ethers.provider.getCode(addr));
      const metaLen = (code[code.length - 2] << 8) | code[code.length - 1];
      const end = code.length - metaLen - 2;
      const found = {};
      for (let i = 0; i < end; i++) {
        const op = code[i];
        if (op >= 0x60 && op <= 0x7f) { i += op - 0x5f; continue; } // PUSHn data
        if ([0xf0, 0xf2, 0xf4, 0xf5, 0xff].includes(op)) found[op.toString(16)] = (found[op.toString(16)] ?? 0) + 1;
      }
      return found;
    };
    expect(await ops(A().target), "KeelAccounts M1").to.deep.equal({ f4: 1 });
    const s2 = await F.deploySystem({ pools: true });
    const ext = await s2.accounts.EXT();
    expect(ext).to.equal(ethers.getCreateAddress({ from: s2.accounts.target, nonce: 1 }));
    expect(await ops(s2.accounts.target), "KeelAccounts M2").to.deep.equal({ f4: 1 });
    expect(await ops(ext), "KeelAccountsExt").to.deep.equal({});
    // M3 (P13 A3): the A3 functions live in the SAME extension, so there is still exactly one delegatecall and one
    // target; KeelAccounts M3 and its extension have the same opcode census as M2
    const s3 = await require("./fixture_m3").deployM3({ warm: 0, savers: 1n });
    const ext3 = await s3.accounts.EXT();
    expect(ext3).to.equal(ethers.getCreateAddress({ from: s3.accounts.target, nonce: 1 }));
    expect(await ops(s3.accounts.target), "KeelAccounts M3").to.deep.equal({ f4: 1 });
    expect(await ops(ext3), "KeelAccountsExt M3").to.deep.equal({});
    const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "../../../contracts/app/KeelAccounts.sol"), "utf8");
    expect(src.match(/delegatecall\(/g), "one delegatecall in the source").to.have.length(1);
    expect(src).to.match(/address ext = EXT;[\s\S]{0,700}delegatecall\(gas\(\), ext, /);
    expect(src.match(/\bext = /g), "ext is assigned once, from EXT").to.have.length(1);
    expect(src.match(/\bEXT = /g), "EXT is assigned once, in the constructor").to.have.length(1);
    expect(src).to.match(/EXT = _pools == address\(0\)\s*\? address\(0\)\s*: address\(new KeelAccountsExt\(/);
    // the extension refuses to run as itself
    const E = await ethers.getContractAt("KeelAccountsExt", ext);
    await expect(E.swap(0, true, 1n, 0n, EMPTY)).to.be.revertedWithCustomError(E, "Unauthorized");
    await expect(E.addLiquidity(0, 1n, 1n, 0n, EMPTY)).to.be.revertedWithCustomError(E, "Unauthorized");
    await expect(E.removeLiquidity(0, 1n, 0n, 0n, EMPTY)).to.be.revertedWithCustomError(E, "Unauthorized");
    await expect(E.zapIn(0, true, 1n, 0n, EMPTY)).to.be.revertedWithCustomError(E, "Unauthorized");
    const a3 = { borrow: [0, 1n, EMPTY], setCollateral: [[0, false], true, EMPTY], repay: [0, 1n], setAutoRepay: [true],
      liquidate: [ethers.ZeroAddress, 0, [1, false], 1n] };
    for (const [fn, args] of Object.entries(a3)) await expect(E[fn](...args), fn).to.be.revertedWithCustomError(E, "Unauthorized");
  });

  it("accounts.entry_points_not_reentrant", async () => {
    const s = await F.deploySystem({ pools: true });
    const tok = await F.deploy("P13ReenterToken", [], s.deployer);
    await (await tok.mint(s.ledger.target, 1000n)).wait();
    await (await s.ledger.listMarket(tok.target, "RE")).wait(); // asset 2, before the first deposit
    await (await s.pools.setOracle(2, 10n ** 18n, 10n ** 18n, 10n ** 18n)).wait();
    s.tokens.push(tok);
    const al = await F.newAccount(s, { label: "re-al" });
    await F.fund(s, al.address, 1_000n * U, 2);
    const out = ethers.Wallet.createRandom().address;
    await F.activePayee(s, al, out);
    // the token calls back into KeelAccounts during the ledger's transfer: every entry point is locked
    for (const data of [
      s.accounts.interface.encodeFunctionData("send", [out, 2, 1n, Dest.NEW, ZERO32, EMPTY]),
      s.accounts.interface.encodeFunctionData("execute", [1n, "0x"]),
      s.accounts.interface.encodeFunctionData("sheetMove", [al.address, ZERO32]),
    ]) {
      await (await tok.setHook(s.accounts.target, data)).wait();
      await (await al.c.withdraw(out, 2, 1n * U, Dest.SAVED_PAYEE, EMPTY)).wait();
      expect(await tok.lastOk()).to.equal(false);
      expect((await tok.lastRet()).slice(0, 10)).to.equal(s.accounts.interface.getError("Reentrancy").selector);
    }
  });

  it("accounts.gas_report_A1", async () => {
    // The base mock stores keys in storage (a 2,592-byte key = 81 cold SLOADs per pqcKeyStatus read) and verifies by a
    // keccak lookup, so EQ rows are also shown "Diana-adjusted": minus the mock's measured cost per key read and per
    // verify, plus the measured Diana cost (LIVE_GATES W7: verify by reference <= 111,007 inner gas including one key
    // read; W4 #3: one extra key read ~15,280).
    const intrinsic = (data) => { const b = ethers.getBytes(data); return 21000 + b.reduce((s, x) => s + (x ? 16 : 4), 0); };
    const ksData = "0x850dfe51" + w.alice.address.slice(2).toLowerCase().padStart(64, "0");
    const mockKeyRead = Number(await ethers.provider.estimateGas({ to: kit.A02, data: ksData })) - intrinsic(ksData);
    const vData = new ethers.Interface(["function pqcVerify(bytes,bytes,bytes) view returns (bool)"]).encodeFunctionData("pqcVerify", [sys.kat.katPk, sys.kat.katSig, sys.kat.katMsg]);
    const mockVerify = Number(await ethers.provider.estimateGas({ to: kit.A01, data: vData })) - intrinsic(vData);
    const adj = (g, reads, verifies) => (verifies ? g - reads * mockKeyRead - verifies * mockVerify + verifies * 111_007 + Math.max(0, reads - verifies) * 15_280 : g);
    const rows = [];
    // [label, gasUsed, budget, key reads, verifies, asserted]
    const gas = async (label, p, budget, reads = 0, verifies = 0, asserted = true) => {
      const r = await (await p).wait();
      rows.push([label, Number(r.gasUsed), budget, reads, verifies, asserted]);
      return r;
    };
    const { alice, bob } = w;
    const c1 = await F.keyedWallet(sys, "gas-c1");
    const c2 = await F.keyedWallet(sys, "gas-c2");
    const safe = await F.keyedWallet(sys, "gas-safe");
    await gas("open (no safe account)", F.eq(sys, c1, "open", [ZERO32, ethers.ZeroAddress]), 460_000, 2, 1);
    const chain = F.sheetChain(c2.address, "seed/gas");
    await kit.acceptSafe(A(), safe.address, c2.address);
    await gas("open (safe account + sheet tip)", F.eq(sys, c2, "open", [chain.tip, safe.address]), 460_000, 3, 1);
    await gas("startSession", F.eq(sys, c1, "startSession", [(await kit.blockNumber()) + 5000]), 420_000, 1, 1);
    await F.login(sys, c2, 5000);
    await F.fund(sys, c1.address, 5_000n * U);
    await F.fund(sys, c2.address, 5_000n * U);
    await gas("E send to a Keel account, first ever (cold buckets; informational)", c1.c.send(bob.address, 0, 1n * U, Dest.NEW, ZERO32, EMPTY), 150_000, 0, 0, false);
    const steady = [];
    for (let i = 0; i < 12; i++) {
      await kit.increaseTime(3 * H + 17);
      const r = await (await c1.c.send(bob.address, 0, 1n * U, Dest.NEW, ZERO32, EMPTY)).wait();
      steady.push(Number(r.gasUsed));
    }
    steady.sort((a, b) => a - b);
    rows.push(["E send to a Keel account, steady state (median of 12)", steady[6], 150_000, 0, 0, true]);
    await gas("E send claimable (non-Keel address)", c1.c.send(ethers.Wallet.createRandom().address, 0, 2n * U, Dest.NEW, ZERO32, EMPTY), 150_000, 0, 0, false);
    await gas("E createLink", c1.c.createLink(0, 2n * U, ethers.id("g"), EMPTY), 150_000, 0, 0, false);
    const payee = ethers.Wallet.createRandom().address;
    await gas("EQ savePayee", F.eq(sys, c1, "savePayee", [payee, ZERO32]), 480_000, 1, 1);
    await kit.increaseTime(24 * H + 1);
    await gas("E withdraw to a saved payee", c1.c.withdraw(payee, 0, 3n * U, Dest.SAVED_PAYEE, EMPTY), 160_000, 0, 0, false);
    await gas("EQ withdraw to an unsaved address (strong-key withdraw)", F.eq(sys, c1, "withdraw", [ethers.Wallet.createRandom().address, 0, 900n * U, Dest.NEW]), 470_000, 1, 1);
    const rh = await gas("EQ send NEW, held and escrowed", F.eq(sys, c1, "send", [alice.address, 0, 500n * U, Dest.NEW, ZERO32]), 470_000, 1, 1, false);
    const h = F.held(sys, rh);
    await gas("EQ setLimits raise (queued)", F.eq(sys, c1, "setLimits", [{ eNewPerDayUsd: 200n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 250n * U, dailyTotalUsd: 25_000n * U }]), 480_000, 1, 1);
    await kit.increaseTime(24 * H + 1);
    await gas("execute held SEND (ANY)", A().connect(sys.keeper).execute(h.heldId, h.content), 150_000);
    const h2 = F.held(sys, await (await F.eq(sys, c1, "send", [alice.address, 0, 1_500n * U, Dest.NEW, ZERO32])).wait());
    await gas("E cancel (quota)", c1.c.cancel(h2.heldId, EMPTY), 150_000);
    await gas("freeze", c2.c.freeze(), 90_000);
    await gas("sheetMove (W, 1 market)", A().connect(sys.stranger).sheetMove(c2.address, chain.pre(1)), 350_000);
    console.log(`      mock pqcKeyStatus read ${mockKeyRead} gas, mock pqcVerify ${mockVerify} gas`);
    console.log("      action                                                             gasUsed  Diana-adj   budget");
    for (const [l, g, b, r, v, a] of rows) {
      const d = adj(g, r, v);
      const verdict = d <= b * 1.25 ? "ok" : a ? "OVER" : "over budget+25% (reported)";
      console.log(`      ${l.padEnd(66)} ${String(g).padStart(8)} ${String(d).padStart(9)} ${String(b).padStart(8)}  ${verdict}`);
    }
    for (const [l, g, b, r, v, a] of rows) if (a) expect(adj(g, r, v), l).to.be.at.most(Math.floor(b * 1.25));
  });
});
