"use strict";
// P02: ClearText (A7.3) and its JS mirror sdk/keel/cleartext.js, byte for byte.
const { expect } = require("chai");
const { ethers } = require("../../helpers");
const ct = require("../../../sdk/keel/cleartext");
const { Rng, U256 } = require("./rng");

const asText = (hex) => ct.toText(ethers.getBytes(hex));
const MAX = ct.MAX_TEXT_BYTES;

/** JS side of the harness's generic composer (same field kinds). */
function jsCompose(s) {
  const t = ct.begin(s.tag, s.chainId, s.app, s.account);
  for (const f of s.fields) {
    t.line(f.label);
    const v = BigInt(f.v);
    const a = "0x" + (v & ((1n << 160n) - 1n)).toString(16).padStart(40, "0");
    if (f.kind === 1) t.amount(v, f.dec, f.sym);
    else if (f.kind === 2) t.addr(a);
    else if (f.kind === 3) t.addrOrNone(a);
    else if (f.kind === 4) t.hash(v);
    else if (f.kind === 5) t.hashOrNone(v);
    else if (f.kind === 6) t.uint(v);
    else if (f.kind === 7) t.bool(v !== 0n);
  }
  return t.finish(s.nonce, s.deadline);
}
const jsTry = (f) => { try { return [true, f()]; } catch (e) { if (!(e instanceof ct.ClearTextError)) throw e; return [false, e.code]; } };

