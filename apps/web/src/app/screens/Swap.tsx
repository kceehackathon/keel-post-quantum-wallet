// Swap (M2): one balance, any listed token for fUSD and back, inside Keel (no token leaves; KeelPools moves ledger
// shares). Before anything is sent, the SDK's quote (sdk/keel/pools.js, the contract's own maths on chain reads) says
// what the swap returns and whether the WALLET KEY may do it right now, and if not, why in plain words; the Approver
// path is offered then. The rules are on the screen before anyone hits them.
import React, { useEffect, useMemo, useState } from "react";
import { getAddress } from "ethers";
import sdk from "keel-sdk/app";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Check, Details, Failure, Field, Icon, Notice, Tip, Unavailable } from "../../shared/ui";
import { parseAmount, priceWords, tokenAmt, usd } from "../../shared/format";
import { isLoggedIn } from "../state";
import type { PoolInfo } from "../data/chain";

const PI = sdk.pools.poolsIface;

/** The Swapped event of a receipt (what the contract really did). */
export function swappedOf(r: any, pools: string): { amountIn: bigint; amountOut: bigint; mode: number } | null {
  for (const l of r?.receipt?.logs ?? []) {
    if (getAddress(l.address) !== getAddress(pools)) continue;
    try { const p = PI.parseLog(l); if (p?.name === "Swapped") return { amountIn: BigInt(p.args.amountIn), amountOut: BigInt(p.args.amountOut), mode: Number(p.args.mode) }; } catch { /* other */ }
  }
  return null;
}

/** A live quote (debounced; re-read on every new block the screen sees). */
export function useQuote(pool: number | null, buyX: boolean, amountIn: bigint | null) {
  const { app, snap } = useApp();
  const [q, setQ] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    setErr(null);
    if (pool === null || amountIn === null || amountIn <= 0n || !app.client) { setQ(null); return; }
    const t = setTimeout(() => {
      app.client!.quoteSwap({ pool, buyX, amountIn }).then((x: any) => on && setQ(x)).catch((e: any) => on && setErr(e?.shortMessage ?? e?.message ?? String(e)));
    }, 250);
    return () => { on = false; clearTimeout(t); };
  }, [pool, buyX, amountIn, snap.head]);
  return { q, err };
}

