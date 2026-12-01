import React, { useEffect, useState } from "react";
import { Interface, getAddress, hexlify, isAddress, keccak256 } from "ethers";
import sdk from "keel-sdk/app";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Check, Details, Failure, Field, Icon, Notice, Pill, Tip, Unavailable } from "../../shared/ui";
import { parseAmount, shortAddr, usd, whenWords } from "../../shared/format";
import { chainTimeToDate, isLoggedIn, type Snapshot } from "../state";

const { DEST } = sdk.client;
const { randomBytes } = sdk.bytes;
const policyIface = new Interface(sdk.abi.ABI.IKeelPolicy);
const TABS = [["send", "Send to someone"], ["withdraw", "Withdraw to an address"], ["link", "Pay links"]] as const;

/** The Held event of a receipt, if the action was held instead of done. */
function heldOf(r: any, policy: string): { heldId: bigint; readyAt: bigint } | null {
  for (const l of r?.receipt?.logs ?? []) {
    if (getAddress(l.address) !== getAddress(policy)) continue;
    try { const p = policyIface.parseLog(l); if (p?.name === "Held") return { heldId: BigInt(p.args.heldId), readyAt: BigInt(p.args.readyAt) }; } catch { /* other */ }
  }
  return null;
}
export function resultWords(r: any, snap: Snapshot, policy: string, done: string): string {
  const h = heldOf(r, policy);
  if (!h) return done;
  return `Waiting 24 hours (item ${h.heldId}): it can be sent ${whenWords(chainTimeToDate(h.readyAt, snap))}, and you can cancel it until then (Home, "Waiting").`;
}

export function SendPage({ tab = "send" }: { tab?: string }) {
  const { snap, go } = useApp();
  const t = TABS.some(([k]) => k === tab) ? tab : "send";
  const a = snap.account!;
  const loggedIn = isLoggedIn(snap);
  return (
    <section className="page" aria-labelledby="send-title">
      <div className="page-head"><h1 id="send-title">Move money</h1></div>
      <div className="seg-row">
        <div className="seg" role="tablist" aria-label="What do you want to do?">
          {TABS.map(([k, label]) => (
            <button key={k} role="tab" aria-selected={t === k} onClick={() => go(`/send?tab=${k}`)}>{label}</button>
          ))}
        </div>
      </div>
      {a.frozen ? (
        <Notice tone="bad" title="Your account is frozen">Nothing can leave it. Unfreeze it on the Safety page with your Approver.</Notice>
      ) : !loggedIn ? (
        <Notice tone="warn" title="You're logged out">Log in from Home first. While you're logged out, nothing can move.</Notice>
      ) : t === "send" ? <SendForm /> : t === "withdraw" ? <WithdrawForm /> : <LinkForm />}
      {t === "link" && <MyClaims />}
    </section>
  );
}

/** Who signs: the wallet key alone when the amount fits what it may still move today, else the Approver. */
function signerFor(amount: bigint | null, allowance: bigint | null, d: number, walletOnly: boolean, toNew: boolean) {
  if (amount === null) return { strong: false, why: "" };
  if (allowance === null) return { strong: false, why: "" };
  if (walletOnly) return { strong: false, why: amount <= allowance ? `Wallet key only. ${usd(allowance, d)} fUSD left today.` : `Over the ${usd(allowance, d)} fUSD the wallet key may still send today: the contract will refuse it.` };
  if (amount <= allowance) return { strong: false, why: `Wallet key. ${usd(allowance, d)} fUSD left today without your Approver.` };
  return { strong: true, why: `Over the ${usd(allowance, d)} fUSD the wallet key can send today, so your Approver must approve.${toNew ? " Over 1,000.00 fUSD a day to new people, it then waits 24 hours and can be cancelled." : ""}` };
}

function AddressField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string | null }) {
  return (
    <Field label="To (address)" hint="Check the first and last characters with the recipient's own copy." error={error}>
      {(id, db) => <input id={id} aria-describedby={db} className="mono" value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="0x…" autoComplete="off" spellCheck={false} />}
    </Field>
  );
}
function AmountField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string | null }) {
  return (
    <Field label="Amount (fUSD)" error={error}>
      {(id, db) => <input id={id} aria-describedby={db} className="amount-input" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} placeholder="0.00" autoComplete="off" />}
    </Field>
  );
}
function WalletOnly({ on, set }: { on: boolean; set: (v: boolean) => void }) {
  return <Check checked={on} onChange={set}>Use only the wallet key (never ask the Approver)</Check>;
}

function usePayee(to: string) {
  const { app } = useApp();
  const [payee, setPayee] = useState<boolean | null>(null);
  const ok = isAddress(to);
  useEffect(() => { let on = true; if (ok) app.data.isActivePayee(app.address!, to).then((p) => on && setPayee(p)).catch(() => on && setPayee(null)); else setPayee(null); return () => { on = false; }; }, [to]);
  return payee;
}