describe("P02 ClearText", function () {
  let H;
  before(async () => { H = await (await ethers.getContractFactory("ClearTextHarness")).deploy(); });

  it("cleartext.amount_table", async () => {
    const max = U256;
    const table = [
      [0n, 6, "fUSD", "0.00 fUSD"],
      [0n, 0, "X", "0.00 X"],
      [0n, 18, "fETH", "0.00 fETH"],
      [1n, 6, "fUSD", "0.000001 fUSD"],
      [1n, 18, "fETH", "0.000000000000000001 fETH"],
      [1n, 8, "fBTC", "0.00000001 fBTC"],
      [1n, 0, "T", "1.00 T"],
      [1n, 1, "T", "0.10 T"],
      [1n, 2, "T", "0.01 T"],
      [15n, 1, "T", "1.50 T"],
      [1250000000n, 6, "fUSD", "1250.00 fUSD"],
      [1250500000n, 6, "fUSD", "1250.50 fUSD"],
      [1250050000n, 6, "fUSD", "1250.05 fUSD"],
      [1234500n, 6, "fUSD", "1.2345 fUSD"],
      [99371000000000000n, 18, "fETH", "0.099371 fETH"],
      [123456789n, 8, "fBTC", "1.23456789 fBTC"],
      [100000000n, 8, "fBTC", "1.00 fBTC"],
      [10n ** 24n, 18, "fETH", "1000000.00 fETH"],
      [10n ** 18n + 1n, 18, "fETH", "1.000000000000000001 fETH"],
      [1000n, 0, "T", "1000.00 T"],
      [max, 0, "T", `${max}.00 T`],
      [max, 6, "fUSD", "115792089237316195423570985008687907853269984665640564039457584007913129.639935 fUSD"],
      [max, 18, "fETH", "115792089237316195423570985008687907853269984665640564039457.584007913129639935 fETH"],
      [max, 77, "T", "1.15792089237316195423570985008687907853269984665640564039457584007913129639935 T"],
      [max, 78, "T", "0.115792089237316195423570985008687907853269984665640564039457584007913129639935 T"],
      [max, 80, "T", "0.00115792089237316195423570985008687907853269984665640564039457584007913129639935 T"],
      [10n ** 77n, 77, "T", "1.00 T"],
      [1n, 255, "T", "0." + "0".repeat(254) + "1 T"],
    ];
    for (const [v, dec, sym, want] of table) {
      expect(ct.formatAmount(v, dec, sym), `js ${v}/${dec}`).to.equal(want);
      expect(asText(await H.amount(v, dec, sym)), `sol ${v}/${dec}`).to.equal(want);
    }
  });

  it("cleartext.eip55_spec_vectors", async () => {
    // EIP-55 test vectors (all caps, all lower, normal)
    const vectors = [
      "0x52908400098527886E0F7030069857D2E4169EE7", "0x8617E340B3D01FA5F11F306F4090FD50E238070D",
      "0xde709f2102306220921060314715629080e2fb77", "0x27b1fdb04752bbc536007a920d24acb045561c26",
      "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
      "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB", "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb",
    ];
    for (const v of vectors) {
      expect(ct.eip55(v.toLowerCase()), v).to.equal(v);
      expect(ct.eip55(v.toUpperCase().replace("0X", "0x")), v).to.equal(v);
      expect(asText(await H.addr(v)), v).to.equal(v);
    }
    const rng = new Rng("eip55");
    const addrs = Array.from({ length: 200 }, () => rng.address());
    const [ra] = await H.scalars(addrs, [], []);
    addrs.forEach((a, i) => {
      expect(asText(ra[i])).to.equal(ethers.getAddress(a));
      expect(ct.eip55(a)).to.equal(ethers.getAddress(a));
    });
  });

  it("cleartext.ascii_only_no_trailing_lf", async () => {
    const rng = new Rng("ascii");
    const specs = Array.from({ length: 60 }, () => randomSpec(rng));
    const [ok, out] = await H.composeMany(specs);
    let checked = 0;
    for (let i = 0; i < specs.length; i++) {
      if (!ok[i]) continue;
      const b = ethers.getBytes(out[i]);
      expect(b.findIndex((c) => !(c === 0x0a || (c >= 0x20 && c <= 0x7e))), "non-printable byte").to.equal(-1);
      expect(b[b.length - 1]).to.not.equal(0x0a);
      expect(b[0]).to.not.equal(0x0a);
      const lines = ct.toText(b).split("\n");
      expect(lines[0].startsWith("KEEL v1 ")).to.equal(true);
      expect(lines.at(-2)).to.match(/^Nonce \d+$/);
      expect(lines.at(-1)).to.match(/^Valid until block \d+$/);
      expect(b.length).to.be.at.most(MAX);
      checked++;
    }
    expect(checked).to.be.greaterThan(30);
    // symbols can never smuggle a line, a space or a non-ASCII byte into the text (both sides refuse)
    for (const sym of ["fUSD\nTo 0x00", "f USD", " fUSD", "", "x".repeat(33), "fUSD\x7f", "fé", "\t"]) {
      await expect(H.amount(1, 6, sym), JSON.stringify(sym)).to.be.revertedWithCustomError(H, "BadSymbol");
      expect(jsTry(() => ct.formatAmount(1n, 6, sym))).to.deep.equal([false, "BadSymbol"]);
    }
    expect(asText(await H.amount(1, 6, "x".repeat(32)))).to.equal("0.000001 " + "x".repeat(32));
    expect(asText(await H.yesNo(true))).to.equal("YES");
    expect(asText(await H.yesNo(false))).to.equal("NO");
    expect(await H.chainName(9800)).to.equal("QoreChain Diana");
    expect(await H.chainName(31337)).to.equal("Local test chain");
    for (const id of [9801, 1, 0]) {
      await expect(H.chainName(id)).to.be.revertedWithCustomError(H, "WrongChain");
      expect(jsTry(() => ct.chainName(id))).to.deep.equal([false, "WrongChain"]);
    }
  });

  it("cleartext.too_long_reverts", async () => {
    const base = { tag: "SEND", chainId: 31337, app: ethers.ZeroAddress, account: ethers.ZeroAddress, nonce: 0, deadline: 0 };
    const len0 = jsCompose({ ...base, fields: [{ kind: 0, label: "", v: 0, dec: 0, sym: "" }] }).length; // header + 1 empty line + footer
    for (const extra of [MAX - len0 - 1, MAX - len0, MAX - len0 + 1, MAX - len0 + 2, 1500]) {
      const spec = { ...base, fields: [{ kind: 0, label: "a".repeat(extra), v: 0, dec: 0, sym: "" }] };
      const total = len0 + extra;
      const js = jsTry(() => jsCompose(spec));
      const [ok, out] = await H.composeMany([spec]);
      if (total <= MAX) {
        expect(js[0], `js ${total}`).to.equal(true);
        expect(ok[0], `sol ${total}`).to.equal(true);
        expect(ethers.getBytes(out[0]).length).to.equal(total);
      } else {
        expect(js, `js ${total}`).to.deep.equal([false, "TextTooLong"]);
        await expect(H.compose(spec), `sol ${total}`).to.be.revertedWithCustomError(H, "TextTooLong");
      }
    }
    // an amount with 255 decimals near the end: the check is on the finished length, never on scratch space
    const near = MAX - len0 - 40;
    const spec = { ...base, fields: [{ kind: 0, label: "a".repeat(near), v: 0, dec: 0, sym: "" }, { kind: 1, label: "", v: U256, dec: 255, sym: "T" }] };
    const js = jsTry(() => jsCompose(spec));
    const [ok] = await H.composeMany([spec]);
    expect(js[0]).to.equal(ok[0]);
  });

  it("cleartext.parity_10000_random", async function () {
    this.timeout(0);
    const rng = new Rng("parity-10000");
    let n = 0, failed = 0;
    const bad = [];
    const check = (same, what) => { n++; if (!same) { failed++; if (bad.length < 5) bad.push(what); } };
    // 4,000 amounts over every decimals value 0-255 and edge amounts
    for (let b = 0; b < 16; b++) {
      const v = [], dec = [], sym = [];
      for (let i = 0; i < 250; i++) { v.push(rng.u256()); dec.push(i < 64 ? (b * 16 + i) % 256 : rng.decimals()); sym.push(randomSymbol(rng)); }
      const [ok, out] = await H.amounts(v, dec, sym);
      for (let i = 0; i < v.length; i++) {
        const js = jsTry(() => ct.formatAmount(v[i], dec[i], sym[i]));
        check(ok[i] === js[0] && (!js[0] || asText(out[i]) === js[1]), `amount ${v[i]} ${dec[i]} ${JSON.stringify(sym[i])}`);
      }
    }
    // 1,500 addresses, 1,000 hashes, 1,000 integers
    for (let b = 0; b < 5; b++) {
      const a = Array.from({ length: 300 }, () => rng.address());
      const hs = Array.from({ length: 200 }, () => (rng.int(5) === 0 ? ethers.ZeroHash : rng.hex(32)));
      const u = Array.from({ length: 200 }, () => rng.u256());
      const [ra, rh, ru] = await H.scalars(a, hs, u);
      a.forEach((x, i) => check(asText(ra[i]) === ct.eip55(x), `addr ${x}`));
      hs.forEach((x, i) => check(asText(rh[i]) === ct.hex32(x), `hash ${x}`));
      u.forEach((x, i) => check(asText(ru[i]) === ct.formatUint(x), `uint ${x}`));
    }
    // 2,500 full texts with random fields
    let composedOk = 0;
    for (let b = 0; b < 25; b++) {
      const specs = Array.from({ length: 100 }, () => randomSpec(rng));
      const [ok, out] = await H.composeMany(specs);
      specs.forEach((s, i) => {
        const js = jsTry(() => jsCompose(s));
        if (js[0]) composedOk++;
        check(ok[i] === js[0] && (!js[0] || out[i] === ethers.hexlify(js[1])), `spec ${b}/${i}`);
      });
    }
    expect(bad, `${failed} mismatches`).to.deep.equal([]);
    expect(n).to.equal(10_000);
    expect(composedOk, "most random texts are valid").to.be.greaterThan(1500);
  });
});

