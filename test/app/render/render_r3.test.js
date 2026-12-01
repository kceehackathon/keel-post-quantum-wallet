"use strict";
// Phase R3 (M3) of KeelRender and sdk/keel/render.js: BORROW, COLLATERAL, LIQUIDATOR MODE (ARCHITECTURE 7.4, plus
// the plain risk lines P13 A3 adds: a BORROW text says the collateral can be sold if the account's health falls; a
// COLLATERAL ... YES text says the same of that collateral; a LIQUIDATOR MODE YES text says what the wallet key may
// then do). Added by P13 (A3), following the R2 tests. Golden files are hand-written. The real KeelRender on the
// real M3 system is exercised by test/app/accounts/a3.test.js (accounts.render_r3_equals_verified_bytes).
const fs = require("fs");
const path = require("path");
const { expect } = require("chai");
const { ethers, rpc, withMocks } = require("../../helpers");
const ct = require("../../../sdk/keel/cleartext");
const rj = require("../../../sdk/keel/render");
const F = require("./fixture");

const { ADDR, ASSETS, auth, encode, asText, jsRender } = F;
const GOLDEN = path.join(__dirname, "golden");
const DL = 10812500;
const POOLS = [1, 2, 3]; // pool id -> X asset (launch layout)

const SAMPLES = {
  BORROW: ["borrow", [0, 1_250_000_000n, auth(21, DL)]],
  COLLATERAL: ["setCollateral", [[1, false], true, auth(22, DL)]],
  COLLATERAL_POOL: ["setCollateral", [[1, true], false, auth(23, DL)]],
};
const withSig = (fn, args, sig) => { const a = args.slice(); const l = a.length - 1; a[l] = [a[l][0], a[l][1], sig]; return encode(fn, a); };

