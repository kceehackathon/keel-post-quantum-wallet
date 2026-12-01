"use strict";
// Design figures re-derived through the model's own rules (every state is reached through apply() unless marked
// "injected"). Each function returns plain numbers for the tests and the report.
const { Keel } = require("../keel");
const { WAD, RAY, BPS, mulDiv, toNum, fmt } = require("../math");
const W = require("../world");
const { u, P0 } = W;

// ---- 1. fUSD rates at U = 60% (design 1.1) ----------------------------------------------------------------------
// The design's state "U = 150,000 / 250,000" reached through the rules: cash 100,000 (Ada 10,000 + a looper's
// 90,000 of fUSD collateral) and 150,000 borrowed in place (D16: debt and supply rise, cash does not). Each borrow
// call must pass the U cap on projected cash, so the 150,000 is borrowed in three calls of 50,000.
function ratesU60() {
  const k = new Keel();
  const USD = k.addMarket("fUSD");
  W.account(k, "ada", { [USD]: u(10000) }, false);
  W.account(k, "looper", { [USD]: u(90000) }, false);
  k.do({ type: "setCollateral", account: "looper", by: "EQ", asset: USD, on: true });
  const one = k.apply({ type: "borrow", account: "looper", by: "EQ", asset: USD, amount: u(150000) });
  for (let i = 0; i < 3; i++) k.do({ type: "borrow", account: "looper", by: "EQ", asset: USD, amount: u(50000) });
  const r0 = k.rates(USD);
  const h0 = k.health("looper");
  for (let h = 0; h < 30 * 24; h++) { k.do({ type: "advance", seconds: 3600 }); k.accrue(USD); }
  const m = k.s.markets[USD];
  return { U: toNum(r0.U), borrowAPR: toNum(r0.rb), supplyAPR: toNum(r0.rs), looperHCf: Number(h0.hCfBps) / 1e4,
    singleCallRefusal: one.ok ? null : one.error,
    B30: Number(m.B) / 1e27, I30: Number(m.I) / 1e27, ada30: toNum(k.supplyOf("ada", USD)) };
}
// ---- 2. LP yield at 20,000 a day of volume on 90,000 a side (design 6.4) ---------------------------------------
// fUSD at U = 60% (looper as above, sized for the pool's 90,000 of supply); fETH borrowing as far as the rules allow
// (the volatile-debt ceiling caps fETH debt at 5% of the 30-fETH side = 1.5 fETH, so the design's fETH U = 10% is
// unreachable) or, with injectEthU10, the design's illustrative 8-of-80 fETH debt injected directly.
function lpYield({ days = 30, volumePerDay = 20000, injectEthU10 = false } = {}) {
  const w = W.designWorld({ savers: 0, warm: 3600 });
  const k = w.k, USD = w.USD, ETH = w.ETH, p = w.pETH;
  // every deposit first (each one adds cash), then the fUSD looper is sized so that U = 60%
  W.account(k, "ethsaver", { [ETH]: u(50) }, false); // fETH supply = 80 with the pool's 30
  W.account(k, "ethborrower", { [USD]: u(60000) }, false);
  W.account(k, "trader", { [USD]: u(20000), [ETH]: u(2) }, false);
  k.do({ type: "setCollateral", account: "ethborrower", by: "EQ", asset: USD, on: true });
  let ethBorrowed = 0n, ethRefusal = null;
  if (injectEthU10) { k.ledgerBorrow(ETH, "ethborrower", u(8)); ethBorrowed = u(8); }
  else {
    const r8 = k.apply({ type: "borrow", account: "ethborrower", by: "EQ", asset: ETH, amount: u(8) });
    ethRefusal = r8.ok ? null : r8.error;
    let lo = 0n, hi = u(8); // the most fETH debt the rules allow
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2n; const c = new Keel(k.cfg); c.s = structuredClone(k.s); if (c.apply({ type: "borrow", account: "ethborrower", by: "EQ", asset: ETH, amount: mid }).ok) lo = mid; else hi = mid; }
    if (lo > 0n) k.do({ type: "borrow", account: "ethborrower", by: "EQ", asset: ETH, amount: lo });
    ethBorrowed = lo;
  }
  const cash0 = k.s.markets[USD].cash, C = (cash0 * 3n) / 4n;
  W.account(k, "looper", { [USD]: C }, false);
  k.do({ type: "setCollateral", account: "looper", by: "EQ", asset: USD, on: true });
  let need = ((cash0 + C) * 3n) / 2n - mulDiv(k.s.markets[USD].D, k.s.markets[USD].B, RAY);
  while (need > 0n) { const amt = need < u(100000) ? need : u(100000); k.do({ type: "borrow", account: "looper", by: "EQ", asset: USD, amount: amt }); need -= amt; }
  const rU0 = k.rates(USD), rE0 = k.rates(ETH);
  const lpUnits = k.lpOf(p, "lp0"), px = k.spot(p);
  const v0 = k.lpValue(p, lpUnits, px);
  // twin without swaps: interest only
  const kB = new Keel(k.cfg); kB.s = structuredClone(k.s);
  // 20,000 a day: 10 buys of 1,000 fUSD, each followed by the sale that brings spot back to its start value
  const rounds = 10, gap = Math.floor(86400 / (2 * rounds)), size = u(volumePerDay / (2 * rounds));
  let vol = 0n;
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < rounds; i++) {
      k.do({ type: "swap", account: "trader", by: "EQ", pool: p, buyX: true, amountIn: size, minOut: 0n });
      vol += size;
      k.do({ type: "advance", seconds: gap }); k.do({ type: "poke", pool: p });
      const back = k.amountToPrice(p, px);
      const s = k.do({ type: "swap", account: "trader", by: "EQ", pool: p, buyX: false, amountIn: back.amountIn, minOut: 0n });
      vol += s.amountOut;
      k.do({ type: "advance", seconds: gap }); k.do({ type: "poke", pool: p });
      kB.do({ type: "advance", seconds: 2 * gap }); kB.do({ type: "poke", pool: p });
    }
    k.do({ type: "fold", pool: p }); kB.do({ type: "fold", pool: p });
  }
  // valued at the starting price: "before impermanent loss"
  const gainA = toNum(k.lpValue(p, lpUnits, px) - v0), gainB = toNum(kB.lpValue(p, lpUnits, px) - v0);
  const ann = 365 / days / toNum(v0);
  const volMeasured = toNum(vol) / days;
  const feeAPR = (gainA - gainB) * ann * (volumePerDay / volMeasured); // normalised to exactly volumePerDay
  const interestAPR = gainB * ann;
  const rU = k.rates(USD), rE = k.rates(ETH);
  return { totalAPR: feeAPR + interestAPR, feeAPR, interestAPR, volumePerDayMeasured: volMeasured,
    feeShareOfVolume: (gainA - gainB) / days / volMeasured,
    fusdU: toNum(rU0.U), fusdSupplyAPR: toNum(rU0.rs), ethU: toNum(rE0.U), ethSupplyAPR: toNum(rE0.rs),
    ethBorrowed: toNum(ethBorrowed), ethRefusal };
}
// ---- 3. Exit value of 2 fETH (design 1.1 / A5.6) -----------------------------------------------------------------
function exitValue2() {
  const w = W.designWorld();
  const k = w.k;
  W.account(k, "bola", { [w.ETH]: u(2) });
  k.do({ type: "setCollateral", account: "bola", by: "EQ", asset: w.ETH, on: true });
  const V = k.exitV(w.pETH, u(2), "bcoll");
  const maxBorrow = k.health("bola").canBorrowUsd;
  k.do({ type: "borrow", account: "bola", by: "EQ", asset: w.USD, amount: u(1500) });
  const H = k.health("bola");
  return { V: toNum(V), Vwei: V, maxBorrow: toNum(maxBorrow), hLt: Number(H.hLtBps) / 1e4, hCf: Number(H.hCfBps) / 1e4 };
}

