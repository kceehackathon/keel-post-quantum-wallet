"use strict";
// Swaps and liquidity (M2): exact JS mirrors of KeelPools' maths and of KeelPolicy's swap buckets, so the app can say
// BEFORE a transaction what the contract will answer: the output, the fee, the counted notional and loss, and whether
// the wallet key's everyday guards (or the Approver's limits) would refuse it, and why.
//
// What is mirrored (contracts/app/KeelPools.sol, lib/OracleLib.sol, lib/FixedPointMath.sol, KeelPolicy.recordSwap,
// KeelAccountsExt): the EVERYDAY / STRONG pre-trade guards (warm-up, the 0.5% band around pO, the 2% /
// 10% depth caps), the settlement in ledger shares (fee, protocol fee, rounding against the actor), the fill rule
// (99% of the 24 h anchor output), the fee-inclusive anchor loss, the notional (fUSD leg for a buy, max(out, X x pHi)
// for a sell), the liquidity guards and LP unit maths (fold, mint, burn), the impermanent loss at the anchors, the zap
// (swap half at STRONG rules, then add) and the policy buckets (eSwap 3, eLoss 4, qStranger 6).
//
// Inputs come only from views: KeelPools.pool / oracle / oracleExt, KeelParams.poolParams,
// KeelLedger.toAmount(asset, RAY^2) / supplyOf, KeelPolicy.allowancesOf, KeelAccounts' session views, all read at ONE
// block tag (default "pending": the block the transaction would land in, so time-dependent oracle values match).
// Exactness: the speed-limited price pO is exact (ln pO from oracleExt, expWad ported bit for bit); the 24-hour and
// 7-day anchors are exact (their tick is recovered from the Wad view and re-expanded); the all-time peak and floor are
// known only to the Wad view's precision (an absolute 1e-18 of real price), so they are taken at the conservative end
// (peak rounded up, floor rounded down): a loss computed against them can be at most a few base units high, never low.
// Browser-safe CommonJS.
const { Interface, getAddress } = require("ethers");
const { ABI } = require("./abi");
const rj = require("./render");

// ------------------------------------------------------------------ constants (KeelConstants, OracleLib)
const BPS = 10_000n, WAD = 10n ** 18n, E36 = 10n ** 36n, RAY = 10n ** 27n, RAY2 = RAY * RAY;
const TICK = 10n ** 14n;
const LN_1E18 = 41_446_531_673_892_822_312n;
const MAX_RESERVE = 2n ** 112n;
const MIN_P36 = 10n ** 22n, MAX_P36 = 10n ** 56n;
const K = Object.freeze({
  E_BAND_BPS: 50n, E_FILL_BPS: 9_900n, E_MAX_DEPTH_BPS: 200n, E_LP_BAND_BPS: 100n, E_LOSS_OF_SWAP_BPS: 200n,
  Q_MAX_DEPTH_BPS: 1_000n, Q_STRANGER_PER_DAY_FUSD: 1_000n, MONTH_MULTIPLIER: 5n, TWAP_WINDOW: 1_800n, MIN_LP_BURN: 1_000n,
});
const MODE = Object.freeze({ EVERYDAY: 0, STRONG: 1, LIQUIDATION: 2, AGENT: 3 });
const BUCKET = Object.freeze({ eSwap: 3, eLoss: 4, qStranger: 6 });

// ------------------------------------------------------------------ ABIs
const OPT = (name) => ABI[name] ?? [];
const POOLS_ABI = Object.freeze([
  ...require("./abi/IKeelPools.json").abi,
  "function oracleExt(uint8 p) view returns (tuple(uint256 low7dWad, uint256 high7dWad, uint256 kMin7d, uint256 peakWad, uint256 floorWad, uint256 pHiWad, uint256 pLoWad, int256 lnPO, uint256 bornAt, uint256 lastTs) e)",
]);
const poolsIface = new Interface(POOLS_ABI);
const paramsIface = new Interface(OPT("IKeelParams"));
const ledgerIface = new Interface(OPT("IKeelLedger"));
const policyIface = new Interface(OPT("IKeelPolicy"));
const accountsIface = new Interface(OPT("IKeelAccounts"));

// ------------------------------------------------------------------ exact integer maths
const mulDiv = (x, y, d) => { if (d === 0n) throw new RangeError("mulDiv by 0"); return (x * y) / d; };
const mulDivUp = (x, y, d) => { if (d === 0n) throw new RangeError("mulDiv by 0"); const p = x * y; return p === 0n ? 0n : (p - 1n) / d + 1n; };
function sqrt(n) {
  if (n < 0n) throw new RangeError("sqrt of negative");
  if (n < 2n) return n;
  // Newton from a power of two above the root: strictly decreasing to floor(sqrt(n))
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) { const y = (x + n / x) >> 1n; if (y >= x) return x; x = y; }
}
const sqrtUp = (v) => { const r = sqrt(v); return r * r < v ? r + 1n : r; };
const min = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
const max = (...xs) => xs.reduce((a, b) => (b > a ? b : a));

