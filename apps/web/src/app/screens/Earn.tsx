// Earn (M2): put two tokens into a pool. Every figure is read from the chain: the pool's depth and price (KeelPools),
// your position (what removing it would return now, KeelPools' own maths), and MEASURED earnings over a stated period
// from KeelPools' events (swap fees by your share at the time of each swap; lenders' interest folded into the pool).
// No projected or promised yield. Adding (and zapping) needs the Approver; removing works with the wallet key.
import React, { useEffect, useState } from "react";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Details, Failure, Field, Notice, Tip, Unavailable } from "../../shared/ui";
import { parseAmount, priceWords, tokenAmt, usd } from "../../shared/format";
import { isLoggedIn } from "../state";
import type { Earnings, PoolInfo, PositionRow } from "../data/chain";

const PERIODS: Array<[string, number]> = [["24h", 24 * 3600], ["7d", 7 * 24 * 3600]];

/** Measured earnings for both periods, re-read on every new block the screen sees. */
function useEarnings(pool: PoolInfo) {
  const { app, snap } = useApp();
  const [e, setE] = useState<Record<string, Earnings> | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    Promise.all(PERIODS.map(([, s]) => app.data.earnings(app.address!, pool, s)))
      .then((xs) => on && setE(Object.fromEntries(xs.map((x, i) => [PERIODS[i][0], x]))))
      .catch((x: any) => on && setErr(x?.shortMessage ?? x?.message ?? String(x)));
    return () => { on = false; };
  }, [pool.pool, snap.head]);
  return { e, err };
}

export function EarnPage() {
  const { app, snap } = useApp();
  if (!app.manifest.contracts.KeelPools) return <section><h1>Earn</h1><Unavailable what="Pools" why="This deployment has no swap pools." /></section>;
  const pools = snap.pools.filter((p) => p.lpTotal > 0n);
  return (
    <section className="page" aria-labelledby="earn-title">
      <div className="page-head">
        <h1 id="earn-title">Earn</h1>
        <p className="lede">Add a token and fUSD to a pool and earn a share of its fees. Figures are measured on chain; there is no promised rate.</p>
      </div>
      <Notice tone="warn" title="The risk">
        A pool holds both tokens. When the price moves, you can end up with less than if you had kept them, and fees may not make up for it. You can take your money out at any time, at the price of the moment.
      </Notice>
      {pools.length === 0 ? <p className="muted">No pool has liquidity yet.</p> : pools.map((p) => <PoolCard key={p.pool} pool={p} />)}
    </section>
  );
}