function SendForm() {
  const { app, snap } = useApp();
  const act = useAction();
  const [to, setTo] = useState("");
  const [amt, setAmt] = useState("");
  const [walletOnly, setWalletOnly] = useState(false);
  const d = app.data.fusdDecimals;
  const amount = parseAmount(amt, d);
  const toOk = isAddress(to);
  const payee = usePayee(to);
  const allowance = snap.today?.available ? (payee ? snap.today.value.toPayees : snap.today.value.toNewPeople) : null;
  const signer = signerFor(amount, allowance, d, walletOnly, !payee);
  const self = toOk && app.address && getAddress(to) === getAddress(app.address);
  const valid = toOk && !self && amount !== null && amount > 0n;
  const done = (r: any) => resultWords(r, snap, app.manifest.contracts.KeelPolicy, `Sent ${usd(amount!, d)} fUSD to ${shortAddr(to)}. Transaction ${shortAddr(r.hash)}.`);
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); if (!valid) return; act.run(async () => { const p = await app.data.isActivePayee(app.address!, to); return app.client!.send({ to, amount: amount!, dest: p ? DEST.SAVED_PAYEE : DEST.NEW, strong: signer.strong }); }, done); }}>
      <AddressField value={to} onChange={setTo} error={to && !toOk ? "That isn't a complete 0x address (42 characters)." : self ? "That's your own account." : null} />
      {toOk && !self && <p className="hint">{payee === true ? <span className="ok-text"><Icon name="check" /> A saved payee.</span> : payee === false ? "Not a saved payee: counts as someone new." : "Checking…"}</p>}
      <AmountField value={amt} onChange={setAmt} error={amt && amount === null ? "Use digits, like 25 or 25.50 (at most 6 decimals)." : null} />
      <WalletOnly on={walletOnly} set={setWalletOnly} />
      {amount !== null && signer.why && <p className="hint" role="status">{signer.why}</p>}
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title={/^Waiting/.test(act.done) ? "Approved: now waiting" : "Sent"}>{act.done}{/^Waiting/.test(act.done) && <> <a href="#/" data-testid="go-waiting">Open the Waiting list to cancel it</a></>}</Notice>}
      <button className="btn wide form-end" type="submit" disabled={!valid || act.busy}>
        {act.busy ? "Sending…" : valid ? (signer.strong ? `Approve sending ${usd(amount!, d)} fUSD` : `Send ${usd(amount!, d)} fUSD`) : "Send"}
      </button>
    </form>
  );
}

function WithdrawForm() {
  const { app, snap } = useApp();
  const act = useAction();
  const [to, setTo] = useState("");
  const [amt, setAmt] = useState("");
  const [walletOnly, setWalletOnly] = useState(false);
  const d = app.data.fusdDecimals;
  const amount = parseAmount(amt, d);
  const toOk = isAddress(to);
  const payee = usePayee(to);
  const valid = toOk && amount !== null && amount > 0n;
  const toPayees = snap.today?.available ? snap.today.value.toPayees : null;
  const strong = !walletOnly && (payee !== true || (amount !== null && toPayees !== null && amount > toPayees));
  const done = (r: any) => resultWords(r, snap, app.manifest.contracts.KeelPolicy, `Withdrawal of ${usd(amount!, d)} fUSD to ${shortAddr(to)} sent. Transaction ${shortAddr(r.hash)}.`);
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); if (!valid) return; act.run(async () => { const p = await app.data.isActivePayee(app.address!, to); return app.client!.withdraw({ to, amount: amount!, dest: p ? DEST.SAVED_PAYEE : DEST.NEW, strong: walletOnly ? false : strong || !p }); }, done); }}>
      <p className="hint">Move money out of Keel. Without your Approver, only to a <b>saved payee</b>.</p>
      <AddressField value={to} onChange={setTo} error={to && !toOk ? "That isn't a complete 0x address (42 characters)." : null} />
      <AmountField value={amt} onChange={setAmt} error={amt && amount === null ? "Use digits, like 25 or 25.50 (at most 6 decimals)." : null} />
      <WalletOnly on={walletOnly} set={setWalletOnly} />
      {valid && <p className="hint" role="status">{walletOnly ? (payee ? "Wallet key only, to a saved payee." : "Wallet key only, to an address that isn't a saved payee: the contract will refuse it.") : strong ? (payee ? "More than the wallet key may send to payees today: needs your Approver." : "Needs your Approver: this address isn't a saved payee.") : "A saved payee: your wallet key can do this within today's allowance."}</p>}
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title={/^Waiting/.test(act.done) ? "Approved: now waiting" : "Withdrawal sent"}>{act.done}{/^Waiting/.test(act.done) && <> <a href="#/" data-testid="go-waiting">Open the Waiting list to cancel it</a></>}</Notice>}
      <button className="btn wide form-end" type="submit" disabled={!valid || act.busy}>
        {act.busy ? "Waiting…" : valid ? (strong ? `Approve withdrawing ${usd(amount!, d)} fUSD` : `Withdraw ${usd(amount!, d)} fUSD`) : "Withdraw"}
      </button>
    </form>
  );
}