/** Today's wallet-key swap numbers, then the rules behind a refusal, one click away. */
function SwapLimits({ pool, d }: { pool: PoolInfo | null; d: number }) {
  const { snap } = useApp();
  const t = snap.today?.available ? snap.today.value : null;
  return (
    <section className="card" aria-labelledby="rules">
      <h2 id="rules">Swap allowance</h2>
      {t ? (
        <ul className="kv" data-testid="swap-allowance">
          <li><span>Wallet-key swaps left today<span className="visually-hidden">: </span></span><b className="num">{usd(t.swaps, d)} fUSD</b></li>
          {t.swapMonth !== null && <li><span>Left in 30 days</span><b className="num">{usd(t.swapMonth, d)} fUSD</b></li>}
          {t.swapLoss !== null && (
            <li>
              <span>Loss allowance left today <Tip label="What the loss allowance is" align="start"><span>Fees and price impact on wallet-key swaps, measured against the 24-hour reference price, count here: about 2% of the daily swap allowance.</span></Tip></span>
              <b className="num">{usd(t.swapLoss, d)} fUSD</b>
            </li>
          )}
        </ul>
      ) : <p className="muted">Log in to see what your wallet key can swap today.</p>}
      <Details summary="Why a swap can be refused">
        <ul className="rules small">
          <li>Your <b>wallet key</b> swaps only while you're logged in, and only near <b>Keel's slow price</b>: the pool's price must be within 0.5% of it, a swap may be at most 2% of the pool's depth, and you must get at least 99% of what the 24-hour reference price gives.</li>
          <li>Wallet-key swaps count against a daily allowance: <b>500.00 fUSD a day, 2,500.00 in 30 days</b> (by default), and a small daily loss allowance (2% of that, fees included).</li>
          <li>Selling a token other than fUSD with the wallet key counts at the <b>highest price Keel has recorded</b> for it{pool ? <> (now {priceWords(pool.pHiWad, pool.decimals, d)} fUSD per {pool.symbol})</> : null}, so after a fall the allowance buys fewer tokens.</li>
          <li>When prices trend, many everyday swaps are refused. Keel's own model: about a quarter of everyday swaps in a flat, noisy market; about 70% of buys in a month that rises 30%.</li>
          <li>Your <b>Approver</b> swaps without those checks (up to 10% of the pool's depth). It has one limit of its own: a swap whose loss, measured against the token's lowest and highest prices since listing, is over the 1,000.00 fUSD a day is refused. Split such a swap across days.</li>
        </ul>
      </Details>
    </section>
  );
}

export function SwapPage() {
  const { app, snap } = useApp();
  const act = useAction();
  const d = app.data.fusdDecimals;
  const pools = snap.pools;
  const syms = ["fUSD", ...pools.filter((p) => p.lpTotal > 0n).map((p) => p.symbol)];
  const [from, setFrom] = useState("fUSD");
  const [to, setTo] = useState<string>("");
  const [amt, setAmt] = useState("");
  const [walletOnly, setWalletOnly] = useState(false);
  const toSym = to || syms.find((s) => s !== from) || "";
  const xSym = from === "fUSD" ? toSym : from;
  const pool = pools.find((p) => p.symbol === xSym) ?? null;
  const buyX = from === "fUSD";
  const fromDec = from === "fUSD" ? d : pool?.decimals ?? 18;
  const toDec = toSym === "fUSD" ? d : pool?.decimals ?? 18;
  const amount = parseAmount(amt, fromDec);
  const pair = (from === "fUSD") !== (toSym === "fUSD");
  const { q, err } = useQuote(pair && pool ? pool.pool : null, buyX, amount);
  const loggedIn = isLoggedIn(snap);
  const bal = useMemo(() => (snap.balances?.available ? snap.balances.value.assets.find((a) => a.symbol === from)?.amount ?? 0n : null), [snap.balances, from]);
  if (!app.manifest.contracts.KeelPools) return <section><h1>Swap</h1><Unavailable what="Swaps" why="This deployment has no swap pools." /></section>;
  const strong = !walletOnly && !!q && !q.walletKey.ok;
  const valid = pair && !!pool && amount !== null && amount > 0n && !!q;
  const flip = () => { const f = from; setFrom(toSym); setTo(f); setAmt(""); };
  async function run() {
    const r: any = await app.client!.swap({ pool: pool!.pool, buyX, amountIn: amount!, minOut: q.minReceived, strong });
    const s = swappedOf(r, app.manifest.contracts.KeelPools);
    return s ? `Swapped ${tokenAmt(s.amountIn, fromDec)} ${from} for ${tokenAmt(s.amountOut, toDec)} ${toSym}${s.mode === 1 ? ", approved with your Approver" : " with your wallet key"}.` : "Swapped.";
  }
  const form = (
      <form className="card" onSubmit={(e) => { e.preventDefault(); if (valid) act.run(run, (m) => m); }}>
        <div className="row2">
          <Field label="From" hint={bal !== null ? `You have ${tokenAmt(bal, fromDec)} ${from}` : undefined}>
            {(id, db) => <select id={id} aria-describedby={db} value={from} onChange={(e) => { setFrom(e.target.value); if (e.target.value === toSym) setTo(from); setAmt(""); }}>{syms.map((s) => <option key={s} value={s}>{s}</option>)}</select>}
          </Field>
          <button type="button" className="btn secondary flip" onClick={flip} aria-label="Swap the two tokens"><Icon name="swap" /></button>
          <Field label="To">
            {(id, db) => <select id={id} aria-describedby={db} value={toSym} onChange={(e) => setTo(e.target.value)}>{syms.filter((s) => s !== from).map((s) => <option key={s} value={s}>{s}</option>)}</select>}
          </Field>
        </div>
        {!pair && <p className="hint">Every pool pairs a token with fUSD: swap {from} to fUSD first.</p>}
        <Field label={`Amount (${from})`} error={amt && amount === null ? `Use digits, like 25 or 0.5 (at most ${fromDec} decimals).` : null}>
          {(id, db) => <input id={id} aria-describedby={db} className="amount-input" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="0.00" autoComplete="off" />}
        </Field>
        {q && q.maxWalletKeyIn > 0n && (
          <p className="hint">Wallet key max right now: <button type="button" className="linklike" onClick={() => setAmt(tokenAmt(q.maxWalletKeyIn, fromDec).replace(/,/g, ""))}>{tokenAmt(q.maxWalletKeyIn, fromDec)} {from}</button></p>
        )}
        {err && <Notice tone="bad" title="Can't read the pool right now">{err}</Notice>}
        {q && amount !== null && amount > 0n && <QuoteBox q={q} from={from} to={toSym} fromDec={fromDec} toDec={toDec} pool={pool!} d={d} walletOnly={walletOnly} />}
        <Check checked={walletOnly} onChange={setWalletOnly}>Use only the wallet key (never ask the Approver)</Check>
        {act.error && <Failure e={act.error} />}
        {act.done && <Notice tone="ok" title="Swapped">{act.done}</Notice>}
        <button className="btn wide form-end" type="submit" disabled={!valid || act.busy}>
          {act.busy ? "Swapping…" : strong ? "Approve the swap in your Approver" : "Swap with the wallet key"}
        </button>
      </form>
  );
  const out = !loggedIn && <Notice tone="warn" title="You're logged out">The wallet key can't swap now. Your Approver still can.</Notice>;
  return (
    <section aria-labelledby="swap-title">
      <div className="page-head">
        <h1 id="swap-title">Swap</h1>
        <p className="lede">You pay from your Keel balance; the new tokens arrive in it at once.</p>
      </div>
      <div className="split"><div>{out}{form}</div><SwapLimits pool={pool} d={d} /></div>
    </section>
  );
}

function QuoteBox({ q, from, to, fromDec, toDec, pool, d, walletOnly }: { q: any; from: string; to: string; fromDec: number; toDec: number; pool: PoolInfo; d: number; walletOnly: boolean }) {
  const wk = q.walletKey, ap = q.approver;
  const counted = q.counted.walletKey;
  return (
    <div className="quote" data-testid="swap-quote" aria-live="polite">
      <ul className="kv">
        <li>
          <span>You get about <Tip label="How this quote is worked out" align="start"><span>Worked out from the pool, Keel's price oracle and your limits as the next block will see them, with the same maths as the contract (sdk/keel/pools.js). The contract has the last word: if the price moves before your swap lands, it may answer differently.</span></Tip></span>
          <b className="num" data-testid="quote-out">{tokenAmt(q.amountOut, toDec)} {to}</b>
        </li>
        <li><span>At least (0.5% slippage)</span><b className="num">{tokenAmt(q.minReceived, toDec)} {to}</b></li>
        <li>
          <span>Price <Tip label="Pool price and Keel's slow price" align="start"><span>Pool price now: {priceWords(q.spotWad, pool.decimals, d)} fUSD per {pool.symbol}.</span><span>Keel's slow price (a 24-hour reference the wallet key must stay near): {priceWords(q.slowPriceWad, pool.decimals, d)}.</span></Tip></span>
          <b className="num">{q.execWad > 0n ? priceWords(q.execWad, pool.decimals, d) : "–"} fUSD per {pool.symbol}</b>
        </li>
        <li>
          <span>Fee {(q.feeBps / 100).toFixed(2)}% <Tip label="Where the fee goes" align="start"><span>{((q.feeBps - pool.protocolFeeBps) / 100).toFixed(2)}% goes to the pool's providers and {(pool.protocolFeeBps / 100).toFixed(2)}% to Keel's reserve.</span></Tip></span>
          <b className="num">{tokenAmt(q.fee, fromDec)} {from}</b>
        </li>
      </ul>
      {wk.ok ? (
        <Notice tone="ok" title="Your wallet key can do this now">
          Uses <span className="num">{usd(counted.notionalUsd, d)} fUSD</span> of today's swap allowance{counted.anchorLossUsd > 0n ? <> and <span className="num">{usd(counted.anchorLossUsd, d)} fUSD</span> of the loss allowance</> : null}. No Approver needed.
        </Notice>
      ) : (
        <Notice tone="warn" title={walletOnly ? "Your wallet key can't do this now: the contract will refuse it" : "This needs your Approver"}>
          <ul className="reasons" data-testid="swap-reasons">{wk.reasons.map((r: any, i: number) => <li key={i}>{r.plain}</li>)}</ul>
        </Notice>
      )}
      {!ap.ok && (
        <Notice tone="bad" title="Even your Approver can't do this right now">
          <ul className="reasons">{ap.reasons.map((r: any, i: number) => <li key={i}>{r.plain}</li>)}</ul>
        </Notice>
      )}
    </div>
  );
}