function PoolCard({ pool }: { pool: PoolInfo }) {
  const { app, snap } = useApp();
  const d = app.data.fusdDecimals;
  const pos = snap.balances?.available ? snap.balances.value.positions.find((x) => x.pool === pool.pool) ?? null : null;
  const { e, err } = useEarnings(pool);
  return (
    <section className="card" aria-labelledby={`pool-${pool.symbol}`} data-testid={`pool-${pool.symbol}`}>
      <div className="card-title">
        <h2 id={`pool-${pool.symbol}`}>{pool.symbol}/fUSD pool</h2>
        <span className="small muted">pool {pool.pool}</span>
      </div>
      <ul className="kv">
        <li><span>In the pool</span><b className="num" data-testid="pool-depth">{tokenAmt(pool.x, pool.decimals)} {pool.symbol} + {usd(pool.y, d)} fUSD</b></li>
        <li><span>Pool size</span><b className="num">{usd(pool.depthUsd, d)} fUSD</b></li>
        <li>
          <span>Price <Tip label="Pool price and Keel's slow price" align="start"><span>Keel's slow price (a 24-hour reference): {priceWords(pool.pOWad, pool.decimals, d)} fUSD per {pool.symbol}.</span></Tip></span>
          <b className="num">{priceWords(pool.spotWad, pool.decimals, d)} fUSD per {pool.symbol}</b>
        </li>
        <li>
          <span>Swap fee <Tip label="Where the swap fee goes" align="start"><span>{((pool.feeBps - pool.protocolFeeBps) / 100).toFixed(2)}% stays in the pool, {(pool.protocolFeeBps / 100).toFixed(2)}% goes to Keel's reserve.</span></Tip></span>
          <b className="num">{(pool.feeBps / 100).toFixed(2)}%</b>
        </li>
      </ul>

      <div className="head">
        <h3>Earned, measured from the chain</h3>
        <Tip label="How earnings are measured" align="start">
          <span>In fUSD; fees paid in {pool.symbol} are valued at the pool's price now. Your fees are the pool's fee on each swap times your share of the pool at that moment.</span>
          <span>Interest is zero: nobody can borrow in this release, so the pool's reserves earn no interest yet.</span>
        </Tip>
      </div>
      {err && <Notice tone="bad" title="Can't read the pool's events right now">{err}</Notice>}
      {!e ? <p className="muted">Reading the pool's events…</p> : (
        <div className="table-wrap">
        <table className="earn" data-testid={`earn-${pool.symbol}`}>
          <thead><tr><th>Last</th><th>Swaps</th><th>Fees, whole pool</th><th>Your fees</th><th>Your interest</th><th>You earned</th></tr></thead>
          <tbody>
            {PERIODS.map(([k]) => {
              const x = e[k];
              return (
                <tr key={k} data-testid={`earn-${pool.symbol}-${k}`}>
                  <th scope="row">{k === "24h" ? "24 hours" : "7 days"}</th>
                  <td className="num">{x.swaps}</td>
                  <td className="num">{usd(x.pool_.feesUsd, d)}</td>
                  <td className="num" data-testid="fees">{usd(x.mine.feesUsd, d)}</td>
                  <td className="num" data-testid="interest">{usd(x.mine.interestUsd, d)}</td>
                  <td className="num" data-testid="total">{usd(x.mine.feesUsd + x.mine.interestUsd, d)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      )}
      <h3>Your position</h3>
      {pos ? <Position pool={pool} pos={pos} /> : <p className="muted" data-testid="no-position">You have nothing in this pool.</p>}
      <AddForm pool={pool} />
      <ZapForm pool={pool} />
    </section>
  );
}

function Position({ pool, pos }: { pool: PoolInfo; pos: PositionRow }) {
  const { app, snap } = useApp();
  const act = useAction();
  const d = app.data.fusdDecimals;
  const [pct, setPct] = useState(100);
  const lp = (pos.lp * BigInt(pct)) / 100n;
  const [q0, setQ] = useState<any>(null);
  useEffect(() => {
    let on = true;
    if (lp === 0n) { setQ(null); return; }
    app.client!.quoteRemove({ pool: pool.pool, lp }).then((x: any) => on && setQ({ ...x, forLp: lp })).catch(() => on && setQ(null));
    return () => { on = false; };
  }, [lp, snap.head]);
  // a quote is used only for the amount it was made for (a click right after changing 25/50/100% waits for it)
  const q = q0 && q0.forLp === lp ? q0 : null;
  const strong = !!q && !q.ok;
  const loggedIn = isLoggedIn(snap);
  return (
    <div data-testid="position">
      <ul className="kv">
        <li><span>Your share of the pool</span><b className="num">{pos.sharePct.toFixed(2)}% ({pos.lp.toString()} units)</b></li>
        <li><span>If you took it all out now</span><b className="num" data-testid="position-amounts">{tokenAmt(pos.amountX, pool.decimals)} {pool.symbol} + {usd(pos.amountU, d)} fUSD</b></li>
        <li><span>Worth now (at the pool's price)</span><b className="num" data-testid="position-value">{usd(pos.valueUsd, d)} fUSD</b></li>
      </ul>
      <div className="seg" role="group" aria-label="How much to take out">
        {[25, 50, 100].map((p) => <button key={p} type="button" aria-pressed={pct === p} onClick={() => setPct(p)}>{p}%</button>)}
      </div>
      {q && (q.ok
        ? <p className="hint" role="status">Your wallet key can take this out now: {tokenAmt(q.amountX, pool.decimals)} {pool.symbol} + {usd(q.amountU, d)} fUSD into your balance. Uses {usd(q.notionalUsd, d)} fUSD of today's swap allowance.</p>
        : <Notice tone="warn" title="Taking this much out needs your Approver"><ul className="reasons">{q.reasons.map((r: any, i: number) => <li key={i}>{r.plain}</li>)}</ul><p className="small">Take out less, or approve it. (With the wallet key, the {pool.symbol} part counts at the highest price Keel has recorded.)</p></Notice>)}
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title="Taken out">{act.done}</Notice>}
      <div className="btn-row">
        <button className="btn" disabled={act.busy || !q || lp === 0n || (!strong && !loggedIn)} onClick={() => act.run(() => app.client!.removeLiquidity({ pool: pool.pool, lp, minX: (q.amountX * 99n) / 100n, minU: (q.amountU * 99n) / 100n, strong }), () => `Took ${pct}% out of the ${pool.symbol}/fUSD pool into your balance.`)}>
          {strong ? "Remove with your Approver" : "Remove with the wallet key"}
        </button>
      </div>
    </div>
  );
}

function AddForm({ pool }: { pool: PoolInfo }) {
  const { app, snap } = useApp();
  const act = useAction();
  const d = app.data.fusdDecimals;
  const [amt, setAmt] = useState("");
  const u = parseAmount(amt, d);
  // the X side at the pool's ratio, with 0.5% headroom (the contract takes only what the fUSD side needs)
  const xNeed = u !== null && pool.y > 0n ? (u * pool.x * 1005n) / (pool.y * 1000n) + 1n : null;
  const [q, setQ] = useState<any>(null);
  useEffect(() => {
    let on = true;
    if (u === null || u === 0n || xNeed === null) { setQ(null); return; }
    const t = setTimeout(() => app.client!.quoteAdd({ pool: pool.pool, maxX: xNeed, maxU: u }).then((x: any) => on && setQ({ ...x, forU: u })).catch(() => on && setQ(null)), 250);
    return () => { on = false; clearTimeout(t); };
  }, [u, snap.head]);
  const valid = !!q && q.ok && q.forU === u;
  return (
    <form className="subcard" onSubmit={(e) => { e.preventDefault(); if (valid) act.run(() => app.client!.addLiquidity({ pool: pool.pool, maxX: xNeed!, maxU: u!, minLP: (q.lp * 99n) / 100n }), () => `Added about ${tokenAmt(q.amountX, pool.decimals)} ${pool.symbol} + ${usd(q.amountU, d)} fUSD to the pool.`); }}>
      <div className="head">
        <h3>Add to this pool <span className="muted small">(needs your Approver)</span></h3>
        <Tip label="Why adding needs your Approver" align="start">
          <span>Adding always needs your Approver: the wallet key alone can never add, so a stolen wallet key can't put your money where price moves could take it. Taking it out again works with the wallet key.</span>
        </Tip>
      </div>
      <Field label="fUSD to add" hint={xNeed !== null ? `Plus about ${tokenAmt(xNeed, pool.decimals)} ${pool.symbol}, at the pool's ratio.` : `You add fUSD and ${pool.symbol} in the pool's ratio.`}>
        {(id, db) => <input id={id} aria-describedby={db} inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="0.00" autoComplete="off" />}
      </Field>
      {q && (q.ok
        ? <p className="hint" role="status">Adds {tokenAmt(q.amountX, pool.decimals)} {pool.symbol} + {usd(q.amountU, d)} fUSD for {q.lp.toString()} units. Counts {usd(q.anchorLossUsd, d)} fUSD of your Approver's 1,000.00 a day ({usd(snap.overview?.available ? snap.overview.value.allowances.qStrangerDay : 0n, d)} left today): what it would lose if the price went back to its lowest or highest since listing.</p>
        : <Notice tone="warn" title="This add would be refused"><ul className="reasons" data-testid="add-reasons">{q.reasons.map((r: any, i: number) => <li key={i}>{r.plain}</li>)}</ul></Notice>)}
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title="Added">{act.done}</Notice>}
      <button className="btn" type="submit" disabled={!valid || act.busy}>Add with your Approver</button>
    </form>
  );
}

function ZapForm({ pool }: { pool: PoolInfo }) {
  const { app, snap } = useApp();
  const act = useAction();
  const d = app.data.fusdDecimals;
  const [fromX, setFromX] = useState(false);
  const [amt, setAmt] = useState("");
  const dec = fromX ? pool.decimals : d;
  const sym = fromX ? pool.symbol : "fUSD";
  const a = parseAmount(amt, dec);
  const [q, setQ] = useState<any>(null);
  useEffect(() => {
    let on = true;
    if (a === null || a === 0n) { setQ(null); return; }
    const t = setTimeout(() => app.client!.quoteZap({ pool: pool.pool, fromX, amountIn: a }).then((x: any) => on && setQ({ ...x, forA: a, forX: fromX })).catch(() => on && setQ(null)), 250);
    return () => { on = false; clearTimeout(t); };
  }, [a, fromX, snap.head]);
  return (
    <form className="subcard" onSubmit={(e) => { e.preventDefault(); if (q?.ok) act.run(() => app.client!.zapIn({ pool: pool.pool, fromX, amountIn: a!, minLP: (q.lp * 99n) / 100n }), () => `Zapped ${tokenAmt(a!, dec)} ${sym} into the pool.`); }}>
      <div className="head">
        <h3>Zap: add with one token <span className="muted small">(needs your Approver)</span></h3>
        <Tip label="How a zap works" align="start">
          <span>A zap swaps half of what you put in into the other token, then adds both. Its own swap moves the price, so a zap larger than about 0.25% of the pool's depth is refused; split a big one into several.</span>
        </Tip>
      </div>
      <div className="seg" role="group" aria-label="Zap with">
        {[false, true].map((x) => <button key={String(x)} type="button" aria-pressed={fromX === x} onClick={() => setFromX(x)}>{x ? pool.symbol : "fUSD"}</button>)}
      </div>
      <Field label="Zap amount" hint={q ? `The largest zap that would pass right now: ${tokenAmt(q.maxIn, dec)} ${sym}.` : undefined}>
        {(id, db) => <input id={id} aria-describedby={db} inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="0.00" autoComplete="off" />}
      </Field>
      {q && (q.ok
        ? <p className="hint" role="status">About {q.lp.toString()} pool units. Counts {usd(q.anchorLossUsd, d)} fUSD of your Approver's 1,000.00 a day.</p>
        : <Notice tone="warn" title="This zap would be refused"><ul className="reasons" data-testid="zap-reasons">{q.reasons.map((r: any, i: number) => <li key={i}>{r.plain}</li>)}</ul></Notice>)}
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title="Zapped">{act.done}</Notice>}
      <button className="btn" type="submit" disabled={!q?.ok || q.forA !== a || q.forX !== fromX || act.busy}>Zap with your Approver</button>
      <Details><p className="small">The figures come from the pool's state and your limits with the same maths as the contract (sdk/keel/pools.js). The contract has the last word.</p></Details>
    </form>
  );
}
