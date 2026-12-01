"use strict";
// Phase R2 (M2) of KeelRender and sdk/keel/render.js: SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL
// (ARCHITECTURE 7.4). Added by P13 (A2), following the R1 tests. Golden files are hand-written from A7.4.
// The renderer reads the pool's X asset from the KeelPools that KeelLedger was wired with (KeelLedger.pools()),
// whose pool -> asset mapping is fixed at listing; these tests use a registry + pools stand-in
// (contracts/test/keel/p13/P13RenderMocks.sol). The real KeelRender on the real M2 system is exercised by
// test/app/accounts/swap.test.js (accounts.render_r2_equals_verified_bytes).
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
// pool id -> X asset (launch layout): 0 fETH, 1 fBTC, 2 WQOR
const POOLS = [1, 2, 3];

const SAMPLES = {
  SWAP: ["swap", [0, true, 1_250_500_000n, 400_000_000_000_000_000n, auth(11, DL)]],
  ADD_LIQUIDITY: ["addLiquidity", [0, 2_000_000_000_000_000_000n, 6_000_000_000n, 109_544_511_501n, auth(12, DL)]],
  REMOVE_LIQUIDITY: ["removeLiquidity", [1, 5_000_000n, 1n, 0n, auth(13, DL)]],
  ZAP_INTO_POOL: ["zapIn", [0, false, 3_000_000_000n, 1n, auth(14, DL)]],
};
const withSig = (fn, args, sig) => { const a = args.slice(); const l = a.length - 1; a[l] = [a[l][0], a[l][1], sig]; return encode(fn, a); };