/** FixedPointMath.expWad (Solady v0.1.26), bit for bit: int256 semantics (truncating division, arithmetic shifts). */
function expWad(x) {
  x = BigInt(x);
  if (x <= -41446531673892822313n) return 0n;
  if (x >= 135305999368893231589n) throw new RangeError("ExpOverflow");
  x = (x << 78n) / 5n ** 18n;
  const k = ((x << 96n) / 54916777467707473351141471128n + 2n ** 95n) >> 96n;
  x = x - k * 54916777467707473351141471128n;
  let y = x + 1346386616545796478920950773328n;
  y = ((y * x) >> 96n) + 57155421227552351082224309758442n;
  let p = y + x - 94201549194550492254356042504812n;
  p = ((p * y) >> 96n) + 28719021644029726153956944680412240n;
  p = p * x + (4385272521454847904659076985693276n << 96n);
  let q = x - 2855989394907223263936484059900n;
  q = ((q * x) >> 96n) + 50020603652535783019961831881945n;
  q = ((q * x) >> 96n) - 533845033583426703283633433725380n;
  q = ((q * x) >> 96n) + 3604857256930695427073651918091429n;
  q = ((q * x) >> 96n) - 14423608567350463180887372962807573n;
  q = ((q * x) >> 96n) + 26449188498355588339934803723976023n;
  const r = p / q;
  return (r * 3822833074963236453042738258902158003155416615667n) >> (195n - k);
}
/** OracleLib.p36: real price e^ln scaled by 1e36. */
const p36 = (ln) => expWad(BigInt(ln) + LN_1E18);

/**
 * The bucket tick T of a 24 h / 7-day anchor from its Wad view: low = p36(T*TICK - 2) / 1e18, high = p36(T*TICK + 2) /
 * 1e18 (floor). Returns the exact P36 value the contract uses, or null when no tick reproduces the view.
 */
function anchorFromWad(wad, side) {
  wad = BigInt(wad);
  if (wad === 0n) return null;
  const off = side === "low" ? -2n : 2n;
  const t0 = Math.floor(Math.log(Number(wad) / 1e18) * 1e4);
  const hits = [];
  for (let d = -4; d <= 4; d++) {
    const T = BigInt(t0 + d);
    const v = p36(T * TICK + off);
    if (v / WAD === wad) hits.push(v);
  }
  if (!hits.length) return null;
  return side === "low" ? min(...hits) : max(...hits);
}

// ------------------------------------------------------------------ refusal words (a quote's reasons)
/** code -> plain words, for the quote's own reasons (the same events the contract refuses with). */
const WHY = Object.freeze({
  NotOpen: "This account isn't open.",
  AccountFrozen: "Your account is frozen.",
  NoSession: "You're logged out, so the wallet key can't swap. Log in from this browser first.",
  NoLiquidity: "This pool has no liquidity yet.",
  BadAmount: "The amount must be above zero.",
  WarmUp: "This pool is less than 30 minutes old: Keel's slow price isn't settled yet, so the wallet key waits. Your Approver can swap now.",
  Band: "The pool's price is more than 0.5% away from Keel's slow price (it moved quickly). Everyday swaps wait for it to settle; your Approver can swap now.",
  TooDeepE: "This is more than 2% of the pool's depth on that side, the most the wallet key may swap at once. Swap less, or use your Approver (up to 10%).",
  TooDeepQ: "This is more than 10% of the pool's depth on that side, the most any single swap may be. Split it.",
  InsufficientBalance: "Your balance of that token is lower than this amount.",
  OutOfBounds: "This would push the pool outside its supported range.",
  Fill: "You would receive less than 99% of what the 24-hour reference price gives, so the wallet key may not do it (the price moved against you today, or this swap moves it too much). Swap less, or use your Approver.",
  InsufficientOutput: "You would receive less than the minimum you set.",
  eSwap: "More than the wallet key may still swap today (or in 30 days). Use your Approver, or wait.",
  eLoss: "Today's swaps would lose more than the wallet key's small daily loss allowance (fees included), counted against the 24-hour reference price. Use your Approver, or swap less.",
  qStranger: "This is large relative to how far the price is from its record; split it across days.",
  PhoneKeyRequired: "Adding liquidity needs your Approver: the wallet key alone can never add.",
  LpBand: "The pool's price is outside its 24-hour range or more than 0.5% from Keel's slow price, so adding waits.",
  ZapImpact: "A zap swaps half of what you put in first. This one is large enough to move the pool's price more than 0.5% by itself (roughly above 0.25% of the pool's depth), so it is refused. Zap less, or split it.",
});
const reason = (code, which, extra = {}) => ({ code, which, plain: WHY[which] ?? WHY[code] ?? code, ...extra });

// ------------------------------------------------------------------ prices of one pool (as after this block's poke)
/**
 * Px of KeelPools._px from a pool state read at one block (`st`), P36 (1e36) units. `exact` is false only for the
 * all-time peak and floor, which are taken at the conservative end of the Wad view's precision.
 */
function pricesOf(st) {
  const { x, y, ov, ext } = st;
  const s36 = x !== 0n && y !== 0n ? mulDiv(y, E36, x) : 0n;
  if (s36 === 0n || ov.pOWad === 0n) return { s36, pO36: 0n, low36: 0n, high36: 0n, loS: 0n, hiS: 0n, pHi: s36, low7: 0n, high7: 0n, exact: false };
  const pO36 = p36(ext.lnPO);
  const low36 = anchorFromWad(ov.low24Wad, "low");
  const high36 = anchorFromWad(ov.high24Wad, "high");
  const low7 = anchorFromWad(ext.low7dWad, "low");
  const high7 = anchorFromWad(ext.high7dWad, "high");
  // peak / floor: exact when they are the current pO (same Wad); otherwise the conservative end of the Wad bucket
  const peak36 = pO36 / WAD === ext.peakWad ? pO36 : ext.peakWad * WAD + (WAD - 1n);
  const floor36 = pO36 / WAD === ext.floorWad ? pO36 : ext.floorWad * WAD;
  const exact = low36 !== null && high36 !== null && low7 !== null && high7 !== null;
  const L = low36 ?? ov.low24Wad * WAD, H = high36 ?? ov.high24Wad * WAD + (WAD - 1n);
  const H7 = high7 ?? ext.high7dWad * WAD + (WAD - 1n);
  const loS = floor36 < L ? floor36 : L;
  const hiS = peak36 > H ? peak36 : H;
  const pHi = max(s36, hiS, H7);
  return { s36, pO36, low36: L, high36: H, loS, hiS, pHi, low7: low7 ?? ext.low7dWad * WAD, high7: H7, peak36, floor36, exact };
}

