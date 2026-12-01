import React, { useEffect, useState } from "react";
import sdk from "keel-sdk/app";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Details, Failure, Notice, Pill } from "../../shared/ui";
import { config } from "../../shared/config";

const STEPS = ["Wallet key", "Approver key", "Test funds", "Register the Approver key", "Recovery sheet", "Open and log in"];

export function Onboard() {
  const { app, snap, go } = useApp();
  const act = useAction();
  const setupError = app.factsError;
  // The Approver's public facts arrive through the transport (protocol "facts", pinned to its origin and window).
  useEffect(() => { if (app.walletKey) app.getTransport(); }, [app, app.walletKey]);
  const openApproverPage = (route: string, q: Record<string, string> = {}) => { const s = new URLSearchParams(q).toString(); void app.openApprover(route + (s ? "?" + s : "")); };

  const info = app.approverInfo;
  // Whether the safe address has accepted this account (null = not read yet). On a real chain "Open and log in" waits for it.
  const [acceptance, setAcceptance] = useState<boolean | null>(null);
  const waitingForSafe = !app.bridge && !!info?.safeAccount && !!info.sheetTip && acceptance === false;
  const step =
    !app.walletKey ? 0
    : !info ? 1
    : !snap.funded ? 2
    : !snap.keyMatches ? 3
    : !(info.sheetTip || info.sheetSkipped) ? 4
    : !snap.account?.opened ? 5
    : 6;
  // Stay on #/onboard while setting up, so the screen (and any failure on it) survives the account becoming open.
  useEffect(() => { if (!window.location.hash.startsWith("#/onboard")) go("/onboard"); }, []);
  // Leave onboarding only when nothing is still running and nothing failed (a failure must stay on screen).
  useEffect(() => { if (step === 6 && !act.busy && !act.error) go("/"); }, [step, act.busy, act.error]);

  const qor1 = app.address ? sdk.cosmos.qorOf(app.address) : "";

  return (
    <section aria-labelledby="ob-title">
      <div className="page-head">
        <h1 id="ob-title">Set up Keel</h1>
        <p className="lede">Two keys keep your money: an everyday <b>wallet key</b> in this browser, and an <b>Approver key</b> that
          must agree to anything big. About five minutes.</p>
      </div>
      <div className="onboard">
      <ol className="steps" aria-label="Progress">
        {STEPS.map((s, i) => <li key={s} data-state={i < step ? "done" : i === step ? "now" : "todo"} aria-current={i === step ? "step" : undefined}><span className="step-label">{s}</span></li>)}
      </ol>
      <div className="onboard-body">

      {setupError && <Notice tone="bad" title="The Approver's answer was not accepted">{setupError}</Notice>}
      {act.error && <Failure e={act.error} />}

      {step === 0 && (
        <div className="card">
          <h2>1. Make this browser's wallet key</h2>
          <p>It signs everyday actions. Keel assumes it can leak, so on its own it acts only while you're logged in, up to
            a small daily allowance.</p>
          <button className="btn" disabled={act.busy} onClick={() => act.run(() => app.createWalletKey())}>Make the wallet key</button>
          <Details><p className="small">A fresh secp256k1 key, generated here and stored encrypted under a key that only this browser profile can use (it can't be copied out). No passphrase: the limits protect it instead.</p></Details>
        </div>
      )}

      {step === 1 && (
        <div className="card">
          <h2>2. Create your Approver key</h2>
          <p>Your second key, in its own window. It shows exactly what you approve, in text written by Keel's contract, and a
            passphrase protects it.</p>
          <button className="btn" onClick={() => openApproverPage("create", { account: app.address! })}>Open the Approver</button>
          <p className="hint">Nothing opened? Allow pop-ups for this site. This page continues by itself.</p>
          <Details><p className="small">The Approver key is an ML-DSA-87 key, a signature scheme designed to resist quantum computers. Only its encrypted form is stored (Argon2id, 64 MiB, then AES-256-GCM).</p></Details>
        </div>
      )}

      {step === 2 && (
        <div className="card">
          <h2>3. Add test funds for fees</h2>
          {config.isLocal ? (
            <>
              <p>On this local test chain, a built-in faucet pays the fees.</p>
              <button className="btn" disabled={act.busy} onClick={() => act.run(() => app.fundLocally())}>Get test funds</button>
            </>
          ) : (
            <>
              <p>Paste this address into the QoreChain testnet faucet (sign-in needed). Test QOR only pays fees; about 1 QOR is plenty.</p>
              <p className="address" aria-label="Your QoreChain address">{qor1}</p>
              <p className="mono small muted" aria-label="Your account address">{app.address}</p>
              <div className="btn-row">
                <button className="btn secondary" onClick={() => navigator.clipboard?.writeText(qor1)}>Copy address</button>
                <a className="btn secondary" href="https://dashboard.qorechain.io/faucet" target="_blank" rel="noreferrer noopener">Open the faucet</a>
              </div>
              <p className="hint">This page notices the funds by itself.</p>
            </>
          )}
        </div>
      )}

      {step === 3 && (
        <div className="card">
          <h2>4. Register your Approver key on the chain</h2>
          <p>This tells QoreChain which Approver key is yours. It must be the account's first transaction, so nobody else
            can register a key for it first.</p>
          {snap.keyRegistered && !snap.keyMatches ? (
            <Notice tone="bad" title="A different key is already registered">The chain reports another Approver key for this account. Do not continue with this account.</Notice>
          ) : (
            <button className="btn" disabled={act.busy} onClick={() => act.run(() => app.registerApproverKey())}>Register with the Approver</button>
          )}
          <Details><p className="small">MsgRegisterPQCKeyV2 with a proof of possession signed by the Approver{app.isModel ? " (here: the labelled MODEL of QoreChain plus the local key registry stand-in)" : ""}. Afterwards the app reads pqcKeyStatus and refuses to continue unless it reports exactly your Approver key.</p></Details>
        </div>
      )}

      {step === 4 && (
        <div className="card">
          <h2>5. Write down your recovery sheet</h2>
          <p>24 words on paper. If you lose both keys, or think someone has them, the sheet moves everything to a
            <b> safe account</b> that only the sheet controls.</p>
          <p className="warn-text">Anyone with the words controls that safe account: keep the paper safe.</p>
          <div className="btn-row">
            <button className="btn" onClick={() => openApproverPage("sheet")}>Make the sheet in the Approver</button>
            <button className="btn secondary" onClick={() => act.run(() => app.skipSheet())}>Skip for now</button>
          </div>
          <p className="hint">Skip, and you can't add more than 50 fUSD until the sheet is set.</p>
        </div>
      )}

      {step === 5 && (
        <div className="card">
          <h2>6. Open your account and log in</h2>
          <p>One approval opens your Keel account{info?.safeAccount ? " with your safe account" : ""} and logs this browser in
            for about six hours, with a fee budget.</p>
          {info?.safeAccount && info.sheetTip && <SafeAcceptance safe={info.safeAccount} account={app.address!} onState={setAcceptance} />}
          <div className="btn-row">
            <button className="btn" disabled={act.busy || waitingForSafe} onClick={() => act.run(() => app.openAndLogin())}>
              {act.busy ? "Opening your account…" : "Open and log in"}
            </button>
            {(act.error?.code === "SafeKeyMissing" || waitingForSafe) && (
              <button className="btn secondary" disabled={act.busy} onClick={() => act.run(() => app.openAndLogin({ withSheet: false }))}>Open without the sheet for now</button>
            )}
          </div>
          {act.busy && <p className="hint">Approve it in the Approver window, then wait here. This can take up to a minute; the page moves on by itself.</p>}
        </div>
      )}
      {step === 6 && act.error && (
        <div className="card">
          <h2>Your account is open</h2>
          <p>Logging in did not finish (the reason is above). You can log in again from the main screen.</p>
          <button className="btn" onClick={() => go("/")}>Go to my account</button>
        </div>
      )}
      </div>
      </div>
    </section>
  );
}

/**
 * The safe address must accept this account before Keel can commit it (KeelAccounts.acceptAsSafe, sent by the safe
 * address itself). Shows whether it has, what to do if not, and a link for whoever controls that address. Re-checks by itself.
 */
function SafeAcceptance({ safe, account, onState }: { safe: string; account: string; onState: (accepted: boolean | null) => void }) {
  const { app } = useApp();
  const [accepted, setAccepted] = useState<boolean | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let on = true;
    const check = async () => {
      try { const a = await app.hasAcceptedSafe(safe, account); if (on) { setAccepted(a); setErr(null); onState(a); } }
      catch (e: any) { if (on) setErr(e?.shortMessage ?? e?.message ?? String(e)); }
    };
    void check();
    const t = setInterval(() => void check(), 3000);
    return () => { on = false; clearInterval(t); };
  }, [app, safe, account]);
  const link = app.acceptLink(safe, account);
  return (
    <div className="section" data-testid="safe-acceptance">
      <h3>Your safe address must agree before you continue</h3>
      <p>Safe address: <span className="mono">{safe}</span></p>
      <p>{accepted === null ? <Pill kind="wait">Checking…</Pill> : accepted ? <Pill kind="in">Accepted</Pill> : <Pill kind="out">Not accepted yet</Pill>}</p>
      {accepted ? (
        <p>It has accepted. You can open your account now.</p>
      ) : app.bridge ? (
        <p className="hint">On this local test chain, Keel sends the acceptance when you open the account. The link below works too.</p>
      ) : (
        <>
          <p>It must accept your account once. The Approver does this itself when you make the sheet (with about 0.25 test QOR at the safe address). If someone else controls it, send them this link. This page notices by itself.</p>
          <p className="hint">Didn't finish? Make the sheet again, or open without the sheet for now.</p>
        </>
      )}
      {!accepted && (
        <>
          <p className="address" data-testid="accept-link">{link}</p>
          <button className="btn secondary sm" onClick={() => { void navigator.clipboard?.writeText(link); setCopied(true); }}>{copied ? "Copied" : "Copy the link"}</button>
        </>
      )}
      {err && <p className="hint">Could not check just now ({err}); trying again.</p>}
      <Details><p className="small">Accepting can only add funds to the safe address if you ever use your recovery sheet. It never adds debt or changes any of its settings, and the safe address can withdraw its acceptance later.</p></Details>
    </div>
  );
}