describe("P13 KeelRender R2", function () {
  this.timeout(0);
  withMocks();
  let S;
  before(async () => {
    const reg = await (await ethers.getContractFactory("P13RenderRegistry")).deploy();
    for (const a of ASSETS) await (await reg.list(a.token, a.symbol, a.decimals)).wait();
    const pools = await (await ethers.getContractFactory("P13RenderPools")).deploy();
    for (let p = 0; p < POOLS.length; p++) await (await pools.listPool(p, POOLS[p])).wait();
    await (await pools.listPool(5, 7)).wait(); // pool 5 -> asset 7, whose symbol the renderer must refuse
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

  function randomCall(rng) {
    const fn = rng.pick(Object.keys(rj.SIGNATURES_R2));
    const a = auth(rng.u256(), rng.int(8) === 0 ? (1n << 64n) - 1n : rng.big(64), rng.hex(rng.pick([0, 0, 4627, 1])));
    const pool = rng.int(10) === 0 ? rng.int(256) : rng.int(rng.int(4) === 0 ? 6 : 3);
    const amt = () => (rng.int(5) === 0 ? rng.pick([0n, 1n, (1n << 256n) - 1n]) : rng.u256() >> BigInt(rng.int(255)));
    let args;
    if (fn === "swap" || fn === "zapIn") args = [pool, rng.int(2) === 1, amt(), amt(), a];
    else args = [pool, amt(), amt(), amt(), a];
    return { fn, app: rng.address(), account: rng.address(), data: encode(fn, args) };
  }

  it("render.R2.parity_100k", async () => {
    const full = process.env.RENDER_PARITY_FULL === "1";
    const N = Number(process.env.RENDER_PARITY_N ?? (full ? 100_000 : 6_000));
    const rng = new F.Rng("render-parity-r2");
    const bad = [];
    let ok = 0, refused = 0;
    for (let done = 0; done < N; done += 3000) {
      const calls = Array.from({ length: Math.min(3000, N - done) }, () => randomCall(rng));
      const useDiana = (done / 3000) % 2 === 1;
      const sol = await F.renderOnChain(S.batch, useDiana ? S.diana : S.local, calls);
      const ctx = S.ctx(useDiana ? 9800 : 31337);
      calls.forEach((c, i) => {
        const js = jsRender(ctx, c.app, c.account, c.data);
        if (!js[0] && js[1] === undefined) throw new Error("js threw unexpectedly");
        const same = sol[i].ok === js[0] && (!js[0] || sol[i].text === ethers.hexlify(js[1]));
        if (!same && bad.length < 5) bad.push({ fn: c.fn, sol: sol[i], js: js[0] ? ct.toText(js[1]) : js[1] });
        if (js[0]) {
          ok++;
          const b = js[1];
          if (b.length > 1024 || b[b.length - 1] === 0x0a || b.some((x) => x !== 0x0a && (x < 0x20 || x > 0x7e))) bad.push({ fn: c.fn, grammar: true });
        } else refused++;
      });
    }
    console.log(`      render.R2.parity: ${N} calls (${ok} rendered, ${refused} refused by both)${full ? " [FULL]" : ""}`);
    expect(bad).to.deep.equal([]);
    expect(ok).to.be.greaterThan(N * 0.5);
    expect(refused).to.be.greaterThan(0);
  });

  it("render.R2.ignores_sig_bytes (ADV)", async () => {
    const rng = new F.Rng("sig-bytes-r2");
    for (const [tag, [fn, args]] of Object.entries(SAMPLES)) {
      const want = await S.local.render(ADDR.app, ADDR.account, withSig(fn, args, "0x"));
      for (const sig of [rng.hex(4627), rng.hex(1), rng.hex(10_000)]) {
        expect(await S.local.render(ADDR.app, ADDR.account, withSig(fn, args, sig)), tag).to.equal(want);
        expect(ethers.hexlify(rj.render(S.ctx(31337), ADDR.app, ADDR.account, withSig(fn, args, sig)))).to.equal(want);
      }
    }
  });

  it("render.R2.tags_unique_per_function (ADV)", async () => {
    const I = new ethers.Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);
    for (const [fn, sel] of Object.entries(rj.SELECTORS_R2)) expect(I.getFunction(fn).selector, fn).to.equal(sel);
    const expected = { swap: "SWAP", addLiquidity: "ADD LIQUIDITY", removeLiquidity: "REMOVE LIQUIDITY", zapIn: "ZAP INTO POOL" };
    const tags = {};
    for (const [fn, args] of Object.values(SAMPLES)) tags[fn] = asText(await S.local.render(ADDR.app, ADDR.account, encode(fn, args))).split("\n")[0].replace(/^KEEL v1 /, "");
    expect(tags).to.deep.equal(expected);
    expect(rj.TAGS_R2).to.deep.equal(expected);
    // no R2 tag repeats an R1 tag, and none repeats another R2 tag
    const all = [...Object.values(rj.TAGS), ...Object.values(expected)];
    expect(new Set(Object.values(expected)).size).to.equal(4);
    for (const t of Object.values(expected)) expect(all.filter((x) => x === t), t).to.have.length(1);
    // the same amounts and pool under another R2 selector give a different text
    const a = await S.local.render(ADDR.app, ADDR.account, encode("swap", [0, true, 5n, 7n, auth(1, 1)]));
    const z = await S.local.render(ADDR.app, ADDR.account, encode("zapIn", [0, false, 5n, 7n, auth(1, 1)]));
    expect(a).to.not.equal(z);
  });

  it("render.R2.amount_never_rounded_fuzz (ADV)", async () => {
    const rng = new F.Rng("never-rounded-r2");
    const calls = [];
    for (let i = 0; i < 800; i++) {
      const pool = rng.int(3);
      const fn = rng.pick(["swap", "addLiquidity", "removeLiquidity", "zapIn"]);
      const v = [rng.u256() >> BigInt(rng.int(200)), rng.u256() >> BigInt(rng.int(200)), rng.u256() >> BigInt(rng.int(200))];
      const dir = rng.int(2) === 1;
      const args = fn === "swap" || fn === "zapIn" ? [pool, dir, v[0], v[1], auth(1, 1)] : [pool, v[0], v[1], v[2], auth(1, 1)];
      calls.push({ fn, pool, dir, v, data: encode(fn, args), app: ADDR.app, account: ADDR.account });
    }
    const sol = await F.renderOnChain(S.batch, S.local, calls);
    const parse = (s, dec) => {
      const m = s.match(/^(0|[1-9]\d*)\.(\d{2,}) (\S+)$/);
      if (!m) return null;
      const [, ip, fp] = m;
      if (fp.length > Math.max(dec, 2) || (fp.length > 2 && fp.endsWith("0"))) return null;
      if (fp.length > dec && /[1-9]/.test(fp.slice(dec))) return null;
      return BigInt(ip) * 10n ** BigInt(dec) + BigInt((fp.slice(0, dec) || "0").padEnd(dec, "0") || "0");
    };
    const bad = [];
    const amt = (line, label, asset, want) => {
      const a = ASSETS[asset];
      if (!line.startsWith(label) || !line.endsWith(" " + a.symbol)) bad.push(line);
      else if (parse(line.slice(label.length), a.decimals) !== want) bad.push(`${line} != ${want}`);
    };
    calls.forEach((c, i) => {
      if (!sol[i].ok) { bad.push(`${c.fn} refused`); return; }
      const l = asText(sol[i].text).split("\n");
      const x = POOLS[c.pool];
      // line 5 names the pool's token (FORMAL_SAFETY C5); the amounts follow
      if (l[5] !== `Pool token ${ethers.getAddress(ASSETS[x].token.toLowerCase())}`) bad.push(l[5]);
      if (c.fn === "swap") { amt(l[6], "Pay ", c.dir ? 0 : x, c.v[0]); amt(l[7], "Receive at least ", c.dir ? x : 0, c.v[1]); }
      if (c.fn === "zapIn") { amt(l[6], "Pay ", c.dir ? x : 0, c.v[0]); if (l[7] !== `Receive at least ${c.v[1]} pool units`) bad.push(l[7]); }
      if (c.fn === "addLiquidity") { amt(l[6], "Add at most ", x, c.v[0]); amt(l[7], "Add at most ", 0, c.v[1]); if (l[8] !== `Receive at least ${c.v[2]} pool units`) bad.push(l[8]); }
      if (c.fn === "removeLiquidity") { if (l[6] !== `Remove ${c.v[0]} pool units`) bad.push(l[6]); amt(l[7], "Receive at least ", x, c.v[1]); amt(l[8], "Receive at least ", 0, c.v[2]); }
    });
    expect(bad.slice(0, 5)).to.deep.equal([]);
  });

  it("render.R2.no_state_dependence", async () => {
    const datas = Object.values(SAMPLES).map(([fn, args]) => encode(fn, args));
    const before = [];
    for (const d of datas) before.push(await S.diana.render(ADDR.app, ADDR.account, d));
    const b0 = await ethers.provider.getBlockNumber();
    await rpc("hardhat_mine", ["0x3e8"]);
    await rpc("evm_increaseTime", [86400 * 30]);
    await rpc("evm_mine");
    // pool state (curve, LP total) and unrelated ledger state change; the pool -> asset mapping cannot
    await (await S.pools.setCurve(123456789n)).wait();
    await (await S.reg.poke()).wait();
    await (await S.reg.list(ADDR.to, "NEW", 3)).wait();
    for (let i = 0; i < datas.length; i++) expect(await S.diana.render(ADDR.app, ADDR.account, datas[i])).to.equal(before[i]);
    for (let i = 0; i < datas.length; i++) expect(await S.diana.render(ADDR.app, ADDR.account, datas[i], { blockTag: b0 })).to.equal(before[i]);
  });

  it("render.R2.dirty_calldata_refused (ADV)", async () => {
    const r = S.local;
    const word = (i) => 4 + 32 * i;
    const dirty = (fn, args, i, v) => { const b = ethers.getBytes(encode(fn, args)); b.set(ethers.getBytes(ethers.toBeHex(v, 32)), word(i)); return ethers.hexlify(b); };
    const cases = [
      dirty("swap", SAMPLES.SWAP[1], 1, 2n), // bool = 2
      dirty("zapIn", SAMPLES.ZAP_INTO_POOL[1], 1, 1n << 255n),
      dirty("swap", SAMPLES.SWAP[1], 0, 256n), // pool id > uint8
      dirty("addLiquidity", SAMPLES.ADD_LIQUIDITY[1], 0, 1n << 8n),
      encode("removeLiquidity", SAMPLES.REMOVE_LIQUIDITY[1]).slice(0, 10 + 64 * 3), // truncated head
    ];
    for (const data of cases) {
      await expect(r.render(ADDR.app, ADDR.account, data), data.slice(0, 80)).to.be.revertedWithCustomError(r, "BadCalldata");
      expect(jsRender(S.ctx(31337), ADDR.app, ADDR.account, data)).to.deep.equal([false, "BadCalldata"]);
    }
  });

  it("render.R2.unknown_pool_or_bad_symbol_refused", async () => {
    const r = S.local;
    const p4 = encode("swap", [4, true, 1n, 1n, auth(1, 1)]); // not listed
    await expect(r.render(ADDR.app, ADDR.account, p4)).to.be.reverted;
    expect(jsRender(S.ctx(31337), ADDR.app, ADDR.account, p4)[0]).to.equal(false);
    const p5 = encode("swap", [5, false, 1n, 1n, auth(1, 1)]); // listed, but its asset's symbol cannot be printed
    await expect(r.render(ADDR.app, ADDR.account, p5)).to.be.reverted;
    expect(jsRender(S.ctx(31337), ADDR.app, ADDR.account, p5)[0]).to.equal(false);
  });
});