// ------------------------------------------------------------------ swap
/**
 * The outcome of KeelPools.swap + KeelPolicy.recordSwap for one mode, from a state `st` (readPoolState). Pure.
 * @param {object} st pool state (readPoolState)
 * @param {{buyX: boolean, amountIn: bigint, minOut?: bigint, mode: "EVERYDAY"|"STRONG"}} t
 * @returns {{ok: boolean, refusal: object|null, reasons: object[], amountOut: bigint, inEff: bigint, fee: bigint,
 *   protocolFee: bigint, anchorLossUsd: bigint, notionalUsd: bigint, fillAnchor: bigint, after: object|null}}
 */
function swapOutcome(st, t) {
  const buyX = !!t.buyX;
  const amountIn = BigInt(t.amountIn);
  const minOut = BigInt(t.minOut ?? 0n);
  const strong = t.mode === "STRONG";
  const reasons = [];
  const out = { ok: false, refusal: null, reasons, amountOut: 0n, inEff: 0n, fee: 0n, protocolFee: 0n, anchorLossUsd: 0n, notionalUsd: 0n, fillAnchor: 0n, after: null, px: null };
  const done = () => { out.refusal = reasons[0] ?? null; out.ok = reasons.length === 0; return out; };
  if (!st.listed || st.L === 0n || st.x === 0n || st.y === 0n) { reasons.push(reason("NoLiquidity", "NoLiquidity")); return done(); }
  if (amountIn === 0n || amountIn > MAX_RESERVE) { reasons.push(reason("BadAmount", "BadAmount")); return done(); }
  const px = pricesOf(st);
  out.px = px;
  const rIn = buyX ? st.y : st.x, rOut = buyX ? st.x : st.y;
  // pre-trade guards (KeelPools._prepare); the contract stops at the first, the quote lists them all
  if (!strong) {
    if (st.now < st.ext.bornAt + K.TWAP_WINDOW) reasons.push(reason("PriceProtection", "WarmUp"));
    const d = px.s36 > px.pO36 ? px.s36 - px.pO36 : px.pO36 - px.s36;
    if (d * BPS > px.pO36 * K.E_BAND_BPS) reasons.push(reason("PriceProtection", "Band"));
    if (amountIn * BPS > rIn * K.E_MAX_DEPTH_BPS) reasons.push(reason("TooDeep", "TooDeepE"));
  } else if (amountIn * BPS > rIn * K.Q_MAX_DEPTH_BPS) {
    reasons.push(reason("TooDeep", "TooDeepQ"));
  }
  // settlement (KeelPools._settle): shares in rounded up, out rounded down
  const fee = BigInt(st.params.feeBps), protoBps = BigInt(st.params.protocolFeeBps);
  const inEff = (amountIn * (BPS - fee)) / BPS;
  const proto = (amountIn * protoBps) / BPS;
  const toPool = amountIn - proto;
  const ilfIn = buyX ? st.ilfU : st.ilfX, ilfOut = buyX ? st.ilfX : st.ilfU;
  const dOut = mulDiv(rOut, inEff, rIn + inEff);
  const sIn = mulDivUp(toPool, RAY2, ilfIn);
  const sProto = proto === 0n ? 0n : mulDivUp(proto, RAY2, ilfIn);
  const sOut = mulDiv(dOut, RAY2, ilfOut);
  const amountOut = mulDiv(sOut, ilfOut, RAY2);
  out.amountOut = amountOut; out.inEff = inEff; out.fee = amountIn - inEff; out.protocolFee = proto;
  const have = buyX ? st.account.sharesU : st.account.sharesX;
  if (st.account.address && have < sIn + sProto) reasons.push(reason("InsufficientBalance", "InsufficientBalance"));
  const nx = buyX ? rOut - dOut : rIn + toPool, ny = buyX ? rIn + toPool : rOut - dOut;
  if (nx === 0n || ny === 0n || nx > MAX_RESERVE || ny > MAX_RESERVE || mulDiv(ny, E36, nx) < MIN_P36 || mulDiv(ny, E36, nx) > MAX_P36) reasons.push(reason("OutOfBounds", "OutOfBounds"));
  // anchors (KeelPools._anchor)
  if (buyX) {
    out.fillAnchor = mulDiv(inEff, E36, px.low36);
    const lo = strong ? px.loS : px.low36;
    const gross = mulDiv(amountIn, E36, lo);
    out.anchorLossUsd = gross > amountOut ? mulDivUp(gross - amountOut, lo, E36) : 0n;
    out.notionalUsd = amountIn;
  } else {
    out.fillAnchor = mulDiv(inEff, px.high36, E36);
    const hi = strong ? px.hiS : px.high36;
    const gross = mulDiv(amountIn, hi, E36);
    out.anchorLossUsd = gross > amountOut ? gross - amountOut : 0n;
    const xv = mulDivUp(amountIn, px.pHi, E36);
    out.notionalUsd = xv > amountOut ? xv : amountOut;
  }
  if (!strong && amountOut * BPS < out.fillAnchor * K.E_FILL_BPS) reasons.push(reason("PriceProtection", "Fill"));
  if (amountOut < minOut) reasons.push(reason("InsufficientOutput", "InsufficientOutput"));
  // policy (KeelPolicy.recordSwap): E notional then loss; EQ loss to qStranger
  const al = st.allowances;
  if (al) {
    if (!strong) {
      if (out.notionalUsd > 0n && out.notionalUsd > min(al.eSwapDay, al.eSwapMonth)) reasons.push(reason("LimitExceeded", "eSwap", { bucket: BUCKET.eSwap }));
      if (out.anchorLossUsd > 0n && out.anchorLossUsd > min(al.eLossDay, al.eLossMonth)) reasons.push(reason("LimitExceeded", "eLoss", { bucket: BUCKET.eLoss }));
    } else if (out.anchorLossUsd > 0n && out.anchorLossUsd > al.qStrangerDay) {
      reasons.push(reason("LimitExceeded", "qStranger", { bucket: BUCKET.qStranger }));
    }
  }
  out.after = buyX
    ? { x: nx, y: ny, sharesX: st.sharesX - sOut, sharesU: st.sharesU + sIn, acctX: st.account.sharesX + sOut, acctU: st.account.sharesU - (sIn + sProto) }
    : { x: nx, y: ny, sharesX: st.sharesX + sIn, sharesU: st.sharesU - sOut, acctX: st.account.sharesX - (sIn + sProto), acctU: st.account.sharesU + sOut };
  return done();
}

