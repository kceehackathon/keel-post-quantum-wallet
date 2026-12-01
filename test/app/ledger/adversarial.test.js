"use strict";
// P10 KeelLedger adversarial tests: caller checks, one-time wiring, reentrancy through a hook token, donations,
// first-depositor inflation, and the no-approvals bytecode scan (I12).
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { rpc, increaseTime } = require("../helpers/time");
const F = require("./fixture");

const { SEED, MAX, as, enc, deposit, shares, value, mkt } = F;
const MODS = ["accounts", "policy", "pools", "credit", "desk"];

describe("ledger/KeelLedger adversarial", function () {
  let ctx, snap, alice, bob, mallory;
  before(async () => {
    ctx = await F.setup();
    [alice, bob, mallory] = [F.newHolder(), F.newHolder(), F.newHolder()];
  });
  beforeEach(async () => { snap = await rpc("evm_snapshot"); });
  afterEach(async () => { await rpc("evm_revert", [snap]); });

  /** alice: 1,000 fUSD supply and 100 fUSD debt (borrowed in place); bob: 500 fUSD supply. */
  async function positions() {
    await deposit(ctx, alice, 0, 1_000n * 10n ** 6n);
    await deposit(ctx, bob, 0, 500n * 10n ** 6n);
    await as(ctx, "credit", "borrow", [0, alice, 100n * 10n ** 6n]);
  }

  // every mutator, the modules allowed to call it (IKeelLedger @custom:authority), and arguments that succeed
  const MUTATORS = (h) => [
    ["transferValue", [0, h.alice, h.bob, 10n], MODS],
    ["moveShares", [0, h.alice, h.bob, 10n], MODS],
    ["toReserve", [0, h.alice, 10n], ["pools"]],
    ["withdrawTo", [0, h.alice, h.alice, 10n], ["accounts", "desk", "credit"]],
    ["withdrawSharesTo", [0, h.alice, h.alice, 10n], ["accounts", "desk"]],
    ["borrow", [0, h.alice, 10n], ["credit"]],
    ["repay", [0, h.alice, h.alice, 10n ** 6n], ["accounts", "credit"]],
    ["setCollateralBit", [h.alice, 1, true], ["credit"]],
    ["socialise", [0, h.alice], ["credit"]],
    ["movePosition", [h.bob, h.alice], ["accounts"]], // bob has no debt (a source with debt is refused: Unhealthy)
  ];

  it("ledger.only_modules_mutate", async () => {
    await positions();
    const signers = await ethers.getSigners();
    const eoas = [ctx.stranger, ctx.deployer, signers[5]]; // the deployer is not a module either
    let refused = 0;
    for (const [fn, args, allowed] of MUTATORS({ alice, bob })) {
      for (const s of eoas) {
        await expect(ctx.ledger.connect(s)[fn](...args), `${fn} by EOA ${s.address}`).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
        refused++;
      }
      for (const mod of MODS.filter((m) => !allowed.includes(m))) {
        await expect(as(ctx, mod, fn, args), `${fn} by module ${mod}`).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
        refused++;
      }
      // the params contract and a box are not modules
      await expect(ctx.ledger.connect(ctx.stranger)[fn](...args)).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
      // and every allowed module does get through (the refusal above is about the caller, nothing else)
      for (const mod of allowed) {
        const s = await rpc("evm_snapshot");
        await expect(as(ctx, mod, fn, args), `${fn} by allowed ${mod}`).to.not.be.reverted;
        await rpc("evm_revert", [s]);
      }
    }
    // listing: only the deployer (launch ids) and KeelParams; a module or a stranger cannot
    const t = await F.deploy("KeelTestToken", ["X", "X", 18]);
    await t.mint(ctx.ledger.target, SEED);
    await expect(ctx.ledger.connect(ctx.stranger).listMarket(t.target, "X")).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    for (const mod of MODS) await expect(as(ctx, mod, "listMarket", [t.target, "X"])).to.be.revertedWithCustomError(ctx.ledger, "Unauthorized");
    // wire by anyone after wiring: AlreadyWired
    await expect(ctx.ledger.connect(ctx.stranger).wire(mallory, mallory, mallory, mallory, mallory, mallory, mallory)).to.be.revertedWithCustomError(ctx.ledger, "AlreadyWired");
    // nothing a stranger did changed any balance
    expect(await value(ctx, 0, alice)).to.equal(1_100n * 10n ** 6n);
    expect(refused).to.be.greaterThan(40);
  });

  it("ledger.wire_once_by_deployer", async () => {
    const c = await F.setup({ wire: false, list: false });
    const L = c.ledger;
    const addrs = [c.mods.accounts, c.mods.policy, c.mods.pools, c.mods.credit, c.mods.desk, c.factory, c.params].map((x) => x.target);
    // (ADV) a stranger cannot wire first (front-running the deployment), not even with the right addresses
    await expect(L.connect(c.stranger).wire(...addrs)).to.be.revertedWithCustomError(L, "AlreadyWired");
    const evil = Array(7).fill(c.stranger.address);
    await expect(L.connect(c.stranger).wire(...evil)).to.be.revertedWithCustomError(L, "AlreadyWired");
    expect(await L.wired()).to.equal(false);
    // before wiring there are no modules: nobody can mutate
    await expect(L.connect(c.stranger).transferValue(0, c.stranger.address, c.deployer.address, 1)).to.be.revertedWithCustomError(L, "Unauthorized");
    await L.connect(c.deployer).wire(...addrs);
    expect(await L.wired()).to.equal(true);
    // twice: refused, by the deployer too, and nothing changes
    await expect(L.connect(c.deployer).wire(...evil)).to.be.revertedWithCustomError(L, "AlreadyWired");
    await expect(L.connect(c.deployer).wire(...addrs)).to.be.revertedWithCustomError(L, "AlreadyWired");
    await expect(L.connect(c.stranger).wire(...evil)).to.be.revertedWithCustomError(L, "AlreadyWired");
    expect([await L.accounts(), await L.policy(), await L.pools(), await L.credit(), await L.claimDesk(), await L.boxFactory(), await L.params()]).to.deep.equal(addrs);
    expect(await L.deployer()).to.equal(c.deployer.address);
    // the deployer's only other power: listing the four launch markets before the first deposit
    for (let i = 0; i < 4; i++) await F.listToken(c, await F.deploy("KeelTestToken", ["T", "T", 6 + 2 * i]), `T${i}`);
    const t5 = await F.deploy("KeelTestToken", ["T", "T", 18]);
    await t5.mint(L.target, SEED);
    await expect(L.connect(c.deployer).listMarket(t5.target, "T5")).to.be.revertedWithCustomError(L, "Unauthorized");
    // and the deployer is not a module: it cannot touch positions
    await expect(L.connect(c.deployer).moveShares(0, "0x000000000000000000000000000000000000dEaD", c.deployer.address, 1)).to.be.revertedWithCustomError(L, "Unauthorized");
  });

  it("ledger.hook_token_cannot_reenter", async () => {
    // a hook token (ERC-777 style callback after every transfer) listed as a market
    const hook = await F.deploy("HookToken");
    const H = await F.listToken(ctx, hook, "HOOK");
    const E18 = 10n ** 18n;
    await deposit(ctx, alice, H, 100n * E18);
    await deposit(ctx, alice, 0, 1_000n * 10n ** 6n);
    await as(ctx, "credit", "borrow", [0, alice, 100n * 10n ** 6n]);
    await ctx.tokens[H].mint(await ctx.factory.boxOf(bob), 5n * E18); // something bob's flush could credit
    await ctx.mods.accounts.setOpen(bob, true);
    const t = await F.deploy("KeelTestToken", ["N", "N", 18]);
    const REENTRANCY = ctx.ledger.interface.getError("Reentrancy").selector;

    // every external function that writes, each called by a module that IS allowed to call it
    const calls = [
      ["wire", "accounts", Array(7).fill(mallory)],
      ["listMarket", "accounts", [t.target, "N"]],
      ["flush", "accounts", [bob, H]],
      ["sweepToReserve", "accounts", [H]],
      ["transferValue", "accounts", [H, alice, mallory, E18]],
      ["moveShares", "accounts", [H, alice, mallory, E18]],
      ["toReserve", "pools", [H, alice, E18]],
      ["withdrawTo", "accounts", [H, alice, mallory, E18]],
      ["withdrawSharesTo", "accounts", [H, alice, mallory, E18]],
      ["borrow", "credit", [H, mallory, E18]],
      ["repay", "accounts", [0, alice, alice, 10n ** 6n]],
      ["setCollateralBit", "credit", [alice, 3, true]],
      ["socialise", "credit", [0, alice]],
      ["movePosition", "accounts", [bob, mallory]], // bob has no debt (alice's would be refused: Unhealthy)
    ];
    // two moments a token call is in flight: tokens leaving (withdrawTo) and tokens arriving (flush's box sweep)
    const outer = {
      withdraw: async () => as(ctx, "accounts", "withdrawTo", [H, alice, alice, 3n * E18]),
      flush: async () => { await hook.mint(await ctx.factory.boxOf(alice), 2n * E18); return ctx.ledger.flush(alice, H); },
    };
    for (const [name, run] of Object.entries(outer)) {
      for (const [fn, mod, args] of calls) {
        const s = await rpc("evm_snapshot");
        const before = { cash: (await mkt(ctx, H)).cash, a: await shares(ctx, H, alice), m: await shares(ctx, H, mallory), res: (await mkt(ctx, H)).reserve };
        await hook.setHook(ctx.mods[mod].target, ctx.mods[mod].interface.encodeFunctionData("exec", [ctx.ledger.target, enc(ctx, fn, args)]), false);
        const calls0 = await hook.hookCalls();
        await expect(run(), `${name}: outer call`).to.not.be.reverted;
        expect(await hook.hookCalls(), `${name}/${fn}: hook ran`).to.equal(calls0 + 1n);
        expect(await hook.lastHookOk(), `${name}/${fn}: re-entry must fail`).to.equal(false);
        expect((await hook.lastHookReturn()).slice(0, 10), `${name}/${fn}: must fail with Reentrancy`).to.equal(REENTRANCY);
        // the outer operation had exactly its own effect, nothing from the re-entry
        const after = { cash: (await mkt(ctx, H)).cash, a: await shares(ctx, H, alice), m: await shares(ctx, H, mallory), res: (await mkt(ctx, H)).reserve };
        expect(after.m, `${name}/${fn}: mallory`).to.equal(before.m);
        expect(after.res, `${name}/${fn}: reserve`).to.equal(before.res);
        if (name === "withdraw") { expect(before.cash - after.cash).to.equal(3n * E18); expect(before.a - after.a).to.equal(3n * E18); }
        else { expect(after.cash - before.cash).to.equal(2n * E18); expect(after.a - before.a).to.equal(2n * E18); }
        await rpc("evm_revert", [s]);
      }
    }
    // each of those calls is legitimate outside a token call (so the refusal above is the flag, not the caller)
    for (const [fn, mod, args] of calls.filter(([f]) => f !== "wire" && f !== "listMarket")) {
      const s = await rpc("evm_snapshot");
      await expect(ctx.mods[mod].exec(ctx.ledger.target, enc(ctx, fn, args)), `${fn} outside a token call`).to.not.be.reverted;
      await rpc("evm_revert", [s]);
    }
    // the flag is visible to other modules exactly during the transfer (ClaimDesk / KeelPools check it)
    await hook.setHook(ctx.mods.accounts.target, ctx.mods.accounts.interface.encodeFunctionData("probe"), true);
    expect(await ctx.ledger.inTokenCall()).to.equal(false);
    await outer.withdraw();
    expect(await ctx.mods.accounts.probedBusy()).to.equal(true);
    await ctx.mods.accounts.probe();
    expect(await ctx.mods.accounts.probedBusy()).to.equal(false);
    // a bubbling hook that re-enters makes the whole outer call revert: nothing half-done
    await hook.setHook(ctx.mods.accounts.target, ctx.mods.accounts.interface.encodeFunctionData("exec", [ctx.ledger.target, enc(ctx, "sweepToReserve", [H])]), true);
    const c0 = (await mkt(ctx, H)).cash;
    await expect(outer.withdraw()).to.be.revertedWithCustomError(ctx.ledger, "Reentrancy");
    expect((await mkt(ctx, H)).cash).to.equal(c0);
  });

  it("ledger.donation_is_inert", async () => {
    const U = 10n ** 6n;
    await deposit(ctx, alice, 0, 1_000n * U);
    await as(ctx, "credit", "borrow", [0, bob, 200n * U]);
    await increaseTime(86_400);
    const t = ctx.tokens[0];
    const m0 = await mkt(ctx, 0);
    // mallory donates straight to the ledger (no box): nobody is credited, no index or share count moves
    await t.mint(mallory, 1_000_000n * U);
    await ethers.provider.send("hardhat_impersonateAccount", [mallory]);
    await ethers.provider.send("hardhat_setBalance", [mallory, "0xde0b6b3a7640000"]);
    const ms = await ethers.getSigner(mallory);
    await t.connect(ms).transfer(ctx.ledger.target, 1_000_000n * U);
    await ctx.ledger.sweepToReserve(1); // touching another market changes nothing here
    const m1 = await mkt(ctx, 0);
    expect(m1.cash).to.equal(m0.cash);
    expect(m1.S).to.equal(m0.S);
    expect(m1.LF).to.equal(m0.LF);
    // utilisation, and so the rates, are computed from internal cash: the donation does not dilute borrowers' rate
    const [, rbAfter, uAfter] = await ctx.ledger.rates(0);
    expect(uAfter).to.equal((m1.D * m1.B / F.RAY) * 10_000n / (m1.cash + m1.D * m1.B / F.RAY));
    expect(rbAfter > 0n).to.equal(true);
    // mallory has no claim and cannot get one by flushing herself
    expect(await shares(ctx, 0, mallory)).to.equal(0n);
    await ctx.mods.accounts.setOpen(mallory, true);
    await expect(ctx.ledger.flush(mallory, 0)).to.be.revertedWithCustomError(ctx.ledger, "NothingToFlush");
    // a later depositor is credited at the index, unaffected by the donation
    const dave = F.newHolder();
    const before = await mkt(ctx, 0);
    await deposit(ctx, dave, 0, 777n * U);
    const after = await mkt(ctx, 0);
    expect(after.cash - before.cash).to.equal(777n * U);
    expect(await shares(ctx, 0, dave)).to.equal(777n * U * F.RAY2 / (after.I * after.LF));
    expect(await value(ctx, 0, dave) <= 777n * U).to.equal(true);
    expect(777n * U - (await value(ctx, 0, dave)) <= 1n).to.equal(true);
    // the donation can only ever become reserve (no holder's claim rises)
    const vA = await value(ctx, 0, alice);
    await ctx.ledger.sweepToReserve(0);
    expect((await mkt(ctx, 0)).reserve - after.reserve).to.equal(1_000_000n * U);
    expect(await value(ctx, 0, alice)).to.equal(vA);
    await F.checkInvariants(ctx, 0, [alice, bob, mallory, dave]);
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [mallory]);
  });

  it("ledger.first_depositor_inflation_fails", async () => {
    // a brand-new market holds only the seed; the attacker is the first real depositor
    const t = await F.deploy("KeelTestToken", ["N", "N", 18]);
    const a = await F.listToken(ctx, t, "NEW");
    await deposit(ctx, mallory, a, 1n); // 1 base unit
    expect(await shares(ctx, a, mallory)).to.equal(1n);
    // classic inflation: donate a fortune straight to the vault so that 1 share is "worth" it
    const big = 10n ** 30n;
    await t.mint(ctx.ledger.target, big);
    // ... and even via sweepToReserve the share value does not move
    await ctx.ledger.sweepToReserve(a);
    expect(await value(ctx, a, mallory)).to.equal(1n);
    // victim deposits: gets full shares (not 0, not 1), and can take everything back
    const dep = 10n ** 21n + 12345n;
    await deposit(ctx, alice, a, dep);
    expect(await shares(ctx, a, alice)).to.equal(dep);
    expect(await value(ctx, a, alice)).to.equal(dep);
    await as(ctx, "accounts", "withdrawTo", [a, alice, alice, dep]);
    expect(await t.balanceOf(alice)).to.equal(dep);
    // the attacker can extract only its 1 unit; the donation is reserve forever
    await expect(as(ctx, "accounts", "withdrawTo", [a, mallory, mallory, 2n])).to.be.revertedWithCustomError(ctx.ledger, "InsufficientBalance");
    await as(ctx, "accounts", "withdrawTo", [a, mallory, mallory, 1n]);
    expect(await t.balanceOf(mallory)).to.equal(1n);
    expect((await mkt(ctx, a)).reserve).to.equal(big);
    // the seed shares (DEAD) are never movable by anyone but a module, and share value is index-based:
    // a whale's tiny-amount rounding cannot be amplified either (deposit 1 unit at an index above 1)
    await deposit(ctx, bob, a, 5n * 10n ** 18n);
    await as(ctx, "credit", "borrow", [a, mallory, 4n * 10n ** 18n]);
    await increaseTime(400 * 86_400);
    await ctx.ledger.sweepToReserve(a);
    await deposit(ctx, mallory, a, 1n);
    expect(await shares(ctx, a, mallory) >= 4n * 10n ** 18n).to.equal(true);
    expect(await value(ctx, a, alice)).to.equal(0n);
    await F.checkInvariants(ctx, a, [alice, bob, mallory]);
  });

  it("ledger.no_transferFrom_selector_in_any_keel_bytecode", async () => {
    // I12: no Keel contract ever uses token approvals. Scan the code of every contract under contracts/app
    // (runtime and creation code, CBOR metadata stripped) for the transferFrom selector 0x23b872dd.
    const SEL = "23b872dd";
    const strip = (hex) => {
      const h = hex.replace(/^0x/, "");
      if (h.length < 4) return h;
      const metaLen = parseInt(h.slice(-4), 16);
      return h.slice(0, h.length - 4 - metaLen * 2);
    };
    const names = (await hre.artifacts.getAllFullyQualifiedNames()).filter((n) => n.startsWith("contracts/app/"));
    let scanned = 0;
    const offenders = [];
    for (const fq of names) {
      const art = await hre.artifacts.readArtifact(fq);
      if (art.deployedBytecode.length <= 2) continue; // interfaces, libraries with no code
      scanned++;
      for (const [kind, code] of [["runtime", art.deployedBytecode], ["creation", art.bytecode]]) {
        if (strip(code).includes(SEL)) offenders.push(`${fq} (${kind})`);
      }
    }
    expect(offenders, "contracts containing the transferFrom selector").to.deep.equal([]);
    for (const must of ["KeelLedger", "DepositBox", "DepositBoxFactory", "WQOR", "KeelParams", "ClaimDesk"]) {
      expect(names.some((n) => n.endsWith(":" + must)), `${must} scanned`).to.equal(true);
    }
    expect(scanned).to.be.at.least(6);
    // positive control: the scanner does find the selector where it exists (any OpenZeppelin ERC-20)
    const erc20 = await hre.artifacts.readArtifact("KeelTestToken");
    expect(strip(erc20.deployedBytecode).includes(SEL)).to.equal(true);
    // and the ERC-20 approve selector (0x095ea7b3) is absent too: Keel code never grants an allowance
    for (const fq of names) {
      const art = await hre.artifacts.readArtifact(fq);
      if (art.deployedBytecode.length > 2) expect(strip(art.deployedBytecode).includes("095ea7b3"), `${fq} approve`).to.equal(false);
    }
  });
});
