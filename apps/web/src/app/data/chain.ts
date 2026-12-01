// THE one place the app reads the chain. Every screen gets its numbers from here.
//
// Two paths, chosen per read (README "Where each number comes from"):
//   KeelLens (IKeelLens), when the manifest lists it and it has code: accountView, walletKeyToday, heldOf.
//   Otherwise the component contracts directly: KeelLedger.supplyOf, KeelPolicy.limitsOf / allowancesOf / sheetOf /
//   payeeOf / heldItem, KeelAccounts' views, and the contracts' events (held-item content, payees, claims, activity).
// Held-item CONTENT (what execute() must be given) and the activity list always come from events: no view has them.
// Rule: nothing here invents a figure. A read that fails says so; it never falls back to a made-up number.
import { Contract, Interface, ZeroAddress, ZeroHash, getAddress, zeroPadValue, AbiCoder } from "ethers";
import sdk from "keel-sdk/app";

const { ABI, PQC_KEY_STATUS_ADDRESS } = sdk.abi;
const coder = AbiCoder.defaultAbiCoder();

export type Avail<T> = { available: true; value: T; source: string } | { available: false; why: string };
const no = (why: string): { available: false; why: string } => ({ available: false, why });

export type AccountState = {
  opened: boolean;
  sessionUntilBlock: bigint;
  frozen: boolean;
  frozenUntil: bigint;
  pinnedKeyHash: string;
  head: number;
  /** The latest block's timestamp: every hold, payee and freeze time is compared with THIS, not the computer's clock. */
  chainNow: number;
};
export type Limits = { eNewPerDayUsd: bigint; ePayeePerDayUsd: bigint; eSwapPerDayUsd: bigint; eBorrowMaxUsd: bigint; dailyTotalUsd: bigint };
export type Allowances = { eNewDay: bigint; eNewMonth: bigint; ePayeeDay: bigint; ePayeeMonth: bigint; eSwapDay: bigint; eSwapMonth: bigint; eLossDay: bigint; eLossMonth: bigint; eBorrowLeft: bigint; qStrangerDay: bigint; totalDay: bigint };
/** One listed token the account holds in Keel, valued in fUSD at its pool's current price (fUSD at face value). */
export type AssetRow = { assetId: number; symbol: string; decimals: number; amount: bigint; valueUsd: bigint | null; pool: number | null };
/** One pool position: what removing all its units would return now, valued at the pool's current price. */
export type PositionRow = { pool: number; assetId: number; symbol: string; decimals: number; lp: bigint; lpTotal: bigint; amountX: bigint; amountU: bigint; valueUsd: bigint; sharePct: number };
export type Balances = { assets: AssetRow[]; positions: PositionRow[]; totalUsd: bigint; unpriced: string[] };
/** A pool as the Earn and Swap screens show it (KeelPools.pool / oracle / oracleExt, KeelParams.poolParams). */
export type PoolInfo = {
  pool: number; assetId: number; symbol: string; decimals: number; x: bigint; y: bigint; lpTotal: bigint;
  spotWad: bigint; pOWad: bigint; low24Wad: bigint; high24Wad: bigint; pHiWad: bigint; feeBps: number; protocolFeeBps: number; bornAt: number; depthUsd: bigint;
};
/** Measured earnings of one pool over a period, from KeelPools' own events (sdk/keel/pools.js poolEarnings). */
export type Earnings = {
  pool: number; periodSeconds: number; fromTs: number; toTs: number; swaps: number;
  mine: { feesX: bigint; feesU: bigint; feesUsd: bigint; interestX: bigint; interestU: bigint; interestUsd: bigint };
  pool_: { feesX: bigint; feesU: bigint; feesUsd: bigint; interestUsd: bigint; volumeUsd: bigint };
};
export type Overview = {
  balanceUsd: bigint; // everything the account owns, in fUSD (M1: its fUSD savings; M2: every token at its pool's price + pool positions)
  supplyFusd: bigint; // fUSD in savings (supply shares at today's value)
  allowances: Allowances;
  limits: Limits;
  safeAccount: string;
  sheetTip: string | null; // null when read through KeelLens (it does not return the tip)
  sheetUsesLeft: number;
};
/** "Without your Approver, today, your wallet key can ...", capped by what the account holds. */
export type WalletKeyToday = { toNewPeople: bigint; toPayees: bigint; swaps: bigint; swapLoss: bigint | null; swapMonth: bigint | null; borrow: bigint; newMonth: bigint | null; payeeMonth: bigint | null; totalDay: bigint | null };
export type HeldWhat =
  | { kind: "send" | "withdraw"; to: string; amount: bigint; dest: number }
  | { kind: "payee"; payee: string }
  | { kind: "limits"; limits: Limits }
  | { kind: "safe"; safeAccount: string; sheetTip: string }
  | { kind: "other" };