// ------------------------------------------------------------------ liquidity
/** KeelPools._fold at the curve's own price (interest surplus into the curve). Returns the new {x, y}. */
function folded(st) {
  const { x, y } = st;
  if (x === 0n || y === 0n) return { x, y, fx: 0n, fu: 0n };
  const vX = mulDiv(st.sharesX, st.ilfX, RAY2), vU = mulDiv(st.sharesU, st.ilfU, RAY2);
  if (vX <= x || vU <= y) return { x, y, fx: 0n, fu: 0n };
  let fx = vX - x;
  const cap = mulDiv(vU - y, x, y);
  if (cap < fx) fx = cap;
  const fu = mulDiv(fx, y, x);
  if (fx === 0n || fu === 0n || x + fx > MAX_RESERVE || y + fu > MAX_RESERVE) return { x, y, fx: 0n, fu: 0n };
  return { x: x + fx, y: y + fu, fx, fu };
}

/** KeelPools._lpGuard: the liquidity price rules after the fold. Pushes reasons; returns Px. */
function lpGuard(st, strong, add, reasons) {
  const px = pricesOf(st);
  if (!add && strong) return px;
  if (px.s36 === 0n) { reasons.push(reason("NoLiquidity", "NoLiquidity")); return px; }
  if (!strong && st.now < st.ext.bornAt + K.TWAP_WINDOW) reasons.push(reason("PriceProtection", "WarmUp"));
  if (add) {
    const d = px.s36 > px.pO36 ? px.s36 - px.pO36 : px.pO36 - px.s36;
    if (d * BPS > px.pO36 * K.E_BAND_BPS) reasons.push(reason("PriceProtection", "LpBand"));
  }
  if (px.s36 * BPS < px.low36 * (BPS - K.E_LP_BAND_BPS) || px.s36 * BPS > px.high36 * (BPS + K.E_LP_BAND_BPS)) reasons.push(reason("PriceProtection", "LpBand"));
  return px;
}

function ilAt(a, b, q36) {
  const uLo = sqrt(mulDiv(a, q36, E36)), uHi = sqrtUp(mulDivUp(a, q36, E36));
  const vLo = sqrt(b), vHi = sqrtUp(b);
  const d1 = uHi > vLo ? uHi - vLo : 0n, d2 = vHi > uLo ? vHi - uLo : 0n;
  const d = d1 > d2 ? d1 : d2;
  return d * d;
}
/** KeelPools._ilAtAnchors: the deposit's impermanent loss at the farther anchor (rounded up). */
const ilAtAnchors = (a, b, px, strong) => max(ilAt(a, b, strong ? px.loS : px.low36), ilAt(a, b, strong ? px.hiS : px.high36));

/**
 * The outcome of addLiquidity (KeelAccountsExt: strong key only, loss to qStranger). Pure.
 * @param {object} st pool state @param {{maxX: bigint, maxU: bigint, minLP?: bigint, strong?: boolean}} t
 */
