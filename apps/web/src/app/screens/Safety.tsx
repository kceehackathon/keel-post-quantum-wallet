import React, { useState } from "react";
import { ZeroAddress, getAddress, isAddress } from "ethers";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Details, Failure, Field, Icon, Notice, Pill, Tip, Unavailable } from "../../shared/ui";
import { approverLocation, config } from "../../shared/config";
import { parseAmount, shortAddr, usd, whenWords } from "../../shared/format";
import { explain } from "../../shared/errors";
import { chainTimeToDate, isLoggedIn } from "../state";
import standIns from "../../../config/local.standins.json";

export function Safety() {
  return (
    <div className="page">
      <div className="page-head"><h1>Safety</h1></div>
      <FreezeCard />
      <PayeesCard />
      <LimitsCard />
      <SheetCard />
      <HowSafe />
      <WhatRunsWhere />
    </div>
  );
}

function FreezeCard() {
  const { app, snap } = useApp();
  const act = useAction();
  const a = snap.account!;
  const loggedIn = isLoggedIn(snap);
  const [note, setNote] = useState<string | null>(null);
  // The freeze itself always stands; say plainly whether the chain login was closed too (that needs fees and the Approver).
  const frozenNote = (r: { windowClosed: boolean; closeError?: any }) => r.windowClosed
    ? "Your account is frozen and this browser's chain login is closed."
    : r.closeError
      ? `Your account is frozen. The chain login is still open (closing it did not go through: ${explain(r.closeError).title.toLowerCase()}), but nothing can leave a frozen account.`
      : "Your account is frozen.";
  return (
    <section className="card" aria-labelledby="fz">
      <div className="card-title"><h2 id="fz">Freeze and log out</h2>{a.frozen ? <Pill kind="frozen">Frozen</Pill> : loggedIn ? <Pill kind="in">Logged in</Pill> : <Pill kind="out">Logged out</Pill>}</div>
      {act.error && <Failure e={act.error} />}
      {note && <Notice tone="ok" title="Done">{note}</Notice>}
      {a.frozen ? (
        <>
          <p>Nothing can leave your account. You can still cancel waiting items with your Approver and use your recovery sheet.</p>
          <button className="btn" disabled={act.busy} onClick={() => act.run(() => app.client!.unfreeze(), () => { setNote("Unfrozen. Log in again to use the wallet key."); return null; })}>Unfreeze with your Approver</button>
        </>
      ) : loggedIn ? (
        <>
          <p>Think someone has this browser's wallet key? <b>Freeze</b> stops everything at once. Only your Approver can unfreeze.</p>
          <div className="btn-row">
            <button className="btn danger" disabled={act.busy} onClick={() => act.run(() => app.client!.freezeNow(), (r) => { setNote(frozenNote(r)); return null; })}><span className="glyph">❄</span> Freeze now</button>
            <button className="btn secondary" disabled={act.busy} onClick={() => act.run(() => app.client!.logoutNow(), (r) => { setNote(r.windowClosed ? "Logged out. The wallet key can't move anything now." : "Logged out of Keel. The chain login is still open until it expires, but the wallet key can't move anything without a Keel session."); return null; })}>Log out</button>
          </div>
          <Details><p className="small">Freezing needs only the wallet key (KeelAccounts.freeze()); then your Approver is asked to close this browser's chain login too. Log out = endSession(), then the same close. If you don't approve the close, the freeze or log-out has already taken effect.</p></Details>
        </>
      ) : (
        <>
          <p>You're logged out: the wallet key can't move anything. Freezing also stops waiting items from running.</p>
          <div className="btn-row">
            <button className="btn" disabled={act.busy} onClick={() => act.run(() => app.client!.login(), () => { setNote("Logged in."); return null; })}>Log in from this browser</button>
            <button className="btn danger-quiet" disabled={act.busy} onClick={() => act.run(() => app.client!.freezeNow(), (r) => { setNote(frozenNote(r)); return null; })}><span className="glyph">❄</span> Freeze now</button>
          </div>
          {snap.window && (
            <Notice tone="warn">
              <p>Your Keel session ended, but this browser's chain login is still open (someone with the wallet key may have logged you out). Close it with your Approver so QoreChain itself refuses the wallet key too.</p>
              <div className="btn-row">
                <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.closeLogin(), () => { setNote("This browser's chain login is closed. QoreChain now refuses every transaction from the wallet key."); return null; })}>Close the chain login</button>
              </div>
            </Notice>
          )}
        </>
      )}
    </section>
  );
}