function LinkForm() {
  const { app, snap } = useApp();
  const act = useAction();
  const [amt, setAmt] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const d = app.data.fusdDecimals;
  const amount = parseAmount(amt, d);
  if (!app.manifest.contracts.ClaimDesk) return <div className="card"><Unavailable what="Pay links" why="This deployment has no ClaimDesk." /></div>;
  const valid = amount !== null && amount >= 10n ** BigInt(d);
  const allowance = snap.today?.available ? snap.today.value.toNewPeople : null;
  const strong = amount !== null && allowance !== null && amount > allowance;
  async function create() {
    const secret = hexlify(randomBytes(32));
    const r: any = await app.client!.createLink({ amount: amount!, secretHash: keccak256(secret), strong });
    if (r.linkId === null) throw new Error("the link was created but its number could not be read from the receipt");
    setLink(`${window.location.origin}${window.location.pathname}#/link/${r.linkId}?s=${secret}`);
    return r;
  }
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); if (valid) act.run(create); }}>
      <div className="head">
        <h2>Make a pay link</h2>
        <Tip label="How pay links work" align="start">
          <span>You can cancel a link until it's claimed; an unclaimed link comes back after 30 days. It counts as sending to someone new.</span>
        </Tip>
      </div>
      <p className="warn-text">Anyone who opens the link can claim the money: share it privately.</p>
      <AmountField value={amt} onChange={setAmt} error={amt && amount === null ? "Use digits, like 25 or 25.50." : amount !== null && !valid ? "At least 1.00 fUSD." : null} />
      {valid && <p className="hint">{strong ? "Over what the wallet key may send to new people today: your Approver approves it (at most 1,000.00 fUSD a day; links never wait)." : "Wallet key."}</p>}
      {act.error && <Failure e={act.error} />}
      {link && (
        <Notice tone="ok" title="Your link">
          <p className="address" data-testid="pay-link">{link}</p>
          <button type="button" className="btn secondary sm" onClick={() => navigator.clipboard?.writeText(link)}>Copy link</button>
          <Details><p className="small">The secret after "s=" is in the part of the address that browsers never send to a server. Claiming uses commit-then-reveal, so nobody can grab it from the mempool.</p></Details>
        </Notice>
      )}
      <button className="btn wide form-end" type="submit" disabled={!valid || act.busy}>{act.busy ? "Creating…" : strong ? "Approve the pay link" : "Create pay link"}</button>
    </form>
  );
}

const CLAIM_STATE = ["", "open", "claimed", "cancelled", "returned"];

/** The pay links and claimables this account made (cancel while open), and claims waiting for it. */
function MyClaims() {
  const { app, snap, go } = useApp();
  const act = useAction();
  const c = snap.claims;
  const d = app.data.fusdDecimals;
  if (!c) return null;
  if (!c.available) return <div className="card"><Unavailable what="Your pay links" why={c.why} /></div>;
  return (
    <section className="card" aria-labelledby="mine">
      <div className="head">
        <h2 id="mine">Your pay links and claims</h2>
        <Tip label="What a claim is" align="start">
          <span>Sending to an address that isn't a Keel account also makes a claim: the person claims it within 30 days, or it comes back to you.</span>
        </Tip>
      </div>
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title="Done">{act.done}{/^Waiting/.test(act.done) && <> <a href="#/" data-testid="go-waiting">Open the Waiting list to cancel it</a></>}</Notice>}
      {c.value.forMe.length > 0 && (
        <ul className="list">
          {c.value.forMe.map((x) => <li key={"in" + x.id}><span>{usd(x.amount, d)} fUSD waiting for you from {shortAddr(x.from)}</span><button className="btn secondary sm" onClick={() => go(`/claim/${x.id}`)}>Claim</button></li>)}
        </ul>
      )}
      {c.value.mine.length === 0 ? <p className="muted">You haven't made any pay links or claims yet.</p> : (
        <ul className="list" data-testid="my-claims">
          {c.value.mine.map((x) => (
            <li key={String(x.id)}>
              <span>{x.link ? "Pay link" : `Claim for ${shortAddr(x.to)}`} #{String(x.id)} · <b className="num">{usd(x.amount, d)} fUSD</b> · <Pill kind={x.state === 1 ? "wait" : x.state === 2 ? "in" : "out"}>{CLAIM_STATE[x.state] ?? "?"}</Pill></span>
              {x.state === 1 && <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.cancelClaimable(x.id), () => `#${x.id} cancelled: the money is back in your balance.`)}>Cancel</button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