function addOutcome(st, t) {
  const maxX = BigInt(t.maxX), maxU = BigInt(t.maxU), minLP = BigInt(t.minLP ?? 0n);
  const strong = t.strong !== false;
  const reasons = [];
  const out = { ok: false, refusal: null, reasons, lp: 0n, amountX: 0n, amountU: 0n, notionalUsd: 0n, anchorLossUsd: 0n, first: false };
  const done = () => { out.refusal = reasons[0] ?? null; out.ok = reasons.length === 0; return out; };
  if (!strong) reasons.push(reason("PhoneKeyRequired", "PhoneKeyRequired"));
  if (!st.listed) { reasons.push(reason("NoLiquidity", "NoLiquidity")); return done(); }
  if (st.L === 0n) {
    out.first = true;
    if (maxX === 0n || maxU === 0n) { reasons.push(reason("BadAmount", "BadAmount")); return done(); }
    const total = sqrt(maxX * maxU);
    if (total <= K.MIN_LP_BURN) reasons.push(reason("BadAmount", "BadAmount"));
    out.lp = total > K.MIN_LP_BURN ? total - K.MIN_LP_BURN : 0n; out.amountX = maxX; out.amountU = maxU;
    if (out.lp < minLP) reasons.push(reason("InsufficientOutput", "InsufficientOutput"));
    return done();
  }
  if (st.x === 0n || st.y === 0n) { reasons.push(reason("NoLiquidity", "NoLiquidity")); return done(); }
  const f = folded(st);
  const s2 = { ...st, x: f.x, y: f.y };
  const px = lpGuard(s2, strong, true, reasons);
  const L = st.L;
  if (st.sharesX === 0n || st.sharesU === 0n) { reasons.push(reason("NoLiquidity", "NoLiquidity")); return done(); }
  const lx = mulDiv(mulDiv(maxX, RAY2, st.ilfX), L, st.sharesX);
  const lu = mulDiv(mulDiv(maxU, RAY2, st.ilfU), L, st.sharesU);
  const lp = lx < lu ? lx : lu;
  if (lp === 0n) { reasons.push(reason("BadAmount", "BadAmount")); return done(); }
  const sX = mulDivUp(st.sharesX, lp, L), sU = mulDivUp(st.sharesU, lp, L);
  if (st.account.address && (st.account.sharesX < sX || st.account.sharesU < sU)) reasons.push(reason("InsufficientBalance", "InsufficientBalance"));
  out.lp = lp;
  out.amountX = mulDivUp(sX, st.ilfX, RAY2);
  out.amountU = mulDivUp(sU, st.ilfU, RAY2);
  out.notionalUsd = mulDivUp(out.amountX, px.pHi, E36) + out.amountU;
  out.anchorLossUsd = ilAtAnchors(out.amountX, out.amountU, px, strong);
  if (lp < minLP) reasons.push(reason("InsufficientOutput", "InsufficientOutput"));
  if (strong && st.allowances && out.anchorLossUsd > 0n && out.anchorLossUsd + (t.extraLossUsd ?? 0n) > st.allowances.qStrangerDay) {
    reasons.push(reason("LimitExceeded", "qStranger", { bucket: BUCKET.qStranger }));
  }
  return done();
}

/**
 * removeLiquidity: the wallet key (EVERYDAY: warm pool, spot within the widened 24 h range, the X leg's notional to
 * eSwap) or the Approver (no price rule). Pure.
 */
function removeOutcome(st, t) {
  const lp = BigInt(t.lp), minX = BigInt(t.minX ?? 0n), minU = BigInt(t.minU ?? 0n);
  const strong = !!t.strong;
  const reasons = [];
  const out = { ok: false, refusal: null, reasons, amountX: 0n, amountU: 0n, notionalUsd: 0n };
  const done = () => { out.refusal = reasons[0] ?? null; out.ok = reasons.length === 0; return out; };
  if (!st.listed || st.L === 0n) { reasons.push(reason("NoLiquidity", "NoLiquidity")); return done(); }
  const f = folded(st);
  const s2 = { ...st, x: f.x, y: f.y };
  const px = lpGuard(s2, strong, false, reasons);
  if (lp === 0n) { reasons.push(reason("BadAmount", "BadAmount")); return done(); }
  if (st.account.address && st.account.lp < lp) reasons.push(reason("InsufficientBalance", "InsufficientBalance"));
  const sX = mulDiv(st.sharesX, lp, st.L), sU = mulDiv(st.sharesU, lp, st.L);
  out.amountX = mulDiv(sX, st.ilfX, RAY2);
  out.amountU = mulDiv(sU, st.ilfU, RAY2);
  out.notionalUsd = mulDivUp(out.amountX, px.pHi, E36);
  if (out.amountX < minX || out.amountU < minU) reasons.push(reason("InsufficientOutput", "InsufficientOutput"));
  if (!strong && st.allowances && out.notionalUsd > 0n && out.notionalUsd > min(st.allowances.eSwapDay, st.allowances.eSwapMonth)) reasons.push(reason("LimitExceeded", "eSwap", { bucket: BUCKET.eSwap }));
  return done();
}

/**
 * zapIn (strong key only): swap amountIn / 2 at STRONG rules with no minimum, then add both legs; the swap's anchor
 * loss and the add's impermanent loss together go to qStranger. The add sees the price the swap left: more than 0.5%
 * from pO (or outside the widened 24 h range) refuses the whole zap (PriceProtection).
 */