export type Held = { id: bigint; kind: number; state: number; queuedAt: bigint; readyAt: bigint; expiresAt: bigint; content: string | null; what: HeldWhat };
export type Activity = { block: number; index: number; tx: string; what: string; by: "wallet key" | "Approver" | "anyone" | "" };
export type Payee = { address: string; activeAt: bigint; rampEndsAt: bigint };
export type Claim = { id: bigint; from: string; to: string; amount: bigint; expiresAt: bigint; state: number; link: boolean };
export type DepositInfo = { box: string; waiting: bigint; deployed: boolean };

const HELD_KIND = ["", "Send to someone new", "Withdrawal to a new address", "New saved payee", "Higher limits", "New guardians", "New safe account", "Recovery by guardians", "Lost-key recovery", "Key change", "Key change by guardians"];
export const heldKindWords = (k: number) => HELD_KIND[k] ?? `item kind ${k}`;
export const HELD = Object.freeze({ SEND: 1, WITHDRAW: 2, SAVE_PAYEE: 3, RAISE_LIMITS: 4, SET_GUARDIANS: 5, SET_SAFE: 6 });

/** KeelPolicy views that are on the implementation but not in the frozen IKeelPolicy. */
const POLICY_EXTRA = ["function pendingOutflowsOf(address account) view returns (uint256[] ids)", "function rampLeftOf(address account, address payee) view returns (uint256 left)"];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function mint(address to, uint256 amount)"];
const accountsIface = new Interface(ABI.IKeelAccounts);
const policyIface = new Interface(ABI.IKeelPolicy);
const ledgerIface = new Interface(ABI.IKeelLedger);
const deskIface = new Interface(ABI.IClaimDesk);
const LIMIT_TUPLE = "tuple(uint128 eNewPerDayUsd, uint128 ePayeePerDayUsd, uint128 eSwapPerDayUsd, uint128 eBorrowMaxUsd, uint128 dailyTotalUsd)";

const min = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const limitsOf = (l: any): Limits => ({ eNewPerDayUsd: BigInt(l.eNewPerDayUsd), ePayeePerDayUsd: BigInt(l.ePayeePerDayUsd), eSwapPerDayUsd: BigInt(l.eSwapPerDayUsd), eBorrowMaxUsd: BigInt(l.eBorrowMaxUsd), dailyTotalUsd: BigInt(l.dailyTotalUsd) });
const allowancesOf = (a: any): Allowances => ({ eNewDay: BigInt(a.eNewDay), eNewMonth: BigInt(a.eNewMonth), ePayeeDay: BigInt(a.ePayeeDay), ePayeeMonth: BigInt(a.ePayeeMonth), eSwapDay: BigInt(a.eSwapDay), eSwapMonth: BigInt(a.eSwapMonth), eLossDay: BigInt(a.eLossDay), eLossMonth: BigInt(a.eLossMonth), eBorrowLeft: BigInt(a.eBorrowLeft), qStrangerDay: BigInt(a.qStrangerDay), totalDay: BigInt(a.totalDay) });
const POOLS_IFACE = new Interface(sdk.pools.POOLS_ABI);
/** fUSD value of `amount` of X at a pool's curve price (y / x), rounded down: the mid price, no fee. */
const atSpot = (amount: bigint, x: bigint, y: bigint) => (x === 0n ? 0n : (amount * y) / x);

/** Decode the content bytes of a Held event into words-ready fields. */
export function decodeHeld(kind: number, content: string | null): HeldWhat {
  if (!content) return { kind: "other" };
  try {
    if (kind === HELD.SEND) { const [to, , amount, dest] = coder.decode(["address", "uint8", "uint256", "uint8", "bytes32"], content); return { kind: "send", to: getAddress(to), amount: BigInt(amount), dest: Number(dest) }; }
    if (kind === HELD.WITHDRAW) { const [to, , amount, dest] = coder.decode(["address", "uint8", "uint256", "uint8"], content); return { kind: "withdraw", to: getAddress(to), amount: BigInt(amount), dest: Number(dest) }; }
    if (kind === HELD.SAVE_PAYEE) { const [payee] = coder.decode(["address", "bytes32"], content); return { kind: "payee", payee: getAddress(payee) }; }
    if (kind === HELD.RAISE_LIMITS) { const [l] = coder.decode([LIMIT_TUPLE], content); return { kind: "limits", limits: limitsOf(l) }; }
    if (kind === HELD.SET_SAFE) { const [s, tip] = coder.decode(["address", "bytes32"], content); return { kind: "safe", safeAccount: getAddress(s), sheetTip: tip }; }
  } catch { /* fall through */ }
  return { kind: "other" };
}

