import React, { useState } from "react";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Details, Failure, Field, Notice, Pill, Tip, Unavailable } from "../../shared/ui";
import { parseAmount, usd, whenWords } from "../../shared/format";
import { chainTimeToDate, isLoggedIn } from "../state";
import type { Held } from "../data/chain";

/** The most a borrowing limit can be set to (KeelPolicy.MAX_BORROW_LIMIT_FUSD); the contract enforces it too. */
const MAX_LIMIT_FUSD = 1_000_000;

/** "1 day 3 hours", "47 hours 12 minutes", "9 minutes": a wait, in everyday words. */
export function waitWords(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h >= 1) return `${h} hour${h === 1 ? "" : "s"}${m ? ` ${m} minute${m === 1 ? "" : "s"}` : ""}`;
  return `${Math.max(1, m)} minute${m <= 1 ? "" : "s"}`;
}

/** Borrowing: on or off, the limit, the room left under it, and any raise that is still waiting. */
export function BorrowPage() {
  const { app, snap } = useApp();
  const act = useAction();
  const d = app.data.fusdDecimals;
  const ov = snap.overview;
  const a = snap.account!;
  const [draft, setDraft] = useState("");
  if (!ov?.available) {
    return <div className="page"><div className="page-head"><h1>Borrowing</h1></div><section className="card"><Unavailable what="Your borrowing limit" why={ov && !ov.available ? ov.why : "Reading…"} /></section></div>;
  }
  const limit = ov.value.limits.eBorrowMaxUsd;
  const room = ov.value.allowances.eBorrowLeft;
  const now = BigInt(a.chainNow);
  const loggedIn = isLoggedIn(snap);
  const pending: Held[] = snap.held?.available ? snap.held.value.filter((h) => h.what.kind === "limits" && h.what.limits.eBorrowMaxUsd > limit) : [];
  const next = draft === "" ? null : parseAmount(draft, d);
  const max = BigInt(MAX_LIMIT_FUSD) * 10n ** BigInt(d);
  const valid = next !== null && next <= max && next !== limit;
  const raise = valid && next! > limit;
  const lend = !!app.manifest.contracts.KeelCredit;

  return (
    <div className="page">
      <div className="page-head"><h1>Borrowing</h1></div>
      <section className="card" aria-labelledby="bw">
        <div className="card-title">
          <div className="head">
            <h2 id="bw">Your borrowing limit</h2>
            <Tip label="What the borrowing limit is" align="start">
              <span>The most debt your account can ever have, with any key. New accounts start at 0, so nothing can be borrowed until you raise it.</span>
            </Tip>
          </div>
          {limit > 0n ? <Pill kind="in">On</Pill> : <Pill kind="out">Off</Pill>}
        </div>
        <p>Borrowing is <b>{limit > 0n ? "on" : "off"}</b> for your account.</p>
        <ul className="kv" data-testid="borrow-numbers">
          <li><span>Limit now</span><b data-testid="borrow-limit">{usd(limit, d)} fUSD</b></li>
          <li><span>Room left to borrow</span><b data-testid="borrow-room">{usd(room, d)} fUSD</b></li>
        </ul>
        {!lend && <Notice tone="info" title="This release cannot lend yet">Borrowing and repaying aren't available in this deployment. Your limit is saved for when they are.</Notice>}
      </section>

      <section className="card" aria-labelledby="bp">
        <div className="head">
          <h2 id="bp">Raise waiting</h2>
          <Tip label="How a raise works" align="start">
            <span>A raise needs your Approver and takes effect only after 48 hours. Until then you can cancel it, so if it wasn't you, there is time to stop it. The wallet key may cancel 3 times in 30 days; the Approver has no such limit.</span>
          </Tip>
        </div>
        {act.error && <Failure e={act.error} />}
        {act.done && <Notice tone="ok" title="Done">{act.done}</Notice>}
        {pending.length === 0 ? <p className="muted" data-testid="borrow-no-pending">No raise is waiting.</p> : (
          <ul className="list" data-testid="borrow-pending">
            {pending.map((h) => {
              const ready = h.readyAt <= now;
              const target = h.what.kind === "limits" ? h.what.limits.eBorrowMaxUsd : 0n;
              return (
                <li key={String(h.id)} className="held">
                  <span className="item-main">
                    <span><b>Raise the limit to {usd(target, d)} fUSD</b><span className="muted small"> · item {String(h.id)}</span></span>
                    <span>{ready
                      ? <Pill kind="in">Ready: anyone can run it now</Pill>
                      : <Pill kind="wait"><span data-testid="borrow-countdown">Takes effect in {waitWords(Number(h.readyAt - now))}</span> ({whenWords(chainTimeToDate(h.readyAt, snap))})</Pill>}</span>
                  </span>
                  <span className="item-actions">
                    {ready && h.content && !a.frozen && <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.execute(h.id, h.content), () => "The new limit is in effect.")}>Run it now</button>}
                    {loggedIn && <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.cancel(h.id), () => `Raise ${h.id} cancelled. Your limit stays ${usd(limit, d)} fUSD.`)}>Cancel the raise</button>}
                    <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.cancelWithApprover(h.id), () => `Raise ${h.id} cancelled with your Approver.`)}>Cancel with Approver</button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        <p className="hint">A raise waits 48 hours, so you can cancel it if it wasn't you.</p>
      </section>

      <section className="card" aria-labelledby="bs">
        <h2 id="bs">Change the limit</h2>
        <form onSubmit={(e) => { e.preventDefault(); if (valid) act.run(async () => { const r = await app.client!.setBorrowLimit(next!); setDraft(""); return r; }, (r: any) => (r.raise ? `Raise requested: it takes effect in 48 hours unless you cancel it. Until then your limit stays ${usd(limit, d)} fUSD.` : `Lowered to ${usd(next!, d)} fUSD. It applies now.`)); }}>
          <Field label="New limit (fUSD)" hint={`At most ${usd(max, d)}. Lowering works at once; raising waits 48 hours.`} error={draft !== "" && (next === null || next > max) ? "Enter an amount between 0 and the most allowed." : null}>
            {(id, db) => <input id={id} aria-describedby={db} inputMode="decimal" value={draft} onChange={(e) => setDraft(e.target.value.trim())} placeholder={usd(limit, d).replace(/,/g, "")} />}
          </Field>
          <div className="btn-row">
            <button className="btn" type="submit" disabled={!valid || act.busy || a.frozen}>{raise ? "Request the raise with your Approver" : "Lower now"}</button>
            {limit > 0n && <button className="btn secondary" type="button" disabled={act.busy || a.frozen} onClick={() => act.run(() => app.client!.setBorrowLimit(0n), () => "Borrowing is off. It applies now.")}>Switch borrowing off</button>}
          </div>
          {!loggedIn && <p className="hint">Log in to lower or cancel with the wallet key.</p>}
        </form>
        <Details><p className="small">The limit is KeelPolicy's eBorrowMaxUsd for your account. A raise is KeelAccounts.setLimits signed by your Approver (the other four limits stay as they are) and held for 48 hours; a lowering is the same call from the wallet key and applies at once.</p></Details>
      </section>
    </div>
  );
}