function zapOutcome(st, t) {
  const fromX = !!t.fromX, amountIn = BigInt(t.amountIn), minLP = BigInt(t.minLP ?? 0n);
  const strong = t.strong !== false;
  const reasons = [];
  const out = { ok: false, refusal: null, reasons, lp: 0n, swap: null, add: null, anchorLossUsd: 0n };
  const done = () => { out.refusal = reasons[0] ?? null; out.ok = reasons.length === 0; return out; };
  if (!strong) reasons.push(reason("PhoneKeyRequired", "PhoneKeyRequired"));
  const half = amountIn / 2n;
  const sw = swapOutcome({ ...st, allowances: null }, { buyX: !fromX, amountIn: half, minOut: 0n, mode: "STRONG" });
  out.swap = sw;
  for (const r of sw.reasons) reasons.push(r);
  if (!sw.after) return done();
  const rest = amountIn - half;
  const st2 = { ...st, x: sw.after.x, y: sw.after.y, sharesX: sw.after.sharesX, sharesU: sw.after.sharesU, account: { ...st.account, sharesX: sw.after.acctX, sharesU: sw.after.acctU } };
  const [maxX, maxU] = fromX ? [rest, sw.amountOut] : [sw.amountOut, rest];
  const add = addOutcome({ ...st2, allowances: null }, { maxX, maxU, minLP, strong: true });
  out.add = add;
  for (const r of add.reasons) reasons.push(r.which === "LpBand" ? reason("PriceProtection", "ZapImpact") : r);
  out.lp = add.lp;
  out.anchorLossUsd = sw.anchorLossUsd + add.anchorLossUsd;
  if (st.allowances && out.anchorLossUsd > 0n && out.anchorLossUsd > st.allowances.qStrangerDay) reasons.push(reason("LimitExceeded", "qStranger", { bucket: BUCKET.qStranger }));
  return done();
}

/** Largest amount (base units, <= hi) for which `ok(amount)` holds, assuming it is monotone (binary search). */
function largest(ok, hi) {
  let lo = 0n;
  hi = BigInt(hi);
  if (hi <= 0n) return 0n;
  if (ok(hi)) return hi;
  for (let i = 0; i < 256 && lo + 1n < hi; i++) { const mid = (lo + hi) / 2n; if (ok(mid)) lo = mid; else hi = mid; }
  return lo;
}

// ------------------------------------------------------------------ chain reads
/**
 * Read everything a quote needs at ONE block tag.
 * @param {object} o
 * @param {object} o.manifest parsed manifest (needs contracts.KeelPools)
 * @param {{call: Function, send?: Function, getBlock?: Function}} o.provider
 * @param {number} o.pool pool id
 * @param {string} [o.account] the account (balances, LP units, allowances, session)
 * @param {string} [o.blockTag] default "pending" (falls back to "latest" if the node refuses it)
 */
async function readPoolState({ manifest, provider, pool, account = null, blockTag = "pending" }) {
  const C = manifest.contracts;
  if (!C.KeelPools) throw new Error("NoPools: this deployment has no KeelPools");
  let tag = blockTag;
  const call = async (to, iface, fn, args = []) => {
    const data = iface.encodeFunctionData(fn, args);
    let raw;
    try { raw = await provider.call({ to, data, blockTag: tag }); } catch (e) {
      if (tag !== "latest" && /pending|block tag|not supported|invalid/i.test(String(e?.message))) { tag = "latest"; raw = await provider.call({ to, data, blockTag: tag }); } else throw e;
    }
    return iface.decodeFunctionResult(fn, raw);
  };
  const p = Number(pool);
  const [ps] = await call(C.KeelPools, poolsIface, "pool", [p]);
  const asset = Number(ps.x);
  const [ov] = await call(C.KeelPools, poolsIface, "oracle", [p]);
  const [ext] = await call(C.KeelPools, poolsIface, "oracleExt", [p]);
  const [pp] = await call(C.KeelParams, paramsIface, "poolParams", [p]);
  const [ilfX] = await call(C.KeelLedger, ledgerIface, "toAmount", [asset, RAY2]);
  const [ilfU] = await call(C.KeelLedger, ledgerIface, "toAmount", [0, RAY2]);
  let blk = null;
  try { blk = await provider.send?.("eth_getBlockByNumber", [tag, false]); } catch { blk = null; }
  if (!blk && typeof provider.getBlock === "function") blk = await provider.getBlock(tag).catch(() => null);
  if (!blk) blk = await provider.getBlock("latest");
  const now = BigInt(blk.timestamp);
  // a pending block may come without a number: it is the one after the latest
  let number = blk.number === null || blk.number === undefined ? null : BigInt(blk.number);
  if (number === null) number = BigInt(await provider.getBlockNumber()) + (tag === "pending" ? 1n : 0n);
  const st = {
    pool: p, asset, listed: true, tag, now, blockNumber: number,
    x: BigInt(ps.curveX), y: BigInt(ps.curveU), L: BigInt(ps.lpTotal), sharesX: BigInt(ps.sharesX), sharesU: BigInt(ps.sharesU),
    ov: { spotWad: BigInt(ov.spotWad), twapWad: BigInt(ov.twapWad), pOWad: BigInt(ov.pOWad), low24Wad: BigInt(ov.low24Wad), high24Wad: BigInt(ov.high24Wad), kNow: BigInt(ov.kNow), k6h: BigInt(ov.k6h), kMin24: BigInt(ov.kMin24) },
    ext: { low7dWad: BigInt(ext.low7dWad), high7dWad: BigInt(ext.high7dWad), kMin7d: BigInt(ext.kMin7d), peakWad: BigInt(ext.peakWad), floorWad: BigInt(ext.floorWad), pHiWad: BigInt(ext.pHiWad), pLoWad: BigInt(ext.pLoWad), lnPO: BigInt(ext.lnPO), bornAt: BigInt(ext.bornAt), lastTs: BigInt(ext.lastTs) },
    params: { feeBps: Number(pp.feeBps), protocolFeeBps: Number(pp.protocolFeeBps) },
    ilfX: BigInt(ilfX), ilfU: BigInt(ilfU),
    account: { address: null, sharesX: 0n, sharesU: 0n, amountX: 0n, amountU: 0n, lp: 0n },
    allowances: null, session: null,
  };
  if (account) {
    const a = getAddress(account);
    const [sx, su, lp, al, open, until, frozen] = await Promise.all([
      call(C.KeelLedger, ledgerIface, "supplyOf", [asset, a]), call(C.KeelLedger, ledgerIface, "supplyOf", [0, a]),
      call(C.KeelPools, poolsIface, "lpOf", [p, a]), call(C.KeelPolicy, policyIface, "allowancesOf", [a]),
      call(C.KeelAccounts, accountsIface, "isOpen", [a]), call(C.KeelAccounts, accountsIface, "sessionUntil", [a]), call(C.KeelAccounts, accountsIface, "frozenUntil", [a]),
    ]);
    st.account = { address: a, sharesX: BigInt(sx[0]), amountX: BigInt(sx[1]), sharesU: BigInt(su[0]), amountU: BigInt(su[1]), lp: BigInt(lp[0]) };
    const A = al[0];
    st.allowances = { eSwapDay: BigInt(A.eSwapDay), eSwapMonth: BigInt(A.eSwapMonth), eLossDay: BigInt(A.eLossDay), eLossMonth: BigInt(A.eLossMonth), qStrangerDay: BigInt(A.qStrangerDay) };
    st.session = { open: !!open[0], sessionUntil: BigInt(until[0]), frozenUntil: BigInt(frozen[0]) };
  }
  return st;
}