export type LogStore = { get: (key: string) => string | null | undefined; set: (key: string, value: string) => void };

/**
 * logStore keeps event reads across page loads; birthBlock(account) is a block before which the account cannot have
 * events (the head when this browser made its wallet key). Both only shorten reads: without them every event is read
 * from the deployment's first block.
 */
export function createChainData({ manifest, provider, logStore, birthBlock }: { manifest: any; provider: any; logStore?: LogStore; birthBlock?: (account: string) => number | undefined }) {
  const C = manifest.contracts;
  const accounts = new Contract(C.KeelAccounts, ABI.IKeelAccounts, provider);
  const policy = new Contract(C.KeelPolicy, [...ABI.IKeelPolicy, ...POLICY_EXTRA], provider);
  const ledger = new Contract(C.KeelLedger, ABI.IKeelLedger, provider);
  const desk = C.ClaimDesk ? new Contract(C.ClaimDesk, ABI.IClaimDesk, provider) : null;
  const factory = C.DepositBoxFactory ? new Contract(C.DepositBoxFactory, ABI.IDepositBoxFactory, provider) : null;
  const lensAddr: string | undefined = C.KeelLens;
  const lens = lensAddr ? new Contract(lensAddr, ABI.IKeelLens, provider) : null;
  const keyStatus = new Contract(PQC_KEY_STATUS_ADDRESS, ABI.PQC_KEY_STATUS, provider);
  const fusd = manifest.tokens.fUSD;
  const fusdToken = new Contract(fusd.address, ERC20, provider);
  const FUSD = fusd.assetId ?? 0;
  const codeCache = new Map<string, boolean>();
  const deployed = async (a?: string) => {
    if (!a) return false;
    if (!codeCache.has(a)) codeCache.set(a, (await provider.getCode(a)) !== "0x");
    return codeCache.get(a)!;
  };
  const lensLive = async () => !!lens && (await deployed(lensAddr));
  // Where to start reading events: the KeelAccounts creation block when the manifest names its tx, else recent blocks.
  let fromBlockP: Promise<number> | null = null;
  const fromBlock = () => (fromBlockP ??= (async () => {
    const h = manifest.txHashes?.KeelAccounts;
    if (h) { try { const r = await provider.getTransactionReceipt(h); if (r) return Number(r.blockNumber); } catch { /* fall back */ } }
    return Math.max(0, Number(await provider.getBlockNumber()) - 200_000);
  })());
  // Diana's RPC refuses getLogs over more than 10,000 blocks (about 4 hours): read in spans, and only new blocks on
  // every refresh (sdk/keel/logs.js; regression test unit.logs_span_at_most_10000_blocks).
  const reader = sdk.logs.createLogReader({ provider, fromBlock, store: logStore });
  const logs = async (address: string, topics: any[], from?: number) => reader.logs(address, topics, undefined, from);
  /** Events of one account: read from that account's birth block when this browser knows it. */
  const logsOf = (account: string) => (address: string, topics: any[]) => logs(address, topics, birthBlock?.(account));
  const topic = (iface: Interface, name: string) => iface.getEvent(name)!.topicHash;
  const pad = (a: string) => zeroPadValue(a, 32);

  const data = {
    manifest,
    fusdDecimals: fusd.decimals as number,
    FUSD,

    async head(): Promise<number> { return Number(await provider.getBlockNumber()); },
    async chainNow(): Promise<number> { const b = await provider.getBlock("latest"); return Number(b.timestamp); },

    /** Open, session, frozen and pinned key (KeelAccounts views), with the chain's own clock. */
    async accountState(account: string): Promise<AccountState> {
      const [opened, sessionUntil, frozenUntil, pinned, block] = await Promise.all([
        accounts.isOpen(account), accounts.sessionUntil(account), accounts.frozenUntil(account), accounts.pinnedKeyHash(account), provider.getBlock("latest"),
      ]);
      const now = Number(block.timestamp);
      return { opened, sessionUntilBlock: BigInt(sessionUntil), frozen: BigInt(frozenUntil) > BigInt(now), frozenUntil: BigInt(frozenUntil), pinnedKeyHash: pinned, head: Number(block.number), chainNow: now };
    },

    /** Balance, savings, limits, allowances and the recovery sheet. KeelLens when present, else the components. */
    async overview(account: string, pre: { totalUsd?: bigint } = {}): Promise<Avail<Overview>> {
      // M2: the balance is every listed token at its pool's price plus the pool positions (KeelLens returns zeros for
      // the pool parts until its M2 hooks are filled in, so with KeelPools the components are read directly)
      const withPools = !!C.KeelPools;
      if ((await lensLive()) && !withPools) {
        const v = await lens!.accountView(account);
        return { available: true, source: `KeelLens ${lensAddr}`, value: {
          balanceUsd: BigInt(v.balanceUsdMid), supplyFusd: BigInt(v.supply[FUSD]), allowances: allowancesOf(v.allowances), limits: limitsOf(v.limits),
          safeAccount: v.safeAccount, sheetTip: null, sheetUsesLeft: Number(v.sheetUsesLeft),
        } };
      }
      const [sup, lim, al, sheet] = await Promise.all([ledger.supplyOf(FUSD, account), policy.limitsOf(account), policy.allowancesOf(account), policy.sheetOf(account)]);
      const amount = BigInt(sup.amount ?? sup[1]);
      const total = withPools ? (pre.totalUsd ?? (await data.balances(account)).totalUsd) : amount;
      return { available: true, source: withPools ? "KeelLedger + KeelPools + KeelPolicy" : "KeelLedger + KeelPolicy", value: {
        balanceUsd: total, supplyFusd: amount, allowances: allowancesOf(al), limits: limitsOf(lim),
        safeAccount: sheet[0], sheetTip: sheet[1] === ZeroHash ? null : sheet[1], sheetUsesLeft: Number(sheet[2]),
      } };
    },

    /** The listed tokens of this deployment (manifest), fUSD first. */
    assets(): Array<{ assetId: number; symbol: string; decimals: number; address: string }> {
      return Object.entries(manifest.tokens as Record<string, any>).filter(([, t]) => t.assetId !== undefined)
        .map(([symbol, t]) => ({ assetId: Number(t.assetId), symbol, decimals: Number(t.decimals), address: t.address })).sort((a, b) => a.assetId - b.assetId);
    },

    /** Every pool (KeelPools.poolCount / pool / oracle / oracleExt, KeelParams.poolParams). Empty without KeelPools. */
    async pools(): Promise<PoolInfo[]> {
      if (!C.KeelPools) return [];
      const P = new Contract(C.KeelPools, sdk.pools.POOLS_ABI, provider);
      const params = new Contract(C.KeelParams, ABI.IKeelParams, provider);
      const n = Number(await P.poolCount());
      const out: PoolInfo[] = [];
      for (let i = 0; i < n; i++) {
        const [s, o, e, pp] = await Promise.all([P.pool(i), P.oracle(i), P.oracleExt(i), params.poolParams(i)]);
        const assetId = Number(s.x);
        const a = data.assets().find((t) => t.assetId === assetId);
        const x = BigInt(s.curveX), y = BigInt(s.curveU);
        out.push({
          pool: i, assetId, symbol: a?.symbol ?? `asset ${assetId}`, decimals: a?.decimals ?? 18, x, y, lpTotal: BigInt(s.lpTotal),
          spotWad: BigInt(o.spotWad), pOWad: BigInt(o.pOWad), low24Wad: BigInt(o.low24Wad), high24Wad: BigInt(o.high24Wad), pHiWad: BigInt(e.pHiWad),
          feeBps: Number(pp.feeBps), protocolFeeBps: Number(pp.protocolFeeBps), bornAt: Number(e.bornAt), depthUsd: y * 2n,
        });
      }
      return out;
    },

    /**
     * What the account holds, per token and per pool position, each valued in fUSD at its pool's current price (the
     * curve's mid price, no fee; fUSD at face value), and the total = the sum of those rows. A token with no priced
     * pool is listed with no value and named in `unpriced` (never given a made-up price).
     */
    async balances(account: string, pools?: PoolInfo[]): Promise<Balances> {
      const ps = pools ?? (await data.pools());
      const P = C.KeelPools ? new Contract(C.KeelPools, sdk.pools.POOLS_ABI, provider) : null;
      const assets: AssetRow[] = [];
      const unpriced: string[] = [];
      for (const t of data.assets()) {
        const s = await ledger.supplyOf(t.assetId, account);
        const amount = BigInt(s.amount ?? s[1]);
        const pool = ps.find((p) => p.assetId === t.assetId && p.x > 0n && p.y > 0n) ?? null;
        const valueUsd = t.assetId === FUSD ? amount : pool ? atSpot(amount, pool.x, pool.y) : null;
        if (valueUsd === null && amount > 0n) unpriced.push(t.symbol);
        assets.push({ assetId: t.assetId, symbol: t.symbol, decimals: t.decimals, amount, valueUsd, pool: pool?.pool ?? null });
      }
      const positions: PositionRow[] = [];
      if (P) {
        const ilfU = BigInt(await ledger.toAmount(FUSD, 10n ** 54n));
        for (const p of ps) {
          const lp = BigInt(await P.lpOf(p.pool, account));
          if (lp === 0n || p.lpTotal === 0n) continue;
          const s = await P.pool(p.pool);
          const ilfX = BigInt(await ledger.toAmount(p.assetId, 10n ** 54n));
          const st = { L: p.lpTotal, sharesX: BigInt(s.sharesX), sharesU: BigInt(s.sharesU), ilfX, ilfU, x: p.x, y: p.y, account: { lp } };
          const v = sdk.pools.positionValue(st, lp);
          positions.push({ pool: p.pool, assetId: p.assetId, symbol: p.symbol, decimals: p.decimals, lp, lpTotal: p.lpTotal, amountX: v.amountX, amountU: v.amountU, valueUsd: v.valueUsd, sharePct: v.shareBps / 100 });
        }
      }
      const totalUsd = [...assets.map((a) => a.valueUsd ?? 0n), ...positions.map((p) => p.valueUsd)].reduce((a, b) => a + b, 0n);
      return { assets, positions, totalUsd, unpriced };
    },

    /**
     * Measured earnings in pool `pool` over the last `periodSeconds` (by the chain's clock), for the account and for the
     * whole pool, from KeelPools' events only: Swapped (the LPs' part of each fee, by the account's LP share at that
     * moment, rebuilt from LiquidityChanged) and Folded (lenders' interest earned by the pool's reserves). The fUSD
     * figures value the fETH-side amounts at the pool's current price. Never a projection.
     */
    async earnings(account: string, pool: PoolInfo, periodSeconds: number): Promise<Earnings> {
      const pt = zeroPadValue("0x" + pool.pool.toString(16).padStart(2, "0"), 32);
      const ev = (n: string) => POOLS_IFACE.getEvent(n)!.topicHash;
      const [sw, lc, fo] = await Promise.all([
        logs(C.KeelPools, [ev("Swapped"), null, pt]),
        logs(C.KeelPools, [ev("LiquidityChanged"), null, pt]),
        logs(C.KeelPools, [ev("Folded"), pt]),
      ]);
      const times = new Map<number, number>();
      const tsOf = async (b: number) => { if (!times.has(b)) times.set(b, Number((await provider.getBlock(b)).timestamp)); return times.get(b)!; };
      const events: any[] = [];
      for (const l of [...sw, ...lc, ...fo]) {
        const p = safeParse(POOLS_IFACE, l);
        if (!p) continue;
        events.push({ name: p.name, args: p.args, blockNumber: Number(l.blockNumber), index: Number(l.index ?? l.logIndex ?? 0), timestamp: await tsOf(Number(l.blockNumber)) });
      }
      const toTs = await data.chainNow();
      const fromTs = toTs - periodSeconds;
      const r = sdk.pools.poolEarnings({ events, account, feeBps: pool.feeBps, protocolFeeBps: pool.protocolFeeBps, fromTs, toTs });
      const usdOf = (x: bigint, u: bigint) => u + atSpot(x, pool.x, pool.y);
      return {
        pool: pool.pool, periodSeconds, fromTs, toTs, swaps: r.swaps,
        mine: { feesX: r.feesX, feesU: r.feesU, feesUsd: usdOf(r.feesX, r.feesU), interestX: r.interestX, interestU: r.interestU, interestUsd: usdOf(r.interestX, r.interestU) },
        pool_: { feesX: r.poolFeesX, feesU: r.poolFeesU, feesUsd: usdOf(r.poolFeesX, r.poolFeesU), interestUsd: usdOf(r.poolInterestX, r.poolInterestU), volumeUsd: usdOf(r.volumeX, r.volumeU) },
      };
    },

    /**
     * What the wallet key alone can still move today. KeelLens.walletKeyToday when present; otherwise from
     * KeelPolicy.allowancesOf: the day allowance, the 30-day allowance and the all-sending daily total, whichever is
     * smallest. Both paths are capped by the balance (nothing can send more than the account has).
     */
    async walletKeyToday(account: string, balance?: bigint): Promise<Avail<WalletKeyToday>> {
      const bal = balance ?? BigInt((await ledger.supplyOf(FUSD, account)).amount);
      if (await lensLive()) {
        const r = await lens!.walletKeyToday(account);
        return { available: true, source: `KeelLens ${lensAddr}`, value: { toNewPeople: min(BigInt(r.toNewPeople), bal), toPayees: min(BigInt(r.toPayees), bal), swaps: BigInt(r.swaps), swapLoss: null, swapMonth: null, borrow: BigInt(r.borrow), newMonth: null, payeeMonth: null, totalDay: null } };
      }
      const a = allowancesOf(await policy.allowancesOf(account));
      return { available: true, source: "KeelPolicy.allowancesOf", value: {
        toNewPeople: min(a.eNewDay, a.eNewMonth, a.totalDay, bal), toPayees: min(a.ePayeeDay, a.ePayeeMonth, a.totalDay, bal),
        swaps: min(a.eSwapDay, a.eSwapMonth), swapLoss: min(a.eLossDay, a.eLossMonth), swapMonth: a.eSwapMonth,
        borrow: a.eBorrowLeft, newMonth: a.eNewMonth, payeeMonth: a.ePayeeMonth, totalDay: a.totalDay,
      } };
    },

    /**
     * Items waiting (held sends and withdrawals, payee saves, limit raises, safe-account changes), pending only.
     * The list comes from KeelLens.heldOf when present, else from KeelPolicy's Held events and heldItem(); the content
     * (needed to execute, and to say what the item is) always from the Held event.
     */
    async held(account: string): Promise<Avail<Held[]>> {
      const evs = await logsOf(account)(C.KeelPolicy, [topic(policyIface, "Held"), null, pad(account)]);
      const content = new Map<string, string>();
      for (const l of evs) { const p = policyIface.parseLog(l); if (p) content.set(String(p.args.heldId), p.args.content); }
      let items: Array<{ id: bigint; it: any }>;
      let source: string;
      if (await lensLive()) {
        const [ids, its] = await lens!.heldOf(account, 0, 50);
        items = ids.map((id: bigint, i: number) => ({ id: BigInt(id), it: its[i] }));
        source = `KeelLens ${lensAddr}`;
      } else {
        const ids = [...content.keys()].map(BigInt);
        const its = await Promise.all(ids.map((id) => policy.heldItem(id)));
        items = ids.map((id, i) => ({ id, it: its[i] }));
        source = "KeelPolicy Held events + heldItem";
      }
      const out = items.map(({ id, it }) => {
        const kind = Number(it.kind);
        const c = content.get(String(id)) ?? null;
        return { id, kind, state: Number(it.state), queuedAt: BigInt(it.queuedAt), readyAt: BigInt(it.readyAt), expiresAt: BigInt(it.expiresAt), content: c, what: decodeHeld(kind, c) };
      }).filter((h) => h.state === 1).sort((a, b) => Number(b.id - a.id));
      return { available: true, source, value: out };
    },

    /** Pending held sends/withdrawals (at most 8 at once), from KeelPolicy. */
    async pendingOutflows(account: string): Promise<number> { return (await policy.pendingOutflowsOf(account)).length; },

    /** Saved payees: names from PayeeSaved events, truth from KeelPolicy.payeeOf (the current list only). */
    async payees(account: string): Promise<Avail<Payee[]>> {
      const evs = await logsOf(account)(C.KeelPolicy, [topic(policyIface, "PayeeSaved"), pad(account)]);
      const seen = [...new Set(evs.map((l: any) => getAddress(policyIface.parseLog(l)!.args.payee)))] as string[];
      const infos = await Promise.all(seen.map((p) => policy.payeeOf(account, p)));
      const out = seen.map((p, i) => ({ address: p, activeAt: BigInt(infos[i].activeAt), rampEndsAt: BigInt(infos[i].rampEndsAt) })).filter((p) => p.activeAt > 0n);
      return { available: true, source: "KeelPolicy PayeeSaved events + payeeOf", value: out };
    },

    async isActivePayee(account: string, to: string): Promise<boolean> { return policy.isActivePayee(account, to); },
    async payeeOf(account: string, to: string): Promise<Payee> { const i = await policy.payeeOf(account, to); return { address: getAddress(to), activeAt: BigInt(i.activeAt), rampEndsAt: BigInt(i.rampEndsAt) }; },

    /** The chain's PQC key registry for an address. */
    async keyStatus(address: string): Promise<{ registered: boolean; algorithmId: number; publicKey: string; possessionProven: boolean }> {
      const [registered, algorithmId, publicKey, possessionProven] = await keyStatus.pqcKeyStatus(address);
      return { registered, algorithmId: Number(algorithmId), publicKey, possessionProven };
    },

    /** Whether `safe` has accepted `account` naming it as its safe account (KeelAccounts.acceptsAsSafe). */
    async acceptsAsSafe(safe: string, account: string): Promise<boolean> {
      return Boolean(await accounts.acceptsAsSafe(safe, account));
    },

    /** The account's deposit address and how much fUSD sits there, not credited yet. */
    async deposit(account: string): Promise<Avail<DepositInfo>> {
      if (!factory || !(await deployed(C.DepositBoxFactory))) return no("This deployment has no DepositBoxFactory, so there is no deposit address.");
      const box = getAddress(await factory.boxOf(account));
      const [waiting, code] = await Promise.all([fusdToken.balanceOf(box), provider.getCode(box)]);
      return { available: true, source: `DepositBoxFactory ${C.DepositBoxFactory}`, value: { box, waiting: BigInt(waiting), deployed: code !== "0x" } };
    },

    /** Claims and pay links this account created (open ones first), and claims waiting for it. */
    async claims(account: string): Promise<Avail<{ mine: Claim[]; forMe: Claim[] }>> {
      if (!desk || !(await deployed(C.ClaimDesk))) return no("This deployment has no ClaimDesk.");
      const [made, links, incoming] = await Promise.all([
        logsOf(account)(C.ClaimDesk, [topic(deskIface, "ClaimableCreated"), null, pad(account)]),
        logsOf(account)(C.ClaimDesk, [topic(deskIface, "LinkCreated"), null, pad(account)]),
        logsOf(account)(C.ClaimDesk, [topic(deskIface, "ClaimableCreated"), null, null, pad(account)]),
      ]);
      const read = async (l: any, link: boolean): Promise<Claim> => {
        const id = BigInt(deskIface.parseLog(l)!.args.id);
        const c = await desk.claimOf(id);
        return { id, from: c.from, to: c.to, amount: BigInt(c.amount), expiresAt: BigInt(c.expiresAt), state: Number(c.state), link };
      };
      const mine = [...(await Promise.all(made.map((l: any) => read(l, false)))), ...(await Promise.all(links.map((l: any) => read(l, true))))].sort((a, b) => Number(b.id - a.id));
      const forMe = (await Promise.all(incoming.map((l: any) => read(l, false)))).filter((c) => c.state === 1);
      return { available: true, source: "ClaimDesk events + claimOf", value: { mine, forMe } };
    },

    async claimOf(id: bigint): Promise<Claim | null> {
      if (!desk || !(await deployed(C.ClaimDesk))) return null;
      const c = await desk.claimOf(id);
      if (Number(c.state) === 0) return null;
      return { id, from: c.from, to: c.to, amount: BigInt(c.amount), expiresAt: BigInt(c.expiresAt), state: Number(c.state), link: c.to === ZeroAddress };
    },

    async fusdBalanceOf(address: string): Promise<bigint> { return BigInt(await fusdToken.balanceOf(address)); },
    async nativeBalance(address: string): Promise<bigint> { return BigInt(await provider.getBalance(address)); },

    /** Recent activity of the account from the contracts' events, newest first. */
    async activity(account: string): Promise<Activity[]> {
      const a = pad(account);
      const [acc, recv, pol, held, dep, desk1] = await Promise.all([
        logsOf(account)(C.KeelAccounts, [null, a]),
        logsOf(account)(C.KeelAccounts, [topic(accountsIface, "Sent"), null, a]),
        logsOf(account)(C.KeelPolicy, [[topic(policyIface, "PayeeSaved"), topic(policyIface, "PayeeRemoved"), topic(policyIface, "LimitsChanged"), topic(policyIface, "SafeAccountSet")], a]),
        logsOf(account)(C.KeelPolicy, [[topic(policyIface, "Held"), topic(policyIface, "HeldExecuted"), topic(policyIface, "HeldCancelled")], null, a]),
        logsOf(account)(C.KeelLedger, [topic(ledgerIface, "Deposited"), a]),
        C.ClaimDesk ? logsOf(account)(C.ClaimDesk, [topic(deskIface, "Claimed"), null, a]) : Promise.resolve([]),
      ]);
      const d = fusd.decimals;
      const out: Activity[] = [];
      const push = (l: any, what: string, by: Activity["by"] = "") => out.push({ block: Number(l.blockNumber), index: Number(l.index ?? l.logIndex ?? 0), tx: l.transactionHash, what, by });
      for (const l of acc) { const p = safeParse(accountsIface, l); if (p) push(l, accountWords(p, d, C), byWords(p.args.by)); }
      for (const l of recv) { const p = safeParse(accountsIface, l); if (p) push(l, `Received ${fmt(p.args.amount, d)} fUSD from ${short(p.args.account)}`); }
      for (const l of [...pol, ...held]) { const p = safeParse(policyIface, l); if (p) push(l, policyWords(p, d), p.name === "HeldCancelled" ? byWords(p.args.by) : ""); }
      for (const l of dep) { const p = safeParse(ledgerIface, l); if (!p) continue; const t = data.assets().find((x) => x.assetId === Number(p.args.asset)); const sym = t?.symbol ?? "fUSD", dd = t?.decimals ?? d; push(l, `Added ${dd === d ? fmt(p.args.amount, d) : fmt4(p.args.amount, dd)} ${sym} (deposit credited)`, "anyone"); }
      for (const l of desk1) { const p = safeParse(deskIface, l); if (p) push(l, `Claimed ${fmt(p.args.amount, d)} fUSD (claim ${p.args.id})`); }
      if (C.KeelPools) {
        const ev = (n: string) => POOLS_IFACE.getEvent(n)!.topicHash;
        const pl = await logsOf(account)(C.KeelPools, [[ev("Swapped"), ev("LiquidityChanged")], a]);
        const ps = await data.pools();
        for (const l of pl) {
          const p = safeParse(POOLS_IFACE, l);
          if (!p) continue;
          const pool = ps.find((x) => x.pool === Number(p.args.pool));
          const sym = pool?.symbol ?? "token", xd = pool?.decimals ?? 18;
          if (p.name === "Swapped") {
            const [inA, inD, outA, outD] = p.args.buyX ? ["fUSD", d, sym, xd] : [sym, xd, "fUSD", d];
            const am = (v: bigint, dd: number) => (dd === d ? fmt(v, d) : fmt4(v, dd));
            push(l, `Swapped ${am(p.args.amountIn, inD as number)} ${inA} for ${am(p.args.amountOut, outD as number)} ${outA}`, Number(p.args.mode) === 0 ? "wallet key" : "Approver");
          } else {
            push(l, `${p.args.add ? "Added to" : "Took out of"} the ${sym}/fUSD pool: ${fmt4(p.args.amountX, xd)} ${sym} + ${fmt(p.args.amountU, d)} fUSD`);
          }
        }
      }
      return out.sort((x, y) => y.block - x.block || y.index - x.index);
    },

    deployed,
    lensLive,
  };
  return data;
}
export type ChainData = ReturnType<typeof createChainData>;