function PayeesCard() {
  const { app, snap } = useApp();
  const act = useAction();
  const [addr, setAddr] = useState("");
  const loggedIn = isLoggedIn(snap);
  const ok = isAddress(addr);
  const now = BigInt(snap.account!.chainNow);
  const d = app.data.fusdDecimals;
  const lim = snap.overview?.available ? snap.overview.value.limits.ePayeePerDayUsd : null;
  async function save() {
    const r: any = await app.client!.savePayee({ payee: addr });
    const p = await app.data.payeeOf(app.address!, addr);
    return `Saved ${shortAddr(addr)}. It becomes usable ${whenWords(chainTimeToDate(p.activeAt, snap))} (24 hours after the chain included it, transaction ${shortAddr(r.hash)}). For its first 7 days, at most 2,000.00 fUSD a day can go to it with your Approver.`;
  }
  return (
    <section className="card" aria-labelledby="py">
      <div className="head">
        <h2 id="py">Saved payees</h2>
        <Tip label="How saved payees work" align="start">
          <span>Your wallet key alone can send to saved payees (up to {lim !== null ? usd(lim, d) : "500.00"} fUSD a day in all) and withdraw to them.</span>
          <span>Adding one needs your Approver, and a new payee always waits 24 hours, so a thief can't add one and use it at once.</span>
        </Tip>
      </div>
      <p className="hint">Your wallet key can pay these on its own. New payees wait 24 hours.</p>
      {snap.payees?.available ? (
        snap.payees.value.length === 0 ? <p className="muted">No saved payees yet.</p> : (
          <ul className="list" data-testid="payees">
            {snap.payees.value.map((p) => {
              const usable = p.activeAt <= now;
              return (
                <li key={p.address}>
                  <span className="item-row">
                    <span className="mono">{shortAddr(p.address)}</span>
                    {usable ? <Pill kind="in">Usable now</Pill> : <Pill kind="wait">Saved payee: usable {whenWords(chainTimeToDate(p.activeAt, snap))}</Pill>}
                  </span>
                  <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.removePayee(p.address), () => "Removed.")}>Remove</button>
                </li>
              );
            })}
          </ul>
        )
      ) : <Unavailable what="The list of saved payees" why={snap.payees && !snap.payees.available ? snap.payees.why : "Reading…"} />}
      <form onSubmit={(e) => { e.preventDefault(); if (ok) act.run(save, (m) => m); }}>
        <Field label="Save a new payee" hint="Needs your Approver, which shows the full address." error={addr && !ok ? "That isn't a complete 0x address." : null}>
          {(id, db) => <input id={id} aria-describedby={db} className="mono" value={addr} onChange={(e) => setAddr(e.target.value.trim())} placeholder="0x…" spellCheck={false} />}
        </Field>
        {act.error && <Failure e={act.error} />}
        {act.done && <Notice tone="ok" title="Payee saved">{act.done}</Notice>}
        <button className="btn" type="submit" disabled={!ok || act.busy || snap.account!.frozen}>Save payee with your Approver</button>
        {!loggedIn && <p className="hint">Log in first.</p>}
      </form>
    </section>
  );
}

const LIMIT_LABELS: Array<[string, string, number, string]> = [["eNewPerDayUsd", "To new people, a day", 500, "Wallet key"], ["ePayeePerDayUsd", "To saved payees, a day", 2_500, "Wallet key"], ["eSwapPerDayUsd", "Swaps, a day", 5_000, "Wallet key"], ["eBorrowMaxUsd", "Borrowing limit (total debt)", 1_000_000, "Any key"], ["dailyTotalUsd", "All sending, a day", 250_000, "Any key"]];