/** The account-level gate of KeelAccounts (A6.1) in front of a pool action. Returns reasons (first = the contract's). */
function authReasons(st, strong) {
  const r = [];
  const s = st.session;
  if (!s) return r;
  if (!s.open) r.push(reason("NotOpen", "NotOpen"));
  if (st.now < s.frozenUntil) r.push(reason("AccountFrozen", "AccountFrozen"));
  if (!strong && st.blockNumber > s.sessionUntil) r.push(reason("NoSession", "NoSession"));
  return r;
}

/**
 * Everything the Swap screen needs, from one state: both keys' verdicts with their reasons, the output, the fee, the
 * prices and the most the wallet key could swap right now.
 * @param {object} st readPoolState(...) result
 * @param {{buyX: boolean, amountIn: bigint, minOut?: bigint, slippageBps?: number}} t
 */
function quoteFromState(st, t) {
  const amountIn = BigInt(t.amountIn);
  const e = swapOutcome(st, { ...t, mode: "EVERYDAY" });
  const q = swapOutcome(st, { ...t, mode: "STRONG" });
  const eAuth = authReasons(st, false), qAuth = authReasons(st, true);
  const walletKey = { ok: e.ok && eAuth.length === 0, reasons: [...eAuth, ...e.reasons] };
  walletKey.refusal = walletKey.reasons[0] ?? null;
  const approver = { ok: q.ok && qAuth.length === 0, reasons: [...qAuth, ...q.reasons] };
  approver.refusal = approver.reasons[0] ?? null;
  const px = e.px ?? pricesOf(st);
  const slip = BigInt(t.slippageBps ?? 50);
  const minReceived = (e.amountOut * (BPS - slip)) / BPS;
  const rIn = t.buyX ? st.y : st.x;
  const hiE = (rIn * K.E_MAX_DEPTH_BPS) / BPS;
  const okE = (a) => swapOutcome(st, { buyX: t.buyX, amountIn: a, minOut: 0n, mode: "EVERYDAY" }).ok;
  const maxWalletKeyIn = st.L === 0n || walletKey.reasons.some((r) => ["NoSession", "AccountFrozen", "NotOpen", "WarmUp", "Band"].includes(r.which)) ? 0n : largest(okE, hiE);
  return {
    pool: st.pool, asset: st.asset, buyX: !!t.buyX, amountIn, amountOut: e.amountOut, minReceived,
    fee: e.fee, feeBps: st.params.feeBps, protocolFee: e.protocolFee,
    // prices as fUSD base units per X base unit, x 1e18 (Wad); `exec` is what this swap pays on average
    spotWad: px.s36 / WAD, slowPriceWad: px.pO36 / WAD, low24Wad: px.low36 / WAD, high24Wad: px.high36 / WAD, pHiWad: px.pHi / WAD,
    execWad: amountIn === 0n || e.amountOut === 0n ? 0n : t.buyX ? (amountIn * WAD) / e.amountOut : (e.amountOut * WAD) / amountIn,
    bandBps: px.pO36 === 0n ? null : Number(((px.s36 > px.pO36 ? px.s36 - px.pO36 : px.pO36 - px.s36) * 100_000n) / px.pO36) / 10,
    walletKey, approver,
    counted: { walletKey: { notionalUsd: e.notionalUsd, anchorLossUsd: e.anchorLossUsd }, approver: { anchorLossUsd: q.anchorLossUsd } },
    allowances: st.allowances, maxWalletKeyIn,
    exact: !!px.exact, at: { blockTag: st.tag, timestamp: st.now, blockNumber: st.blockNumber },
  };
}

// ------------------------------------------------------------------ positions and earnings (events)
/** What removing `lp` units would return now (as KeelPools._remove computes it), and its fUSD value at the pool's spot. */
function positionValue(st, lp = st.account.lp) {
  lp = BigInt(lp);
  if (lp === 0n || st.L === 0n) return { lp, amountX: 0n, amountU: 0n, valueUsd: 0n, shareBps: 0 };
  const sX = mulDiv(st.sharesX, lp, st.L), sU = mulDiv(st.sharesU, lp, st.L);
  const amountX = mulDiv(sX, st.ilfX, RAY2), amountU = mulDiv(sU, st.ilfU, RAY2);
  const valueUsd = amountU + (st.x === 0n ? 0n : mulDiv(amountX, st.y, st.x));
  return { lp, amountX, amountU, valueUsd, shareBps: Number((lp * 1_000_000n) / st.L) / 100 };
}