// ---- 4. Main screen (design 6.2) ---------------------------------------------------------------------------------
// 6,000 fUSD savings, 1.5 fETH backing a 900 fUSD loan, a 2,000 pair position inside the 30 / 90,000 pool.
function mainScreen() {
  const w = W.designWorld({ poolX: "29.666666666666666667", poolU: 89000, warm: 3600 });
  const k = w.k, p = w.pETH;
  // savings after the in-place 900 borrow are 6,000: deposit 5,100 + 1,000 for the pair
  W.account(k, "user", { [w.USD]: u(6100), [w.ETH]: u("1.833333333333333333") });
  k.do({ type: "addLiquidity", account: "user", by: "EQ", pool: p, maxX: u("0.333333333333333333"), maxU: u(1000) });
  k.do({ type: "setCollateral", account: "user", by: "EQ", asset: w.ETH, on: true });
  W.runFor(k, 26 * 3600, 360); // kMin24 and k6h settle on the 30 / 90,000 depth (no debt yet, so no interest)
  k.do({ type: "startSession", account: "user", untilBlock: k.s.block + 17280 });
  k.do({ type: "borrow", account: "user", by: "EQ", asset: w.USD, amount: u(900) });
  const prices = { [w.ETH]: k.spot(p) };
  const H = k.health("user");
  const savings = k.supplyOf("user", w.USD);
  const lpVal = k.lpValue(p, k.lpOf(p, "user"), k.spot(p));
  const balance = W.netValue(k, "user", prices);
  const sale = k.exitV(p, u("1.5"), "liq");
  const swap = k.do({ type: "swap", account: "user", by: "E", pool: p, buyX: true, amountIn: u(300) });
  return { balance: fmt(balance, 18, 2), savingsLine: fmt(savings, 18, 2), lpLine: fmt(lpVal, 18, 2),
    saleValue: fmt(sale, 18, 2), health: fmt(H.hLtBps * 10n ** 14n, 18, 2), canBorrow: fmt(H.canBorrowUsd, 18, 2),
    swapOut: fmt(swap.amountOut, 18, 4), swapAnchorLoss: fmt(swap.anchorLossUsd, 18, 2), raw: { balance, sale, H, swap } };
}

// ---- 5. Stated maximum loss (A8.8) --------------------------------------------------------------------------------
function statedMaxLoss() {
  const w = W.designWorld({ allPools: true });
  const k = w.k;
  return { fUSD: toNum(k.statedMaxLoss(0)), ceilETH: toNum(k.ceilingUsd(w.ETH)), ceilBTC: toNum(k.ceilingUsd(w.BTC)),
    ceilQOR: toNum(k.ceilingUsd(w.QOR)), reserve: toNum(k.s.markets[0].reserve), wei: k.statedMaxLoss(0) };
}

module.exports = { ratesU60, lpYield, exitValue2, mainScreen, statedMaxLoss };