const LABELS = ["Amount ", "Token ", "To ", "Memo ", "Key ", "Safe account ", "Recovery sheet tip ", "Leaves Keel to an outside address", "Cancel held item ", "Use as collateral ", ""];
function randomSymbol(rng) {
  if (rng.int(20) === 0) return rng.pick(["", "a b", "x".repeat(33), "\n", "fUSD~", "!"]); // some invalid, some valid edges
  return rng.pick(["fUSD", "fETH", "fBTC", "WQOR", "T", "x".repeat(32), "A~!"]);
}
function randomSpec(rng) {
  const fields = Array.from({ length: rng.int(9) }, () => {
    const kind = rng.int(8);
    return { kind, label: rng.pick(LABELS), v: kind === 7 ? BigInt(rng.int(3)) : kind === 3 || kind === 5 ? (rng.int(3) === 0 ? 0n : rng.u256()) : rng.u256(), dec: rng.decimals(), sym: randomSymbol(rng) };
  });
  return {
    tag: rng.pick(["SEND", "WITHDRAW", "OPEN ACCOUNT", "CANCEL", "SET LIMITS"]),
    chainId: rng.int(4) === 0 ? 9800 : 31337,
    app: rng.address(), account: rng.address(), fields,
    nonce: rng.u256(), deadline: rng.int(4) === 0 ? (1n << 64n) - 1n : rng.big(64),
  };
}