/**
 * Measured earnings of `account` in pool `pool` over [fromTs, toTs], from KeelPools' own events only:
 *  - swap fees: for each Swapped event, the LPs' part of the fee (amountIn x (feeBps - protocolFeeBps) / BPS, in the
 *    input token, which stays in the pool) times the account's share of the pool's LP units at that moment;
 *  - interest: each Folded event (lenders' interest earned by the pool's reserves, folded into the curve) times the
 *    account's share. Until borrowing exists nobody pays interest, so this is zero.
 * LP shares are rebuilt from LiquidityChanged events (the first mint adds MIN_LP_BURN units to the dead address).
 * @param {{events: Array<{name: string, args: any, blockNumber: number, index: number, timestamp: number}>, account: string,
 *   feeBps: number, protocolFeeBps: number, fromTs: number, toTs?: number}} o events of ONE pool in chain order
 */
function poolEarnings(o) {
  const me = getAddress(o.account);
  // the LPs' part of a swap's fee, exactly as it enters the curve: toPool - inEff
  const lpFeeOf = (amt) => (amt - (amt * BigInt(o.protocolFeeBps)) / BPS) - (amt * (BPS - BigInt(o.feeBps))) / BPS;
  let L = 0n, mine = 0n;
  const res = { feesX: 0n, feesU: 0n, interestX: 0n, interestU: 0n, swaps: 0, volumeX: 0n, volumeU: 0n, poolFeesX: 0n, poolFeesU: 0n, poolInterestX: 0n, poolInterestU: 0n };
  const evs = [...o.events].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  for (const ev of evs) {
    const inWin = ev.timestamp >= o.fromTs && (o.toTs === undefined || ev.timestamp <= o.toTs);
    if (ev.name === "LiquidityChanged") {
      const lp = BigInt(ev.args.lp);
      const who = getAddress(ev.args.account);
      if (ev.args.add) { if (L === 0n) L += K.MIN_LP_BURN; L += lp; if (who === me) mine += lp; } else { L -= lp; if (who === me) mine -= lp; }
    } else if (ev.name === "Swapped" && inWin) {
      const amt = BigInt(ev.args.amountIn);
      const lpFee = lpFeeOf(amt);
      res.swaps += 1;
      if (ev.args.buyX) { res.volumeU += amt; res.poolFeesU += lpFee; if (L > 0n) res.feesU += (lpFee * mine) / L; } else { res.volumeX += amt; res.poolFeesX += lpFee; if (L > 0n) res.feesX += (lpFee * mine) / L; }
    } else if (ev.name === "Folded" && inWin) {
      const fx = BigInt(ev.args.addX), fu = BigInt(ev.args.addU);
      res.poolInterestX += fx; res.poolInterestU += fu;
      if (L > 0n) { res.interestX += (fx * mine) / L; res.interestU += (fu * mine) / L; }
    }
  }
  res.lpNow = mine; res.lpTotal = L;
  return res;
}

// ------------------------------------------------------------------ render context: poolAsset(pool)
const R2_SELECTORS = new Set(Object.values(rj.SELECTORS_R2));
/** The pool id an R2 call (swap, addLiquidity, removeLiquidity, zapIn) names, or null for any other call. */
function poolIdOfCall(calldata) {
  const sel = String(calldata).slice(0, 10).toLowerCase();
  if (!R2_SELECTORS.has(sel) || calldata.length < 74) return null;
  const w = BigInt("0x" + calldata.slice(10, 74));
  return w > 255n ? null : Number(w);
}
/**
 * The render context helper poolAsset(pool) for one call: reads KeelPools.pool(p).x on EVERY endpoint given (they must
 * agree) and returns a synchronous lookup for render.js. Calls that name no pool get a lookup that knows none.
 * @param {string} calldata @param {string} poolsAddr KeelPools (from the reader's OWN manifest)
 * @param {Array<{call: Function}>} rpcs
 * @returns {Promise<(p: number) => number|null>}
 */
async function poolAssetFor(calldata, poolsAddr, rpcs) {
  const p = poolIdOfCall(calldata);
  if (p === null) return () => null;
  if (!poolsAddr) return () => null;
  let asset = null;
  for (const rpc of rpcs) {
    let a;
    try { a = Number(poolsIface.decodeFunctionResult("pool", await rpc.call({ to: poolsAddr, data: poolsIface.encodeFunctionData("pool", [p]) }))[0].x); } catch { return () => null; }
    if (asset === null) asset = a; else if (asset !== a) throw new rj.RenderError("RenderMismatch", "endpoints disagree about the pool's token");
  }
  return (q) => (Number(q) === p ? asset : null);
}

module.exports = {
  BPS, WAD, E36, RAY2, K, MODE, BUCKET, WHY, POOLS_ABI, poolsIface,
  mulDiv, mulDivUp, sqrt, expWad, p36, anchorFromWad, pricesOf,
  swapOutcome, addOutcome, removeOutcome, zapOutcome, folded, ilAtAnchors, largest, authReasons,
  readPoolState, quoteFromState, positionValue, poolEarnings, poolIdOfCall, poolAssetFor,
};
