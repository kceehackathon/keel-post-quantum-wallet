"use strict";
// Independent JS re-implementation of contracts/app/KeelRender.sol (ARCHITECTURE 7.2-7.4), byte for byte.
// The Approver uses it to cross-check the text it gets from KeelAccounts.render by eth_call; test L6
// (render.parity_100k) compares the two. Browser-safe CommonJS: no Buffer, no node: imports, no ethers.
//
// render(ctx, app, account, calldata) -> Uint8Array
//   ctx.chainId                 9800 or 31337 (the renderer's deployment chain)
//   ctx.assetInfo(id)           -> { symbol, decimals, token } from KeelLedger's append-only registry
//                                  (throw for an unlisted id, as the ledger reverts UnknownAsset)
//   ctx.keyHashOf(account)      -> bytes32 hex: keccak256 of pqcKeyStatus(account).pubkey (OPEN ACCOUNT only;
//                                  throw if the key is not usable, as QorePQC.registeredKey reverts)
// Calldata is decoded by head words with the same validity checks as the contract; PQAuth.sig is never read.
const { keccak_256 } = require("@noble/hashes/sha3.js");
const ct = require("./cleartext");

const AUTH = "(uint256,uint64,bytes)";
const SIGNATURES = Object.freeze({
  open: `open(bytes32,address,${AUTH})`,
  startSession: `startSession(uint64,${AUTH})`,
  freezeFor: `freezeFor(address,${AUTH})`,
  unfreeze: `unfreeze(${AUTH})`,
  send: `send(address,uint8,uint256,uint8,bytes32,${AUTH})`,
  withdraw: `withdraw(address,uint8,uint256,uint8,${AUTH})`,
  createLink: `createLink(uint8,uint256,bytes32,${AUTH})`,
  savePayee: `savePayee(address,bytes32,${AUTH})`,
  setLimits: `setLimits((uint128,uint128,uint128,uint128,uint128),${AUTH})`,
  cancel: `cancel(uint256,${AUTH})`,
  cancelFor: `cancelFor(address,uint256,${AUTH})`,
  setSafeAccount: `setSafeAccount(address,bytes32,${AUTH})`,
});
const selectorOf = (sig) => "0x" + Array.from(keccak_256(ct.ascii(sig)).slice(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
const SELECTORS = Object.freeze(Object.fromEntries(Object.entries(SIGNATURES).map(([k, s]) => [k, selectorOf(s)])));
/** Tag printed on line 1 for each function (A7.4). cancel and cancelFor share CANCEL (same action, see report). */
const TAGS = Object.freeze({
  open: "OPEN ACCOUNT", startSession: "START SESSION", freezeFor: "FREEZE", unfreeze: "UNFREEZE", send: "SEND",
  withdraw: "WITHDRAW", createLink: "CREATE PAY LINK", savePayee: "SAVE PAYEE", setLimits: "SET LIMITS",
  cancel: "CANCEL", cancelFor: "CANCEL", setSafeAccount: "SET SAFE ACCOUNT",
});
// ---- R2 (M2): SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL. ctx.poolAsset(p) -> the X asset id of pool p
// (KeelPools.pool(p).x of the pools KeelLedger was wired with; throw for an unlisted pool, as KeelPools reverts).
const SIGNATURES_R2 = Object.freeze({
  swap: `swap(uint8,bool,uint256,uint256,${AUTH})`,
  addLiquidity: `addLiquidity(uint8,uint256,uint256,uint256,${AUTH})`,
  removeLiquidity: `removeLiquidity(uint8,uint256,uint256,uint256,${AUTH})`,
  zapIn: `zapIn(uint8,bool,uint256,uint256,${AUTH})`,
});
const SELECTORS_R2 = Object.freeze(Object.fromEntries(Object.entries(SIGNATURES_R2).map(([k, s]) => [k, selectorOf(s)])));
const TAGS_R2 = Object.freeze({ swap: "SWAP", addLiquidity: "ADD LIQUIDITY", removeLiquidity: "REMOVE LIQUIDITY", zapIn: "ZAP INTO POOL" });
// ---- R3 (M3): BORROW, COLLATERAL (the strong-key A3 actions; LIQUIDATOR MODE was deleted, FORMAL_SAFETY C2). Pool symbols as R2 (ctx.poolAsset).
const SIGNATURES_R3 = Object.freeze({
  borrow: `borrow(uint8,uint256,${AUTH})`,
  setCollateral: `setCollateral((uint8,bool),bool,${AUTH})`,
});
const SELECTORS_R3 = Object.freeze(Object.fromEntries(Object.entries(SIGNATURES_R3).map(([k, s]) => [k, selectorOf(s)])));
const TAGS_R3 = Object.freeze({ borrow: "BORROW", setCollateral: "COLLATERAL" });
const BORROW_RISK = "If this account's health falls below 1.00, its collateral can be sold to repay the debt";
const COLLATERAL_RISK = "If this account's health falls below 1.00, this collateral can be sold to repay its debt";
const BY_SELECTOR = Object.freeze(Object.fromEntries([...Object.entries(SELECTORS), ...Object.entries(SELECTORS_R2), ...Object.entries(SELECTORS_R3)].map(([k, s]) => [s, k])));

const U8 = 255n, U64 = (1n << 64n) - 1n, U128 = (1n << 128n) - 1n, U160 = (1n << 160n) - 1n;
const NEW_RULE = "Destination type NEW (over 1000.00 fUSD a day to new people waits 24 hours, cancellable)";

class RenderError extends Error {
  constructor(code, message) { super(`${code}: ${message}`); this.name = "RenderError"; this.code = code; }
}

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(data)) throw new RenderError("BadCalldata", "calldata must be 0x hex");
  const out = new Uint8Array((data.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(data.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
}

/** Head-word reader over full calldata (selector + args), mirroring KeelRenderBase's readers. */
class Reader {
  constructor(c) { this.c = c; }
  word(i) { return this.at(4 + 32 * i); }
  at(o) {
    if (this.c.length < o + 32) throw new RenderError("BadCalldata", "short calldata");
    let v = 0n;
    for (let k = 0; k < 32; k++) v = (v << 8n) | BigInt(this.c[o + k]);
    return v;
  }
  bounded(i, max) { const v = this.word(i); if (v > max) throw new RenderError("BadCalldata", "dirty head word"); return v; }
  addr(i) { return "0x" + this.bounded(i, U160).toString(16).padStart(40, "0"); }
  u8(i) { return Number(this.bounded(i, U8)); }
  u64(i) { return this.bounded(i, U64); }
  u128(i) { return this.bounded(i, U128); }
  dest(i) { return Number(this.bounded(i, 1n)); }
  b32(i) { return this.word(i); }
  bool(i) { return this.bounded(i, 1n) === 1n; }
  auth(i) {
    const off = this.word(i);
    const len = BigInt(this.c.length - 4);
    if (off > len || len - off < 96n) throw new RenderError("BadCalldata", "PQAuth offset");
    const p = 4 + Number(off);
    const nonce = this.at(p);
    const d = this.at(p + 32);
    if (d > U64) throw new RenderError("BadCalldata", "deadline");
    return { nonce, deadline: d };
  }
}

function asset(ctx, id) {
  const a = ctx.assetInfo(id);
  if (!a) throw new RenderError("UnknownAsset", `asset ${id}`);
  return a;
}
function amountToken(ctx, t, id, amount) {
  const a = asset(ctx, id);
  t.line("Amount ").amount(amount, Number(a.decimals), a.symbol).line("Token ").addr(a.token);
}
const destLine = (t, d) => t.line(d === 0 ? "Destination type SAVED PAYEE" : NEW_RULE);
const lower = (a) => a.toLowerCase();

const TEMPLATES = {
  open(ctx, r, t) {
    const tip = r.b32(0), safe = r.addr(1), a = r.auth(2);
    const key = ctx.keyHashOf(t.account);
    t.line("Key ").hash(key).line("Recovery sheet tip ").hashOrNone(tip).line("Safe account ").addrOrNone(safe);
    return a;
  },
  startSession(ctx, r, t) { const until = r.u64(0), a = r.auth(1); t.line("Wallet key may act until block ").uint(until); return a; },
  freezeFor(ctx, r, t) { sameAccount(r, 0, t.account); return r.auth(1); },
  unfreeze(ctx, r) { return r.auth(0); },
  send(ctx, r, t) {
    const to = r.addr(0), id = r.u8(1), amount = r.word(2), d = r.dest(3), memo = r.b32(4), a = r.auth(5);
    amountToken(ctx, t, id, amount);
    t.line("To ").addr(to);
    destLine(t, d);
    t.line("Memo ").hashOrNone(memo);
    return a;
  },
  withdraw(ctx, r, t) {
    const to = r.addr(0), id = r.u8(1), amount = r.word(2), d = r.dest(3), a = r.auth(4);
    amountToken(ctx, t, id, amount);
    t.line("To ").addr(to);
    destLine(t, d);
    t.line("Leaves Keel to an outside address");
    return a;
  },
  createLink(ctx, r, t) {
    const id = r.u8(0), amount = r.word(1), secret = r.b32(2), a = r.auth(3);
    amountToken(ctx, t, id, amount);
    t.line("Link ").hash(secret);
    return a;
  },
  savePayee(ctx, r, t) {
    const payee = r.addr(0), label = r.b32(1), a = r.auth(2);
    t.line("Payee ").addr(payee).line("Label ").hashOrNone(label)
      .line("Usable 24 hours after this is included; first 7 days at most 2000.00 fUSD a day");
    return a;
  },
  setLimits(ctx, r, t) {
    const v = [0, 1, 2, 3, 4].map((i) => r.u128(i));
    const a = r.auth(5);
    const f = asset(ctx, 0);
    const labels = ["To new people per day ", "To saved payees per day ", "Swaps per day ", "Borrowing limit (all debt) ", "All sending per day "];
    labels.forEach((l, i) => t.line(l).amount(v[i], Number(f.decimals), f.symbol));
    t.line("Any raise takes effect only after 48 hours, cancellable");
    return a;
  },
  cancel(ctx, r, t) { const id = r.word(0), a = r.auth(1); t.line("Cancel held item ").uint(id); return a; },
  cancelFor(ctx, r, t) { sameAccount(r, 0, t.account); const id = r.word(1), a = r.auth(2); t.line("Cancel held item ").uint(id); return a; },
  setSafeAccount(ctx, r, t) {
    const safe = r.addr(0), tip = r.b32(1), a = r.auth(2);
    t.line("Safe account ").addr(safe).line("Recovery sheet tip ").hash(tip).line("Replacing an existing safe account waits 14 days");
    return a;
  },
};
const TEMPLATES_R2 = {
  swap(ctx, r, t) {
    const p = r.u8(0), buyX = r.bool(1), amountIn = r.word(2), minOut = r.word(3), a = r.auth(4);
    const x = poolLine(ctx, t, p);
    amountLine(ctx, t, "Pay ", buyX ? 0 : x, amountIn);
    amountLine(ctx, t, "Receive at least ", buyX ? x : 0, minOut);
    return a;
  },
  addLiquidity(ctx, r, t) {
    const p = r.u8(0), maxX = r.word(1), maxU = r.word(2), minLP = r.word(3), a = r.auth(4);
    const x = poolLine(ctx, t, p);
    amountLine(ctx, t, "Add at most ", x, maxX);
    amountLine(ctx, t, "Add at most ", 0, maxU);
    t.line("Receive at least ").uint(minLP).put(" pool units");
    return a;
  },
  removeLiquidity(ctx, r, t) {
    const p = r.u8(0), lp = r.word(1), minX = r.word(2), minU = r.word(3), a = r.auth(4);
    const x = poolLine(ctx, t, p);
    t.line("Remove ").uint(lp).put(" pool units");
    amountLine(ctx, t, "Receive at least ", x, minX);
    amountLine(ctx, t, "Receive at least ", 0, minU);
    return a;
  },
  zapIn(ctx, r, t) {
    const p = r.u8(0), fromX = r.bool(1), amountIn = r.word(2), minLP = r.word(3), a = r.auth(4);
    const x = poolLine(ctx, t, p);
    amountLine(ctx, t, "Pay ", fromX ? x : 0, amountIn);
    t.line("Receive at least ").uint(minLP).put(" pool units");
    return a;
  },
};
const TEMPLATES_R3 = {
  borrow(ctx, r, t) {
    const id = r.u8(0), amount = r.word(1), a = r.auth(2);
    const s = asset(ctx, id);
    t.line("Borrow ").amount(amount, Number(s.decimals), s.symbol).line("Token ").addr(s.token).line(BORROW_RISK);
    return a;
  },
  setCollateral(ctx, r, t) {
    const id = r.u8(0), isPool = r.bool(1), on = r.bool(2), a = r.auth(3);
    t.line("Collateral ");
    if (isPool) {
      if (!ctx.poolAsset) throw new RenderError("NoLiquidity", "no pool registry in ctx");
      const x = ctx.poolAsset(id);
      if (x === undefined || x === null) throw new RenderError("NoLiquidity", `pool ${id}`);
      const ax = asset(ctx, Number(x)), su = asset(ctx, 0).symbol;
      t.symbol(ax.symbol).put("/").symbol(su).put(" pool units").line("Pool token ").addr(ax.token);
    } else {
      const s = asset(ctx, id);
      t.symbol(s.symbol).line("Token ").addr(s.token);
    }
    t.line("Use as collateral ").bool(on);
    if (on) t.line(COLLATERAL_RISK);
    return a;
  },
};
function poolLine(ctx, t, p) {
  if (!ctx.poolAsset) throw new RenderError("NoLiquidity", "no pool registry in ctx");
  const x = ctx.poolAsset(p);
  if (x === undefined || x === null) throw new RenderError("NoLiquidity", `pool ${p}`);
  const ax = asset(ctx, Number(x));
  // the X token address makes the text injective in the pool (FORMAL_SAFETY C5)
  t.line("Pool ").symbol(ax.symbol).put("/").symbol(asset(ctx, 0).symbol).line("Pool token ").addr(ax.token);
  return Number(x);
}
function amountLine(ctx, t, label, id, amount) {
  const a = asset(ctx, id);
  t.line(label).amount(amount, Number(a.decimals), a.symbol);
}
function sameAccount(r, i, account) {
  if (lower(r.addr(i)) !== lower(account)) throw new RenderError("Unauthorized", "account argument differs from the rendered account");
}

/**
 * Render the text KeelRender.render(app, account, calldata) returns.
 * @param {{chainId: number|bigint, assetInfo: (id: number) => ({symbol: string, decimals: number, token: string}), keyHashOf?: (a: string) => string}} ctx
 * @param {string} app verifying contract @param {string} account @param {string|Uint8Array} calldata
 * @returns {Uint8Array}
 */
function render(ctx, app, account, calldata) {
  const c = toBytes(calldata);
  if (c.length < 4) throw new RenderError("BadCalldata", "no selector");
  const sel = "0x" + Array.from(c.slice(0, 4), (b) => b.toString(16).padStart(2, "0")).join("");
  const fn = BY_SELECTOR[sel];
  if (!fn) throw new RenderError("UnknownSelector", sel);
  const r = new Reader(c);
  // the header is written after the fields are decoded in the contract too; decoding errors come first there
  // only for fields read before _begin, but every template reads all its words before writing, as here
  const fields = new ct.Text();
  fields.account = account;
  const a = (TEMPLATES[fn] ?? TEMPLATES_R2[fn] ?? TEMPLATES_R3[fn])(ctx, r, fields);
  const t = ct.begin(TAGS[fn] ?? TAGS_R2[fn] ?? TAGS_R3[fn], ctx.chainId, app, account);
  t.s += fields.s;
  return t.finish(a.nonce, a.deadline);
}

/** KeelRender.renderNewKey. */
function renderNewKey(ctx, app, account, oldKeyHash, newKeyHash, nonce, deadlineBlock) {
  return ct.begin("NEW KEY POSSESSION", ctx.chainId, app, account).line("Old key ").hash(oldKeyHash).line("New key ").hash(newKeyHash).finish(nonce, deadlineBlock);
}

module.exports = { render, renderNewKey, SIGNATURES, SELECTORS, TAGS, SIGNATURES_R2, SELECTORS_R2, TAGS_R2, SIGNATURES_R3, SELECTORS_R3, TAGS_R3, RenderError, NEW_RULE };
