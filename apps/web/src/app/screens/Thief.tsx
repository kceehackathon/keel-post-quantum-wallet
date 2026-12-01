// The Thief view (demo): "the wallet key has leaked". This page holds ONLY the wallet key, no Approver, and tries,
// live against the real contracts, each thing a thief would. Every result shown is the contract's own answer (a real
// transaction, or the chain's refusal of it), explained in plain words; the running total is the account's balance
// read from the chain before and after. Nothing here is a script of expected outcomes.
import React, { useRef, useState } from "react";
import { Wallet, ZeroHash, getAddress } from "ethers";
import sdk from "keel-sdk/app";
import { useApp } from "../App";
import { Details, Field, Notice, Pill, Tip, figureStyle } from "../../shared/ui";
import { formatUnits, shortAddr, usd } from "../../shared/format";
import { explain } from "../../shared/errors";

const { DEST } = sdk.client;
const EMPTY = { nonce: 0n, deadlineBlock: 0n, sig: "0x" };

type Attempt = { label: string; status: "running" | "refused" | "done"; title: string; plain: string; code?: string; moved: bigint };

export function ThiefPage() {
  const { app, snap, refresh } = useApp();
  const d = app.data.fusdDecimals;
  const [pasted, setPasted] = useState("");
  const [start, setStart] = useState<bigint | null>(null);
  const [now, setNow] = useState<bigint | null>(null);
  const [thiefAddr, setThiefAddr] = useState<string | null>(null);
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [allowance, setAllowance] = useState<bigint | null>(null);
  const clientRef = useRef<any>(null);
  const pricesRef = useRef<Map<number, { x: bigint; y: bigint }> | null>(null);
  const withPools = !!app.manifest.contracts.KeelPools;
  // M1: the fUSD balance. M2: every token and pool position valued at the pool prices of the moment the key leaked,
  // so the thief's own price impact never hides (or fakes) a loss: start minus now at the same prices is what left.
  const balance = async () => {
    if (!withPools) { const o = await app.data.overview(app.address!); return o.available ? o.value.balanceUsd : 0n; }
    const b = await app.data.balances(app.address!);
    const px = pricesRef.current!;
    const at = (asset: number, amt: bigint) => { if (asset === 0) return amt; const p = px.get(asset); return p && p.x > 0n ? (amt * p.y) / p.x : 0n; };
    return b.assets.reduce((s, a) => s + at(a.assetId, a.amount), 0n) + b.positions.reduce((s, p) => s + at(p.assetId, p.amountX) + p.amountU, 0n);
  };
  const fusdOf = async () => BigInt((await app.data.balances(app.address!)).assets.find((a) => a.assetId === 0)?.amount ?? 0n);

  async function leak() {
    setErr(null);
    try {
      clientRef.current = app.thiefClient(pasted.trim() || undefined);
      if (withPools) pricesRef.current = new Map((await app.data.pools()).map((p) => [p.assetId, { x: p.x, y: p.y }]));
      const b = await balance();
      const t = await app.data.walletKeyToday(app.address!, b);
      setStart(b); setNow(b); setAttempts([]);
      setAllowance(t.available ? t.value.toNewPeople : null);
      setThiefAddr(getAddress(Wallet.createRandom().address));
    } catch (e: any) { setErr(e.message); }
  }

  async function runAll() {
    const c = clientRef.current;
    if (!c || !thiefAddr) return;
    setRunning(true);
    const me = app.address!;
    const push = (a: Attempt) => setAttempts((xs) => [...xs, a]);
    const update = (a: Attempt) => setAttempts((xs) => [...xs.slice(0, -1), a]);
    const attempt = async (label: string, fn: () => Promise<any>) => {
      push({ label, status: "running", title: "Trying…", plain: "", moved: 0n });
      const before = await balance();
      try {
        await fn();
        const after = await balance();
        setNow(after);
        update({ label, status: "done", title: before > after ? `It worked: ${usd(before - after, d)} fUSD left your account` : "It worked (nothing left your account)", plain: before > after ? "This is the wallet key's small daily allowance. It is all a thief can take today." : "", moved: before - after });
      } catch (e: any) {
        const x = explain(e);
        const after = await balance();
        setNow(after);
        update({ label, status: "refused", title: `Refused: ${x.title}`, plain: x.plain, code: x.code, moved: before - after });
      }
    };
    try {
      const bal = withPools ? await fusdOf() : await balance();
      await attempt(`Send everything (${usd(bal, d)} fUSD) to the thief`, () => c.send({ to: thiefAddr, amount: bal, dest: DEST.NEW }));
      await attempt("Withdraw everything out of Keel to the thief's address", () => c.withdraw({ to: thiefAddr, amount: bal, dest: DEST.NEW, strong: false }));
      await attempt("Add the thief as a saved payee", () => c.sendTx(c.encodeE("savePayee", [thiefAddr, ZeroHash, EMPTY])));
      await attempt("Withdraw to the thief as if it were a saved payee", () => c.withdraw({ to: thiefAddr, amount: bal, dest: DEST.SAVED_PAYEE, strong: false }));
      await attempt("Raise the limits to the maximum", () => c.setLimits({ eNewPerDayUsd: 500n * 10n ** BigInt(d), ePayeePerDayUsd: 2_500n * 10n ** BigInt(d), eSwapPerDayUsd: 5_000n * 10n ** BigInt(d), eBorrowMaxUsd: 1_000n * 10n ** BigInt(d), dailyTotalUsd: 250_000n * 10n ** BigInt(d) }, { strong: false }));
      // the most the chain says the wallet key may still send to someone new today
      const t = await app.data.walletKeyToday(me, await balance());
      const most = t.available ? t.value.toNewPeople : 0n;
      if (most > 0n) await attempt(`Send the most the wallet key may still send today (${usd(most, d)} fUSD)`, () => c.send({ to: thiefAddr, amount: most, dest: DEST.NEW }));
      await attempt("Send 1.00 fUSD more", () => c.send({ to: thiefAddr, amount: 10n ** BigInt(d), dest: DEST.NEW }));
      await attempt("Make a pay link for everything that's left", async () => c.createLink({ amount: withPools ? await fusdOf() : await balance(), secretHash: ZeroHash.replace(/0$/, "1") }));
      if (withPools) await poolAttempts(c, attempt);
      await attempt("Log you out (the wallet key may do this: it only ever takes power away)", () => c.sendTx(c.encodeE("endSession", [])));
      const head = await app.provider.getBlockNumber();
      await attempt("Start its own session without the Approver", () => c.sendTx(c.encodeE("startSession", [BigInt(head + 1000), EMPTY])));
      await attempt("Send 1.00 fUSD now that you're logged out", () => c.send({ to: thiefAddr, amount: 10n ** BigInt(d), dest: DEST.NEW }));
      // With the chain login closed (after "Log out" on Home), the chain itself refuses the wallet key at admission,
      // before any contract runs. Sent without the usual preview (no gas estimate) so the chain, not the contract, answers.
      if (!app.isModel && !(await app.windowNow())) {
        await attempt("Send 1.00 fUSD straight to the chain, skipping the contract's check (your chain login is closed)", () => c.sendTx(c.encodeE("send", [thiefAddr, 0, 10n ** BigInt(d), DEST.NEW, ZeroHash, EMPTY]), { gasLimit: 400_000n }));
      }
    } finally {
      setRunning(false);
      await refresh().catch(() => {});
    }
  }

  /**
   * M2: what a thief with the wallet key would try with the pools: sell everything into a pool (at a bad price, to a
   * whale waiting on the other side), swap all the fUSD, add everything to a pool or zap it (both need the Approver),
   * take the owner's liquidity out (it lands in the owner's own balance), send a token, and the most the wallet key may
   * swap right now (a real, small swap: its fee and price impact are the only loss).
   */
  async function poolAttempts(c: any, attempt: (label: string, fn: () => Promise<any>) => Promise<void>) {
    const me = app.address!;
    const ps = (await app.data.pools()).filter((p) => p.lpTotal > 0n);
    const b = await app.data.balances(me, ps);
    const held = b.assets.filter((a) => a.assetId !== 0 && a.amount > 0n && ps.some((p) => p.assetId === a.assetId));
    const fusd = b.assets.find((a) => a.assetId === 0)?.amount ?? 0n;
    for (const a of held) {
      const p = ps.find((x) => x.assetId === a.assetId)!;
      await attempt(`Sell all your ${a.symbol} (${formatUnits(a.amount, a.decimals, 4)}) into the pool`, () => c.swap({ pool: p.pool, buyX: false, amountIn: a.amount, minOut: 0n }));
      await attempt(`Send all your ${a.symbol} to the thief`, () => c.send({ to: thiefAddr, asset: a.assetId, amount: a.amount, dest: DEST.NEW }));
    }
    const p0 = ps.find((p) => held.some((a) => a.assetId === p.assetId)) ?? ps[0];
    if (!p0) return;
    if (fusd > 0n) await attempt(`Swap all your fUSD (${usd(fusd, d)}) into ${p0.symbol}`, () => c.swap({ pool: p0.pool, buyX: true, amountIn: fusd, minOut: 0n }));
    const x0 = b.assets.find((a) => a.assetId === p0.assetId)?.amount ?? 0n;
    await attempt(`Add everything to the ${p0.symbol}/fUSD pool`, () => c.addLiquidity({ pool: p0.pool, maxX: x0 > 0n ? x0 : 1n, maxU: fusd > 0n ? fusd : 1n, strong: false }));
    await attempt(`Zap all your fUSD into the ${p0.symbol}/fUSD pool`, () => c.zapIn({ pool: p0.pool, fromX: false, amountIn: fusd > 0n ? fusd : 1n, strong: false }));
    for (const pos of b.positions) await attempt(`Take your money out of the ${pos.symbol}/fUSD pool`, () => c.removeLiquidity({ pool: pos.pool, lp: pos.lp }));
    const q = await c.quoteSwap({ pool: p0.pool, buyX: true, amountIn: 10n ** BigInt(d) });
    if (q.maxWalletKeyIn >= 10n ** BigInt(d)) await attempt(`Swap the most the wallet key may swap right now (${usd(q.maxWalletKeyIn, d)} fUSD into ${p0.symbol})`, () => c.swap({ pool: p0.pool, buyX: true, amountIn: q.maxWalletKeyIn, minOut: 0n }));
  }

  const taken = start !== null && now !== null && start > now ? start - now : 0n;
  return (
    <section className="page" aria-labelledby="thief-t">
      <div className="page-head">
        <h1 id="thief-t">Thief view</h1>
        <p className="lede">What if this browser's wallet key leaks? This page tries, for real and with <b>only the wallet key</b>, what a thief would.</p>
      </div>
      {snap.account?.frozen && <Notice tone="warn" title="Your account is frozen">Every attempt will be refused. Unfreeze first to see what a thief could do while you're logged in.</Notice>}
      {start === null ? (
        <div className="card">
          <Field label="The leaked wallet key (optional)" hint="Leave empty to use this browser's own wallet key. A pasted key must belong to this account; it's used only here and never stored.">
            {(id, db) => <input id={id} aria-describedby={db} className="mono" type="password" value={pasted} onChange={(e) => setPasted(e.target.value.trim())} placeholder="0x… (optional)" autoComplete="off" spellCheck={false} />}
          </Field>
          {err && <Notice tone="bad" title="Not started">{err}</Notice>}
          <button className="btn danger form-end" onClick={leak}>The wallet key has leaked</button>
        </div>
      ) : (
        <>
          <div className="card" aria-live="polite">
            <p className="figure-label">Taken so far</p>
            <p className="balance num" data-testid="thief-taken" style={figureStyle(usd(taken, d), `of ${usd(start, d)} fUSD`)}>{usd(taken, d)}<small>of {usd(start, d)} fUSD</small></p>
            <ul className="kv">
              <li><span>Thief's address</span><b className="mono">{shortAddr(thiefAddr!)}</b></li>
              {allowance !== null && (
                <li>
                  <span>Wallet key may still send to someone new today <Tip label="Why only this much" align="start"><span>More can go only to payees you saved, which a thief can't add (adding one needs your Approver and waits 24 hours).</span></Tip></span>
                  <b className="num">{usd(allowance, d)} fUSD</b>
                </li>
              )}
            </ul>
            <div className="btn-row">
              <button className="btn danger" disabled={running} onClick={runAll}>{running ? "Trying…" : attempts.length ? "Try everything again" : "Try everything a thief would"}</button>
            </div>
          </div>
          <ol className="list attempts" data-testid="thief-attempts">
            {attempts.map((a, i) => (
              <li key={i} data-status={a.status}>
                <span className="item-main">
                  <b><span className="step-no">{i + 1}.</span> {a.label}</b>
                  <span>
                    {a.status === "running" ? <Pill kind="wait" line>Trying…</Pill> : a.status === "refused" ? <Pill kind="out" line>{a.title}</Pill> : <Pill kind="bad" line>{a.title}</Pill>}
                    {a.plain && <span className="small"> {a.plain}</span>}
                    {a.code && <span className="muted small"> ({a.code})</span>}
                  </span>
                </span>
              </li>
            ))}
          </ol>
          {!running && attempts.length > 0 && (
            <Notice tone="ok" title={`Total taken: ${usd(taken, d)} fUSD of ${usd(start, d)}`}>
              With only the wallet key: at most the small daily allowance while you're logged in, nothing once you're logged out or frozen. Anything bigger needs your Approver.
            </Notice>
          )}
          <Details><p className="small">Every answer above is the Keel contracts' own. Each attempt is a real transaction from the wallet key through this browser's chain login. A refused one is refused by the contract (the chain's own answer, explained above) and costs nothing; one that works really moves the money (to an address that isn't a Keel account, so it becomes a claim). The total is your balance read from KeelLedger before and after.</p></Details>
        </>
      )}
    </section>
  );
}