function safeParse(iface: Interface, l: any) { try { return iface.parseLog(l); } catch { return null; } }

const fmt = (v: bigint, d: number) => {
  const s = (Number(v) / 10 ** d).toFixed(2);
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
};
/** A token amount with up to 4 decimals (rounded down), e.g. "0.0331". */
const fmt4 = (v: bigint, d: number) => {
  const s = BigInt(v), scale = 10n ** BigInt(d);
  const places = d >= 4 ? 4 : d;
  const frac = ((s % scale) * 10n ** BigInt(places)) / scale;
  return `${(s / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac.toString().padStart(places, "0")}`;
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const byWords = (by: any): Activity["by"] => (by === undefined || by === null ? "" : Number(by) === 1 ? "wallet key" : Number(by) === 2 || Number(by) === 3 ? "Approver" : Number(by) === 0 ? "" : "anyone");

function accountWords(ev: any, d: number, C: any): string {
  switch (ev.name) {
    case "Sent": return getAddress(ev.args.to) === getAddress(C.ClaimDesk ?? ZeroAddress) ? `Made a pay link for ${fmt(ev.args.amount, d)} fUSD` : `Sent ${fmt(ev.args.amount, d)} fUSD to ${short(ev.args.to)}`;
    case "Withdrawn": return `Withdrew ${fmt(ev.args.amount, d)} fUSD to ${short(ev.args.to)}`;
    case "SessionStarted": return "Logged in from this browser";
    case "SessionEnded": return "Logged out";
    case "Frozen": return "Account frozen";
    case "Unfrozen": return "Account unfrozen";
    case "AccountOpened": return "Account opened";
    case "SheetMoved": return "Recovery sheet used: everything moved to the safe account";
    case "NoncesInvalidated": return "Unused approvals cancelled";
    default: return ev.name;
  }
}

function policyWords(ev: any, d: number): string {
  switch (ev.name) {
    case "Held": {
      const w = decodeHeld(Number(ev.args.kind), ev.args.content);
      const base = heldKindWords(Number(ev.args.kind));
      if (w.kind === "send" || w.kind === "withdraw") return `${base}: ${fmt(w.amount, d)} fUSD to ${short(w.to)} is waiting 24 hours`;
      if (w.kind === "payee") return `Saved payee ${short(w.payee)} (usable 24 hours later)`;
      if (w.kind === "limits") return "Higher limits requested (wait 48 hours)";
      return `${base}: waiting`;
    }
    case "HeldExecuted": return `Waiting item ${ev.args.heldId} done (${heldKindWords(Number(ev.args.kind)).toLowerCase()})`;
    case "HeldCancelled": return `Waiting item ${ev.args.heldId} cancelled`;
    case "PayeeSaved": return `Payee ${short(ev.args.payee)} saved`;
    case "PayeeRemoved": return `Payee ${short(ev.args.payee)} removed`;
    case "LimitsChanged": return "Limits set";
    case "SafeAccountSet": return `Recovery sheet and safe account ${short(ev.args.safeAccount)} set`;
    default: return ev.name;
  }
}