function LimitsCard() {
  const { app, snap } = useApp();
  const act = useAction();
  const ov = snap.overview;
  const d = app.data.fusdDecimals;
  const [draft, setDraft] = useState<Record<string, string>>({});
  if (!ov?.available) {
    return (
      <section className="card" aria-labelledby="lm">
        <h2 id="lm">Limits</h2>
        <Unavailable what="Your current limits" why={ov && !ov.available ? ov.why : "Reading…"} />
      </section>
    );
  }
  const cur = ov.value.limits as Record<string, bigint>;
  const next = Object.fromEntries(LIMIT_LABELS.map(([k]) => [k, draft[k] !== undefined ? parseAmount(draft[k], d) : cur[k]])) as Record<string, bigint | null>;
  const valid = Object.values(next).every((v) => v !== null) && LIMIT_LABELS.every(([k, , max]) => (next[k] as bigint) <= BigInt(max) * 10n ** BigInt(d));
  const raise = valid && LIMIT_LABELS.some(([k]) => (next[k] as bigint) > cur[k]);
  const changed = valid && LIMIT_LABELS.some(([k]) => (next[k] as bigint) !== cur[k]);
  const l = { eNewPerDayUsd: next.eNewPerDayUsd, ePayeePerDayUsd: next.ePayeePerDayUsd, eSwapPerDayUsd: next.eSwapPerDayUsd, eBorrowMaxUsd: next.eBorrowMaxUsd, dailyTotalUsd: next.dailyTotalUsd };
  return (
    <section className="card" aria-labelledby="lm">
      <div className="head">
        <h2 id="lm">Limits</h2>
        <Tip label="How limits change" align="start">
          <span>Lowering works at once with the wallet key alone. Raising needs your Approver and waits 48 hours, so a thief can't raise them quietly. You can cancel a raise under "Waiting" on Home.</span>
        </Tip>
      </div>
      <p className="hint">Lowering is instant. Raising needs your Approver and waits 48 hours, cancellable.</p>
      <form onSubmit={(e) => { e.preventDefault(); if (changed) act.run(() => app.client!.setLimits(l, { strong: raise }), () => (raise ? "Raise requested: it takes effect in 48 hours unless you cancel it (Home, \"Waiting\")." : "Lowered. It applies now.")); }}>
        <div className="grid2">
          {LIMIT_LABELS.map(([k, label, max, who]) => (
            <Field key={k} label={label} hint={`${who} · max ${usd(BigInt(max) * 10n ** BigInt(d), d)} fUSD`}>
              {(id, db) => <input id={id} aria-describedby={db} inputMode="decimal" value={draft[k] ?? usd(cur[k], d).replace(/,/g, "")} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />}
            </Field>
          ))}
        </div>
        {act.error && <Failure e={act.error} />}
        {act.done && <Notice tone="ok" title="Done">{act.done}</Notice>}
        <button className="btn" type="submit" disabled={!changed || act.busy}>{raise ? "Request the raise with your Approver" : "Lower now"}</button>
      </form>
    </section>
  );
}