describe("P13 KeelRender R3", function () {
  this.timeout(0);
  withMocks();
  let S;
  before(async () => {
    const reg = await (await ethers.getContractFactory("P13RenderRegistry")).deploy();
    for (const a of ASSETS) await (await reg.list(a.token, a.symbol, a.decimals)).wait();
    const pools = await (await ethers.getContractFactory("P13RenderPools")).deploy();
    for (let p = 0; p < POOLS.length; p++) await (await pools.listPool(p, POOLS[p])).wait();
    await (await pools.listPool(5, 7)).wait(); // pool 5 -> asset 7 (unprintable symbol)
    await (await reg.setPools(pools.target)).wait();
    const local = await (await ethers.getContractFactory("KeelRender")).deploy(reg.target);
    const diana = await (await ethers.getContractFactory("KeelRenderChainHarness")).deploy(reg.target, 9800);
    const batch = await (await ethers.getContractFactory("RenderBatch")).deploy();
    const ctx = (chainId) => ({
      chainId,
      assetInfo: (id) => { const a = ASSETS[id]; if (!a) throw new rj.RenderError("UnknownAsset", `asset ${id}`); return a; },
      poolAsset: (p) => (p < POOLS.length ? POOLS[p] : p === 5 ? 7 : null),
    });
    S = { reg, pools, local, diana, batch, ctx };
  });

  for (const [tag, [fn, args]] of Object.entries(SAMPLES)) {
    it(`render.${tag}.golden`, async () => {
      const want = fs.readFileSync(path.join(GOLDEN, `${tag}.txt`));
      expect(want.includes(0x0d), "golden file has no CR").to.equal(false);
      expect(want[want.length - 1], "no trailing LF").to.not.equal(0x0a);
      const data = encode(fn, args);
      const sol = ethers.getBytes(await S.diana.render(ADDR.app, ADDR.account, data));
      expect(ct.toText(sol)).to.equal(want.toString("latin1"));
      expect(ethers.hexlify(rj.render(S.ctx(9800), ADDR.app, ADDR.account, data))).to.equal(ethers.hexlify(want));
      const loc = asText(await S.local.render(ADDR.app, ADDR.account, data));
      expect(loc).to.equal(want.toString("latin1").replace("Chain 9800 (QoreChain Diana)", "Chain 31337 (Local test chain)"));
    });
  }

  it("render.BORROW.states_asset_amount_and_sale_risk", async () => {
    for (const [asset, amount] of [[0, 1n], [1, 10n ** 18n + 1n], [2, 0n], [3, (1n << 256n) - 1n]]) {
      const l = asText(await S.local.render(ADDR.app, ADDR.account, encode("borrow", [asset, amount, auth(1, 1)]))).split("\n");
      const a = ASSETS[asset];
      expect(l[4], "exact amount and asset").to.equal(`Borrow ${ct.formatAmount(amount, a.decimals, a.symbol)}`);
      expect(l[5]).to.equal(`Token ${ethers.getAddress(a.token)}`);
      expect(l[6]).to.match(/collateral can be sold/);
    }
  });

  function randomCall(rng) {
    const fn = rng.pick(Object.keys(rj.SIGNATURES_R3));
    const a = auth(rng.u256(), rng.int(8) === 0 ? (1n << 64n) - 1n : rng.big(64), rng.hex(rng.pick([0, 0, 4627, 1])));
    const id = rng.int(10) === 0 ? rng.int(256) : rng.int(rng.int(4) === 0 ? 8 : 4);
    const amt = rng.int(5) === 0 ? rng.pick([0n, 1n, (1n << 256n) - 1n]) : rng.u256() >> BigInt(rng.int(255));
    let args;
    if (fn === "borrow") args = [id, amt, a];
    else if (fn === "setCollateral") args = [[id, rng.int(2) === 1], rng.int(2) === 1, a];
    else args = [rng.int(2) === 1, a];
    return { fn, app: rng.address(), account: rng.address(), data: encode(fn, args) };
  }

  it("render.R3.parity_100k", async () => {
    const full = process.env.RENDER_PARITY_FULL === "1";
    const N = Number(process.env.RENDER_PARITY_N ?? (full ? 100_000 : 6_000));
    const rng = new F.Rng("render-parity-r3");
    const bad = [];
    let ok = 0, refused = 0;
    for (let done = 0; done < N; done += 3000) {
      const calls = Array.from({ length: Math.min(3000, N - done) }, () => randomCall(rng));
      const useDiana = (done / 3000) % 2 === 1;
      const sol = await F.renderOnChain(S.batch, useDiana ? S.diana : S.local, calls);
      const ctx = S.ctx(useDiana ? 9800 : 31337);
      calls.forEach((c, i) => {
        const js = jsRender(ctx, c.app, c.account, c.data);
        const same = sol[i].ok === js[0] && (!js[0] || sol[i].text === ethers.hexlify(js[1]));
        if (!same && bad.length < 5) bad.push({ fn: c.fn, sol: sol[i], js: js[0] ? ct.toText(js[1]) : js[1] });
        if (js[0]) {
          ok++;
          const b = js[1];
          if (b.length > 1024 || b[b.length - 1] === 0x0a || b.some((x) => x !== 0x0a && (x < 0x20 || x > 0x7e))) bad.push({ fn: c.fn, grammar: true });
        } else refused++;
      });
    }
    console.log(`      render.R3.parity: ${N} calls (${ok} rendered, ${refused} refused by both)${full ? " [FULL]" : ""}`);
    expect(bad).to.deep.equal([]);
    expect(ok).to.be.greaterThan(N * 0.5);
    expect(refused).to.be.greaterThan(0);
  });

  it("render.R3.ignores_sig_bytes (ADV)", async () => {
    const rng = new F.Rng("sig-bytes-r3");
    for (const [tag, [fn, args]] of Object.entries(SAMPLES)) {
      const want = await S.local.render(ADDR.app, ADDR.account, withSig(fn, args, "0x"));
      for (const sig of [rng.hex(4627), rng.hex(1), rng.hex(10_000)]) {
        expect(await S.local.render(ADDR.app, ADDR.account, withSig(fn, args, sig)), tag).to.equal(want);
        expect(ethers.hexlify(rj.render(S.ctx(31337), ADDR.app, ADDR.account, withSig(fn, args, sig)))).to.equal(want);
      }
    }
  });

  it("render.R3.tags_unique_per_function (ADV)", async () => {
    const I = new ethers.Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);
    for (const [fn, sel] of Object.entries(rj.SELECTORS_R3)) expect(I.getFunction(fn).selector, fn).to.equal(sel);
    const expected = { borrow: "BORROW", setCollateral: "COLLATERAL" }; // LIQUIDATOR MODE was deleted (C2)
    const tags = {};
    for (const [fn, args] of Object.values(SAMPLES)) tags[fn] = asText(await S.local.render(ADDR.app, ADDR.account, encode(fn, args))).split("\n")[0].replace(/^KEEL v1 /, "");
    expect(tags).to.deep.equal(expected);
    expect(rj.TAGS_R3).to.deep.equal(expected);
    const all = [...Object.values(rj.TAGS), ...Object.values(rj.TAGS_R2), ...Object.values(expected)];
    for (const t of Object.values(expected)) expect(all.filter((x) => x === t), t).to.have.length(1);
    // the old LIQUIDATOR MODE selector has no text any more
    const old = new ethers.Interface(["function setLiquidatorMode(bool on, (uint256 nonce, uint64 deadlineBlock, bytes sig) a)"]);
    await expect(S.local.render(ADDR.app, ADDR.account, old.encodeFunctionData("setLiquidatorMode", [true, [1n, 1n, "0x"]]))).to.be.reverted;
    const c1 = await S.local.render(ADDR.app, ADDR.account, encode("setCollateral", [[1, false], true, auth(1, 1)]));
    const c2 = await S.local.render(ADDR.app, ADDR.account, encode("setCollateral", [[0, true], true, auth(1, 1)]));
    expect(asText(c1).split("\n")[4]).to.equal("Collateral fETH");
    expect(asText(c2).split("\n")[4]).to.equal("Collateral fETH/fUSD pool units"); // pool 0 is fETH's
  });

  it("render.R3.no_state_dependence", async () => {
    const datas = Object.values(SAMPLES).map(([fn, args]) => encode(fn, args));
    const before = [];
    for (const d of datas) before.push(await S.diana.render(ADDR.app, ADDR.account, d));
    const b0 = await ethers.provider.getBlockNumber();
    await rpc("hardhat_mine", ["0x3e8"]);
    await rpc("evm_increaseTime", [86400 * 30]);
    await rpc("evm_mine");
    await (await S.pools.setCurve(987654321n)).wait();
    await (await S.reg.poke()).wait();
    for (let i = 0; i < datas.length; i++) expect(await S.diana.render(ADDR.app, ADDR.account, datas[i])).to.equal(before[i]);
    for (let i = 0; i < datas.length; i++) expect(await S.diana.render(ADDR.app, ADDR.account, datas[i], { blockTag: b0 })).to.equal(before[i]);
  });

  it("render.R3.dirty_calldata_refused (ADV)", async () => {
    const r = S.local;
    const word = (i) => 4 + 32 * i;
    const dirty = (fn, args, i, v) => { const b = ethers.getBytes(encode(fn, args)); b.set(ethers.getBytes(ethers.toBeHex(v, 32)), word(i)); return ethers.hexlify(b); };
    const cases = [
      dirty("borrow", SAMPLES.BORROW[1], 0, 256n), // asset > uint8
      dirty("setCollateral", SAMPLES.COLLATERAL[1], 0, 1n << 200n), // id > uint8
      dirty("setCollateral", SAMPLES.COLLATERAL[1], 1, 2n), // isPool = 2
      dirty("setCollateral", SAMPLES.COLLATERAL[1], 2, 2n), // on = 2
      encode("borrow", SAMPLES.BORROW[1]).slice(0, 10 + 64 * 2), // truncated head
    ];
    for (const data of cases) {
      await expect(r.render(ADDR.app, ADDR.account, data), data.slice(0, 80)).to.be.revertedWithCustomError(r, "BadCalldata");
      expect(jsRender(S.ctx(31337), ADDR.app, ADDR.account, data)).to.deep.equal([false, "BadCalldata"]);
    }
  });

  it("render.R3.unknown_asset_pool_or_bad_symbol_refused", async () => {
    const r = S.local;
    for (const data of [
      encode("borrow", [9, 1n, auth(1, 1)]), // unlisted asset
      encode("borrow", [7, 1n, auth(1, 1)]), // unprintable symbol
      encode("setCollateral", [[9, false], true, auth(1, 1)]),
      encode("setCollateral", [[4, true], true, auth(1, 1)]), // pool not listed
      encode("setCollateral", [[5, true], false, auth(1, 1)]), // pool of an unprintable symbol
    ]) {
      await expect(r.render(ADDR.app, ADDR.account, data)).to.be.reverted;
      expect(jsRender(S.ctx(31337), ADDR.app, ADDR.account, data)[0]).to.equal(false);
    }
  });
});
