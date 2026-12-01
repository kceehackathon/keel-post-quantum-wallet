"use strict";
// Acceptance tests of the shared test kit: fixture, signAction, token mocks, MockPqcGas.
const path = require("node:path");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { expect } = require("chai");
const kit = require("./index");

const { hre, ethers, sdk } = kit;

describe("P00 test kit", function () {
  let snap;
  beforeEach(async () => { snap = await kit.rpc("evm_snapshot"); });
  afterEach(async () => { await kit.rpc("evm_revert", [snap]); });

  it("kit.fixture_deploys_whatever_exists", async () => {
    const sys = await kit.deploySystem();

    // precompile mocks installed and the known-answer vector registered (valid true, one flipped bit false)
    expect(await ethers.provider.getCode(kit.A01)).to.not.equal("0x");
    expect(await ethers.provider.getCode(kit.A02)).to.not.equal("0x");
    const good = sdk.mock.tripleHash(sdk.unhex(sys.kat.katPk), sdk.unhex(sys.kat.katSig), sdk.unhex(sys.kat.katMsg));
    const flipped = sdk.mock.tripleHash(sdk.unhex(sys.kat.katPk), sdk.unhex(sys.kat.katSig), sdk.unhex(sys.kat.katMsgFlipped));
    expect(await sys.mocks.verifyMock.verifiedTriple(good)).to.equal(true);
    expect(await sys.mocks.verifyMock.verifiedTriple(flipped)).to.equal(false);
    expect(await sys.tokens.fUSD.decimals()).to.equal(6n);

    // every Keel artifact that exists was deployed or reported as skipped with a reason; nothing else was invented
    let existing = 0;
    for (const n of kit.KEEL_CONTRACTS) {
      if (!(await hre.artifacts.artifactExists(n))) {
        expect(sys.contracts[n], n).to.equal(undefined);
        continue;
      }
      existing++;
      if (sys.contracts[n]) expect(await ethers.provider.getCode(sys.contracts[n].target), n).to.not.equal("0x");
      else expect(sys.skipped[n], n).to.be.a("string");
    }
    expect(Object.keys(sys.contracts).length + Object.keys(sys.skipped).length).to.equal(existing);
    expect(sys.wired).to.equal(Boolean(sys.contracts.KeelLedger)); // wired with the real or the placeholder accounts module

    // loadSystem hands out the same deployment, restored to its snapshot after state changes
    const a = await kit.loadSystem();
    await a.tokens.fUSD.mint(a.deployer.address, 7n);
    const b = await kit.loadSystem();
    expect(b.tokens.fUSD.target).to.equal(a.tokens.fUSD.target);
    expect(await b.tokens.fUSD.balanceOf(b.deployer.address)).to.equal(0n);

    // freshAccount keys the wallet and registers the strong key with the status mock
    const acct = await kit.freshAccount(sys);
    expect(await ethers.provider.getBalance(acct.address)).to.be.gt(0n);
    expect(kit.keyOf(acct.address).publicKey).to.have.length(2592);
  });

  // ------------------------------------------------------------------ the real system (milestone M1)
  const REAL = ["KeelParams", "KeelLedger", "WQOR", "DepositBoxFactory", "KeelRender", "KeelPolicy", "ClaimDesk"];
  const FUSD = (n) => BigInt(n) * 10n ** 6n;

  it("kit.fixture_deploys_real_system_m1", async () => {
    const sys = await kit.deploySystem();
    const c = sys.contracts;
    // every contract that exists is deployed; nothing that exists is skipped (skipped only ever lists existing artifacts)
    for (const n of REAL) {
      expect(await hre.artifacts.artifactExists(n), n).to.equal(true);
      expect(c[n], n).to.not.equal(undefined);
      expect(await ethers.provider.getCode(c[n].target), n).to.not.equal("0x");
    }
    expect(sys.skipped).to.deep.equal({});
    for (const n of kit.KEEL_CONTRACTS) {
      if (!(await hre.artifacts.artifactExists(n))) expect(c[n], n).to.equal(undefined);
    }

    // the accounts module is the real KeelAccounts when its artifact exists, else the clearly named placeholder
    const accountsExists = await hre.artifacts.artifactExists("KeelAccounts");
    expect(sys.accountsIsPlaceholder).to.equal(!accountsExists);
    if (accountsExists) expect(sys.accountsAddress).to.equal(c.KeelAccounts.target);
    else expect(sys.accountsAddress).to.equal(sys.placeholders.KeelAccounts.target);

    // wiring, by name
    const L = c.KeelLedger;
    expect(sys.wired).to.equal(true);
    expect(await L.wired()).to.equal(true);
    expect(await L.accounts()).to.equal(sys.accountsAddress);
    expect(await L.policy()).to.equal(c.KeelPolicy.target);
    expect(await L.claimDesk()).to.equal(c.ClaimDesk.target);
    expect(await L.boxFactory()).to.equal(c.DepositBoxFactory.target);
    expect(await L.params()).to.equal(c.KeelParams.target);
    expect(await c.KeelPolicy.accounts()).to.equal(sys.accountsAddress);
    expect(await c.KeelPolicy.ledger()).to.equal(L.target);
    expect(await c.KeelPolicy.params()).to.equal(c.KeelParams.target);
    expect(await c.ClaimDesk.accounts()).to.equal(sys.accountsAddress);
    expect(await c.ClaimDesk.ledger()).to.equal(L.target);
    expect(await c.DepositBoxFactory.ledger()).to.equal(L.target);
    expect(await c.DepositBoxFactory.wqor()).to.equal(c.WQOR.target);
    expect(await c.KeelParams.fusdUnit()).to.equal(10n ** 6n);
    expect(await L.isSealed()).to.equal(false); // the kit does not seal; the deploy script does (test/app/deploy)

    // the four launch markets are listed in order, seeded, and the fUSD reserve is 2,000 (I2: balanceOf >= cash)
    expect(await L.marketCount()).to.equal(4n);
    const syms = [];
    for (let i = 0; i < 4; i++) syms.push((await L.assetInfo(i)).symbol);
    expect(syms).to.deep.equal(["fUSD", "fETH", "fBTC", "WQOR"]);
    const tokens = [sys.tokens.fUSD, sys.tokens.fETH, sys.tokens.fBTC, sys.tokens.WQOR];
    for (let i = 0; i < 4; i++) {
      const m = await L.market(i);
      expect((await L.assetInfo(i)).token).to.equal(tokens[i].target);
      expect(await tokens[i].balanceOf(L.target), "I2 " + i).to.be.gte(m.cash);
      if (i > 0) expect(m.reserve).to.equal(0n);
    }
    const m0 = await L.market(0);
    expect(m0.reserve).to.equal(FUSD(2000));
    expect(m0.cash).to.equal(FUSD(2000) + kit.SEED_UNITS);
    expect(await sys.tokens.fUSD.balanceOf(L.target)).to.equal(m0.cash);
    expect(await L.live()).to.equal(false); // no deposit yet
  });

  it("kit.fixture_wiring_cannot_be_redone (ADV)", async () => {
    const sys = await kit.deploySystem();
    const c = sys.contracts;
    const [d, u] = [sys.deployer, sys.users[0]];
    const Z = ethers.ZeroAddress;
    const evil = u.address;
    const before = {
      ledger: [await c.KeelLedger.accounts(), await c.KeelLedger.policy(), await c.KeelLedger.params(), await c.KeelLedger.boxFactory()],
      policy: await c.KeelPolicy.accounts(),
    };
    for (const who of [d, u]) {
      await expect(c.KeelLedger.connect(who).wire(evil, evil, evil, evil, evil, evil, evil), "ledger").to.be.revertedWithCustomError(c.KeelLedger, "AlreadyWired");
      await expect(c.KeelLedger.connect(who).wire(Z, Z, Z, Z, Z, Z, Z), "ledger zero").to.be.revertedWithCustomError(c.KeelLedger, "AlreadyWired");
      await expect(c.KeelPolicy.connect(who).wire(evil, evil, evil), "policy").to.be.revertedWithCustomError(c.KeelPolicy, "AlreadyWired");
    }
    // KeelParams has no wiring at all; the deployer cannot list a fifth market
    expect(c.KeelParams.interface.getFunction("wire"), "KeelParams.wire").to.equal(null);
    const t = await kit.deployToken("Decimals6Token", d);
    await t.mint(c.KeelLedger.target, kit.SEED_UNITS);
    await expect(c.KeelLedger.connect(d).listMarket(t.target, "FIFTH")).to.be.revertedWithCustomError(c.KeelLedger, "Unauthorized");
    // nothing changed
    expect(await c.KeelLedger.accounts()).to.equal(before.ledger[0]);
    expect(await c.KeelLedger.policy()).to.equal(before.ledger[1]);
    expect(await c.KeelLedger.params()).to.equal(before.ledger[2]);
    expect(await c.KeelLedger.boxFactory()).to.equal(before.ledger[3]);
    expect(await c.KeelPolicy.accounts()).to.equal(before.policy);
  });

  it("kit.fixture_end_to_end_deposit_via_box", async () => {
    const sys = await kit.deploySystem();
    const c = sys.contracts;
    const L = c.KeelLedger;
    const fUSD = sys.tokens.fUSD;
    const acct = await kit.freshAccount(sys); // opened through the real KeelAccounts if it exists
    // flush needs an open account. Without KeelAccounts the placeholder module answers isOpen (set by the test).
    if (sys.accountsIsPlaceholder) await sys.placeholders.KeelAccounts.setOpen(acct.address, true);

    const box = await c.DepositBoxFactory.boxOf(acct.address);
    expect(await ethers.provider.getCode(box)).to.equal("0x"); // not deployed yet: tokens may arrive first
    const other = sys.users[0];
    const amount = FUSD(250);
    await fUSD.mint(other.address, amount);
    await fUSD.connect(other).transfer(box, amount);
    expect(await fUSD.balanceOf(box)).to.equal(amount);
    expect((await L.supplyOf(0, acct.address)).amount).to.equal(0n);

    // anyone may flush; the credit goes to the box owner
    const cashBefore = (await L.market(0)).cash;
    await expect(L.connect(other).flush(acct.address, 0)).to.emit(L, "Deposited").withArgs(acct.address, 0, amount, 0n);
    expect((await L.supplyOf(0, acct.address)).amount).to.equal(amount);
    expect((await L.supplyOf(0, other.address)).amount).to.equal(0n);
    expect((await L.market(0)).cash).to.equal(cashBefore + amount);
    expect((await L.market(0)).reserve).to.equal(FUSD(2000)); // the reserve is untouched by a deposit
    expect(await fUSD.balanceOf(box)).to.equal(0n);
    expect(await L.live()).to.equal(true);
    expect(await fUSD.balanceOf(L.target)).to.equal((await L.market(0)).cash);

    // a never-opened account is refused: the tokens stay in its box
    const stranger = await kit.freshAccount(sys, { label: "unopened", open: false });
    const box2 = await c.DepositBoxFactory.boxOf(stranger.address);
    await fUSD.mint(other.address, 5n);
    await fUSD.connect(other).transfer(box2, 5n);
    await expect(L.flush(stranger.address, 0)).to.be.revertedWithCustomError(L, "NotOpen");
    expect(await fUSD.balanceOf(box2)).to.equal(5n);
  });

  describe("signAction", () => {
    let stub;
    beforeEach(async () => {
      await kit.installPrecompiles();
      stub = await (await ethers.getContractFactory("SignStub")).deploy();
      await stub.waitForDeployment();
    });

    it("signs the contract's own render with a real signature, so the stub accepts it", async () => {
      const acct = await kit.freshAccount();
      const data = await kit.signAction(acct.wallet, stub, "act", [42n]);
      const tx = await acct.wallet.sendTransaction({ to: stub.target, data });
      await expect(tx).to.emit(stub, "Acted").withArgs(acct.address, 42n, 1n);
    });

    it("kit.signAction_rejects_unverified_triple", async () => {
      const acct = await kit.freshAccount();
      const { verifyMock } = await kit.currentMocks();

      // (ADV) a tampered signature never reaches the mock: registration throws, nothing is registered
      const seen = [];
      const tamper = (sig) => { const t = kit.flipBit(sig, 50); seen.push(t); return t; };
      let err;
      try { await kit.signAction(acct.wallet, stub, "act", [1n, { nonce: 9n, deadlineBlock: 1000n }], { mutateSig: tamper }); } catch (e) { err = e; }
      expect(err, "signAction must throw").to.be.instanceOf(Error);
      expect(err.message).to.match(/does not verify off chain/);
      expect(seen).to.have.length(1);

      // and the chain agrees: the same bytes put into a real call are refused (any bit of the signature)
      const good = await kit.signAction(acct.wallet, stub, "act", [1n, { nonce: 9n, deadlineBlock: 1000n }]);
      const bytes = ethers.getBytes(good);
      bytes[bytes.length - 20] ^= 1; // inside the 4,627-byte signature (13 bytes of padding follow it)
      await expect(acct.wallet.sendTransaction({ to: stub.target, data: ethers.hexlify(bytes) }))
        .to.be.revertedWithCustomError(stub, "InvalidSignature");

      // a valid signature for other arguments does not verify for these
      const other = ethers.getBytes(await kit.signAction(acct.wallet, stub, "act", [2n, { nonce: 9n, deadlineBlock: 1000n }]));
      const sigOf = (d) => ethers.hexlify(d.slice(-4640, -13));
      const swapped = ethers.getBytes(good).slice();
      swapped.set(ethers.getBytes(sigOf(other)), swapped.length - 4640);
      await expect(acct.wallet.sendTransaction({ to: stub.target, data: ethers.hexlify(swapped) }))
        .to.be.revertedWithCustomError(stub, "InvalidSignature");

      // the mock holds only triples that verified: check one by hash
      const text = ethers.getBytes(await stub.render(acct.address, good));
      const sig = ethers.getBytes(sigOf(ethers.getBytes(good)));
      const key = kit.keyOf(acct.address);
      expect(await verifyMock.verifiedTriple(sdk.mock.tripleHash(key.publicKey, sig, text))).to.equal(true);
      expect(await verifyMock.verifiedTriple(sdk.mock.tripleHash(key.publicKey, kit.flipBit(sig, 50), text))).to.equal(false);
    });
  });

  describe("token mocks", () => {
    it("tokens.fot_mock_takes_1pct", async () => {
      const [a, b] = await ethers.getSigners();
      const t = await kit.deployToken("FeeOnTransferToken", a);
      await t.mint(a.address, 1000n * 10n ** 18n);
      await t.transfer(b.address, 100n * 10n ** 18n);
      expect(await t.balanceOf(b.address)).to.equal(99n * 10n ** 18n);
      expect(await t.totalSupply()).to.equal(999n * 10n ** 18n);
      await t.approve(b.address, 100n * 10n ** 18n);
      await t.connect(b).transferFrom(a.address, b.address, 100n * 10n ** 18n);
      expect(await t.balanceOf(b.address)).to.equal(198n * 10n ** 18n);
    });

    it("tokens.noreturn_mock_transfers", async () => {
      const [a, b] = await ethers.getSigners();
      const t = await kit.deployToken("NoReturnToken", a);
      await t.mint(a.address, 1000n);
      const data = t.interface.encodeFunctionData("transfer", [b.address, 400n]);
      expect(await ethers.provider.call({ from: a.address, to: t.target, data })).to.equal("0x"); // no return data at all
      await t.transfer(b.address, 400n);
      expect(await t.balanceOf(b.address)).to.equal(400n);
      await t.approve(b.address, 100n);
      await t.connect(b).transferFrom(a.address, b.address, 100n);
      expect(await t.balanceOf(a.address)).to.equal(500n);
      await expect(t.transfer(b.address, 10_000n)).to.be.reverted;
    });

    it("tokens.false_return_mock_returns_false", async () => {
      const [a, b] = await ethers.getSigners();
      const t = await kit.deployToken("FalseReturnToken", a);
      await t.mint(a.address, 1000n);
      expect(await t.transfer.staticCall(b.address, 10n)).to.equal(false);
      expect(await t.transferFrom.staticCall(a.address, b.address, 10n)).to.equal(false);
      await t.transfer(b.address, 10n);
      expect(await t.balanceOf(b.address)).to.equal(0n);
      expect(await t.balanceOf(a.address)).to.equal(1000n);
    });

    it("tokens.hook_mock_calls_back", async () => {
      const [a, b] = await ethers.getSigners();
      const hook = await kit.deployToken("HookToken", a);
      const probe = await kit.deployToken("Decimals6Token", a); // the callback target: its public mint is observable
      await hook.mint(a.address, 100n);
      const data = probe.interface.encodeFunctionData("mint", [b.address, 5n]);
      await hook.setHook(probe.target, data, false);
      await hook.transfer(b.address, 10n);
      expect(await hook.hookCalls()).to.equal(1n);
      expect(await hook.lastHookOk()).to.equal(true);
      expect(await probe.balanceOf(b.address)).to.equal(5n);
      expect(await hook.balanceOf(b.address)).to.equal(10n);

      // a failing hook is recorded and ignored, or reverts the transfer when bubbling is on
      await hook.setHook(probe.target, "0xdeadbeef", false);
      await hook.transfer(b.address, 10n);
      expect(await hook.lastHookOk()).to.equal(false);
      await hook.setHook(probe.target, "0xdeadbeef", true);
      await expect(hook.transfer(b.address, 10n)).to.be.reverted;
    });

    it("decimals mocks report 6 and 8", async () => {
      const [a] = await ethers.getSigners();
      expect(await (await kit.deployToken("Decimals6Token", a)).decimals()).to.equal(6n);
      expect(await (await kit.deployToken("Decimals8Token", a)).decimals()).to.equal(8n);
    });
  });

  it("mockgas.verify_burns_configured_gas", async () => {
    const mocks = await kit.installPrecompiles("MockPqcGas");
    const kat = await kit.registerKat(mocks);
    const harness = await (await ethers.getContractFactory("PqcHarness")).deploy();
    const pk = kat.katPk, sig = kat.katSig, msg = kat.katMsg;

    const base = await harness.verifyGas.staticCall(pk, sig, msg);
    expect(base.ok).to.equal(true);
    await mocks.verifyMock.setBurnGas(200_000n);
    const burned = await harness.verifyGas.staticCall(pk, sig, msg);
    expect(burned.ok).to.equal(true);
    const delta = burned.gasUsed - base.gasUsed;
    expect(delta).to.be.within(195_000n, 205_000n);

    // it is still no accept-all: an unregistered triple (one flipped message bit) answers false, burn or not
    const bad = await harness.verifyGas.staticCall(pk, sig, kat.katMsgFlipped);
    expect(bad.ok).to.equal(false);
    // failure modes are inherited from the base mock
    await mocks.verifyMock.setMode(3); // Revert
    await expect(harness.verifyGas.staticCall(pk, sig, msg)).to.be.reverted;
  });

  it("kit.base_98_tests_still_pass", function () {
    // CI check: the frozen base suites (test/base, test/sdk, test/experiments) are run on their own and must stay at 98.
    this.timeout(300000);
    const root = path.join(__dirname, "..", "..", "..");
    const files = ["base", "sdk", "experiments"].flatMap((d) =>
      fs.readdirSync(path.join(root, "test", d)).filter((f) => f.endsWith(".test.js")).map((f) => path.join("test", d, f)));
    const bin = path.join(root, "node_modules", "hardhat", "internal", "cli", "bootstrap.js");
    const r = spawnSync(process.execPath, [bin, "test", ...files, "--no-compile"], { cwd: root, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "0" } });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    expect(out, "base suites must not fail").to.not.match(/\d+ failing/);
    const m = out.match(/(\d+) passing/);
    expect(m, out.slice(-500)).to.not.equal(null);
    expect(Number(m[1])).to.equal(98);
  });
});