function SheetCard() {
  const { app, snap } = useApp();
  const info = app.approverInfo;
  const ov = snap.overview;
  const safe = ov?.available ? ov.value.safeAccount : null;
  const committed = !!safe && safe !== ZeroAddress;
  const matches = committed && !!info?.safeAccount && getAddress(info.safeAccount) === getAddress(safe!);
  return (
    <section className="card" aria-labelledby="sh">
      <div className="card-title">
        <h2 id="sh">Recovery sheet and safe account</h2>
        {ov?.available && (committed ? <Pill kind="in">Recovery sheet set</Pill> : <Pill kind="wait">No recovery sheet yet</Pill>)}
      </div>
      {!ov?.available ? <Unavailable what="Recovery sheet" why={ov && !ov.available ? ov.why : "Reading…"} /> : committed ? (
        <>
          <p>Lost your keys, or think someone has them? The 24 words move everything to your safe account <span className="mono" data-testid="safe-account">{shortAddr(safe!)}</span>.</p>
          <p className="warn-text">Anyone with the words can do that too: keep the paper safe.</p>
          <ul className="kv">
            <li><span>Uses left <Tip label="Where this number comes from" align="start"><span>Read from KeelPolicy, Keel's rules contract.</span></Tip></span><b className="num">{ov.value.sheetUsesLeft}</b></li>
            <li><span>Made by your Approver</span>{matches ? <b className="ok-text"><Icon name="check" /> Yes</b> : <b className="warn-text">No: check your Approver</b>}</li>
          </ul>
          <p className="hint">Replacing the safe account waits 14 days and can be cancelled.</p>
        </>
      ) : (
        <>
          <p>Without a sheet, losing both keys means losing access. Until it's set, you can't add more than 50 fUSD.</p>
          <p className="hint">Setting one now waits 72 hours (it wasn't set when the account opened).</p>
          <button className="btn" onClick={() => void app.openApprover("sheet")}>Make the sheet in the Approver</button>
        </>
      )}
    </section>
  );
}

function HowSafe() {
  const loc = approverLocation(window.location.origin);
  return (
    <section className="card" aria-labelledby="hs">
      <h2 id="hs">How safe is this?</h2>
      {loc.sameOrigin && (
        <Notice tone="warn" title="Limitation of this build">
          The app and the Approver share one web address ({loc.origin}). A malicious script on the app page could reach the Approver's storage and, while it's unlocked, its key. Real use needs the Approver on its own address (README, "Hosting").
        </Notice>
      )}
      <dl className="qa">
        <dt>Wallet key stolen?</dt>
        <dd>Logged out: it can't move anything (measured on the testnet). Logged in: at most the daily allowance. Freeze stops that too. <a href="#/thief">See it live</a></dd>
        <dt>Something big?</dt>
        <dd>Your Approver shows the contract's own text and signs exactly that.</dd>
        <dt>Backup file stolen?</dt>
        <dd>Useless without your passphrase, if it's long (the generated one is).</dd>
        {!loc.sameOrigin && (<>
          <dt>A bad script on this page?</dt>
          <dd>The Approver lives on its own address ({loc.origin}). This page can't read its storage, only send requests, which it checks against the contract.</dd>
        </>)}
        <dt>Malware on this computer?</dt>
        <dd>If it captures your passphrase, it could use both keys. Then the 24-hour waits and the recovery sheet are what's left.</dd>
      </dl>
    </section>
  );
}

function WhatRunsWhere() {
  const { app } = useApp();
  const m = app.manifest;
  const notes = standIns as Record<string, string>;
  return (
    <section className="card" aria-labelledby="wr">
      <h2 id="wr">What runs where</h2>
      <ul className="kv">
        <li><span>Network</span><b>{config.isLocal ? "Local test chain" : config.network} ({m.chainId})</b></li>
        <li><span>Logins</span><b>{app.isModel ? "A local model of QoreChain's logins" : "QoreChain, from this page"}</b></li>
      </ul>
      <Details summary="Build and contracts">
        <p className="small">Network <b>{config.network}</b> (chain {m.chainId}, {m.milestone}). Deployment {m.buildHash.slice(0, 10)}…, app build {config.build.commit}. Login provider: <b>{app.isModel ? "MODEL (local simulation of QoreChain windows)" : "in-page (QoreChain Cosmos lane via /lcd)"}</b>. Main-screen numbers from <b>{m.contracts.KeelLens ? "KeelLens" : "KeelLedger and KeelPolicy directly"}</b>.{config.isLocal ? " The Keel contracts are the real ones; the chain, the login model and the test tokens are stand-ins." : ""}</p>
        <ul className="small">
          {Object.entries(m.contracts).map(([name, addr]) => (
            <li key={name}><b>{name}</b> <span className="mono">{addr as string}</span>{config.isLocal && notes[name] ? ` · ${notes[name]}` : ""}</li>
          ))}
          {config.isLocal && <li><b>Precompiles</b> · {notes.precompiles}</li>}
          {config.isLocal && <li><b>fUSD</b> · {notes.fUSD}</li>}
        </ul>
        <p className="small">Your login lists: {m.windowTargets.map((t: string) => shortAddr(t)).join(", ")}.</p>
      </Details>
    </section>
  );
}
