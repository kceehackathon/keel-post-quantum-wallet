import React, { useCallback, useEffect, useState } from "react";
import { getAddress, isAddress } from "ethers";
import sdk from "keel-sdk/app";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Details, Failure, Field, Notice, Pill } from "../../shared/ui";
import { config } from "../../shared/config";

/**
 * "#/accept-safe?account=0x..&safe=0x..": opened by whoever controls the safe address. It says in plain words what
 * accepting means and sends KeelAccounts.acceptAsSafe FROM that address (a wallet in this browser, or, on the local test
 * chain only, the node's own shortcut). It needs no Keel account and no Approver.
 */
export function AcceptSafePage({ query }: { query: Record<string, string> }) {
  const { app } = useApp();
  const act = useAction();
  const parsed = sdk.safe.parseAcceptQuery(query) as { account: string; safe: string | null } | null;
  const [typed, setTyped] = useState("");
  const [accepted, setAccepted] = useState<boolean | null>(null);
  const [readErr, setReadErr] = useState<string | null>(null);
  const safe = parsed?.safe ?? (isAddress(typed) ? getAddress(typed) : null);

  const recheck = useCallback(async () => {
    if (!parsed || !safe) { setAccepted(null); return; }
    try { setAccepted(await app.hasAcceptedSafe(safe, parsed.account)); setReadErr(null); } catch (e: any) { setReadErr(e?.shortMessage ?? e?.message ?? String(e)); }
  }, [app, parsed?.account, safe]);
  useEffect(() => { void recheck(); const t = setInterval(() => void recheck(), 4000); return () => clearInterval(t); }, [recheck]);

  if (!parsed) {
    return (
      <section aria-labelledby="as-title">
        <h1 id="as-title">Accept an account</h1>
        <Notice tone="bad" title="This link is not complete">It needs the account's address, like <span className="mono">#/accept-safe?account=0x…</span>. Ask the person who sent it for the link again.</Notice>
      </section>
    );
  }

  const send = (on: boolean) => act.run(
    async () => {
      if (!safe) throw new Error("Enter the address that is accepting.");
      if (app.hasBrowserWallet) return app.acceptWithBrowserWallet(parsed.account, parsed.safe, on);
      if (app.bridge) { await app.acceptLocally(safe, parsed.account, on); return { hash: "", safe }; }
      throw Object.assign(new Error("NoBrowserWallet: no wallet found in this browser"), { code: "NoBrowserWallet" });
    },
    () => (on ? "Accepted. The person can now continue setting up their account." : "Your acceptance is withdrawn."),
  ).then(() => recheck());

  return (
    <section className="page" aria-labelledby="as-title">
      <div className="page-head">
        <h1 id="as-title">Accept an account's rescue funds</h1>
        <p className="lede">Someone chose this address as the safe place for their Keel account.</p>
      </div>
      <div className="card">
        <p className="label">Account</p>
        <p className="address" data-testid="as-account">{parsed.account}</p>
        <ul className="rules">
          <li>If its owner ever uses their recovery sheet, their funds move to this address.</li>
          <li>Accepting can only <b>add funds</b> to this address. It never gives this address any debt and never changes any of its settings.</li>
          <li>You can withdraw your acceptance at any time; then the account can't use this address for a rescue.</li>
        </ul>
        <Notice tone="warn" title="Only accept if you know this person">Check the account address with them first, and accept from the wallet that controls the safe address.</Notice>
      </div>

      <div className="card">
        {parsed.safe ? (
          <p>Accepting address: <span className="mono" data-testid="as-safe">{parsed.safe}</span></p>
        ) : (
          <Field label="The address that is accepting" hint="The wallet you use here must be this address." error={typed && !safe ? "That isn't a complete 0x address." : null}>
            {(id, db) => <input id={id} aria-describedby={db} className="mono" value={typed} onChange={(e) => setTyped(e.target.value.trim())} placeholder="0x…" spellCheck={false} />}
          </Field>
        )}
        <p>Status: {accepted === null ? <Pill kind="wait">Checking…</Pill> : accepted ? <Pill kind="in">Accepted</Pill> : <Pill kind="out">Not accepted yet</Pill>}</p>
        {readErr && <Notice tone="warn" title="Could not read the chain right now">{readErr}</Notice>}
        {act.error && <Failure e={act.error} />}
        {act.done && <Notice tone="ok" title="Done">{act.done}</Notice>}
        <div className="btn-row">
          {!accepted && <button className="btn" disabled={act.busy || !safe || (!app.hasBrowserWallet && !app.bridge)} onClick={() => void send(true)}>{act.busy ? "Waiting…" : app.hasBrowserWallet ? "Accept with my wallet" : app.bridge ? "Accept (local test chain)" : "Accept"}</button>}
          {accepted && <button className="btn secondary" disabled={act.busy} onClick={() => void send(false)}>Withdraw my acceptance</button>}
        </div>
        {!app.hasBrowserWallet && !app.bridge && (
          <p className="hint">No wallet found in this browser. Open this link where the safe address's wallet is installed.</p>
        )}
        <Details>
          <p className="small">This sends one transaction, KeelAccounts.acceptAsSafe(account, true), from the safe address. It needs a little {config.isLocal ? "test" : "QOR"} for the fee. {config.isLocal ? "On the local test chain the node lets this page act as any address, so no wallet is needed; on QoreChain the safe address must send it itself." : "Nothing else is sent."}</p>
        </Details>
      </div>
    </section>
  );
}
