import React, { useEffect, useMemo, useRef, useState } from "react";
import { isAddress } from "ethers";
import sdk from "keel-sdk/approver";
import { Check, Details, Field, Icon, Mark, Notice, Pill } from "../shared/ui";
import { config } from "../shared/config";
import { groupedAddr } from "../shared/format";
import type { ApproverController } from "./controller";
import { headline, parseText } from "./text";

const { envelope, sheet: sheetLib } = sdk.approver;

function useController(c: ApproverController) {
  const [, setN] = useState(0);
  useEffect(() => c.on(() => setN((n) => n + 1)), [c]);
  return c;
}

function parseHash(h: string) {
  const raw = h.replace(/^#/, "") || "/";
  const [path, q = ""] = raw.split("?");
  return { path: path || "/", query: Object.fromEntries(new URLSearchParams(q)) as Record<string, string> };
}

export function ApproverApp({ c, postSetup }: { c: ApproverController; postSetup: (msg: any) => void }) {
  useController(c);
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => { const on = () => setHash(window.location.hash); window.addEventListener("hashchange", on); return () => window.removeEventListener("hashchange", on); }, []);
  const { path, query } = parseHash(hash);

  let body: React.ReactNode;
  if (c.state === "loading") body = <p role="status">Opening…</p>;
  else if (c.pending) body = <RequestScreen c={c} />;
  else if (c.refusal) body = <RefusalScreen c={c} />;
  else if (path === "/create" || c.state === "no-key") body = <CreateKey c={c} account={query.account} postSetup={postSetup} />;
  else if (path === "/sheet") body = <SheetFlow c={c} postSetup={postSetup} />;
  else if (path === "/connect") body = <Connect c={c} postSetup={postSetup} />;
  else body = <Idle c={c} />;

  return (
    <div className="approver">
      <header className="ap-top">
        <span className="brand"><Mark /> Keel <small>Approver</small></span>
        {c.state === "unlocked" ? <Pill kind="in">Unlocked</Pill> : c.state === "locked" ? <Pill kind="out">Locked</Pill> : null}
      </header>
      <main className="ap-main">{body}</main>
      <footer className="ap-foot">
        Approver build <span className="mono">{config.build.commit}</span> · deployment <span className="mono">{c.manifest.buildHash.slice(0, 18)}…</span> · chain {c.manifest.chainId}
        {config.isLocal && <> · <b>local test chain</b></>}
      </footer>
    </div>
  );
}

function Idle({ c }: { c: ApproverController }) {
  const [rpc, setRpc] = useState("");
  return (
    <section>
      <h1>Waiting for Keel</h1>
      <p className="lede">Keep this window open next to Keel. Requests appear here, in text written by Keel's contract.</p>
      {c.lastApproved && <Notice tone="ok" title="Approved and signed">{c.lastApproved.replace(/^KEEL v1 /, "")}</Notice>}
      {c.state === "unlocked" ? (
        <><p>Unlocked. It locks itself after 5 minutes without use, or when you hide this window.</p><button className="btn secondary" onClick={() => c.lock()}>Lock now</button></>
      ) : <p>Locked. You'll type your passphrase when you approve something.</p>}
      <Details summary="Settings">
        <p className="small">This Approver checks every text against {c.rpcUrls.length} chain endpoint{c.rpcUrls.length > 1 ? "s" : ""} and its own copy of Keel's text rules:</p>
        <ul className="small mono">{c.rpcUrls.map((u) => <li key={u}>{u}</li>)}</ul>
        <form onSubmit={(e) => { e.preventDefault(); if (/^https?:\/\//.test(rpc)) void c.setRpcUrls([...c.rpcUrls, rpc]); setRpc(""); }}>
          <Field label="Add a second endpoint (for example your own node)">{(id) => <input id={id} value={rpc} onChange={(e) => setRpc(e.target.value.trim())} placeholder="https://…" />}</Field>
          <button className="btn secondary" type="submit">Add endpoint</button>
        </form>
        <p className="small">Account <span className="mono">{c.account}</span><br />Approver key fingerprint <span className="mono">{c.pkHash}</span></p>
      </Details>
    </section>
  );
}

const KIND_TITLE: Record<string, string> = { "window-open": "Log this browser in to QoreChain", "window-close": "Close this browser's chain login", "register-key": "Register this Approver key on QoreChain" };

function RequestScreen({ c }: { c: ApproverController }) {
  const p = c.pending!;
  const [pass, setPass] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const blocked = p.context?.items.map((i) => i.block).find(Boolean) ?? null;
  const items: any[] = p.screen.items;
  const parsed = items.map((it) => (it.kind === "evm-call" ? parseText(it.text) : null));
  const title = items.length > 1 ? "Approve these together" : parsed[0] ? headline(parsed[0], p.context?.head ?? undefined) : KIND_TITLE[items[0].kind];
  async function approve() {
    setBusy(true); setErr(null);
    try { await c.approve(pass); } catch (e: any) { setErr(/WrongPassphrase/.test(e.code ?? e.message) ? "That passphrase is not right." : e.message); } finally { setBusy(false); setPass(""); }
  }
  return (
    <section aria-labelledby="rq-title">
      <h1 id="rq-title">{title}</h1>
      <p className="lede">Keel asks for your approval.</p>
      {items.map((it, i) => (
        <article key={i} className="ap-item" aria-label={`Item ${i + 1} of ${items.length}`}>
          {items.length > 1 && <h2 className="ap-sub">{i + 1}. {parsed[i] ? headline(parsed[i]!, p.context?.head ?? undefined) : KIND_TITLE[it.kind]}</h2>}
          <div className="signed" data-testid="signed-text">
            <div className="signed-label">What you sign{it.kind === "evm-call" ? ", written by Keel's contract" : it.kind === "register-key" ? ", the chain's own registration text" : " (this Approver decoded it from the exact transaction it signs)"}</div>
            <pre className="signed-text">{it.text}</pre>
          </div>
          <div className="unsigned" data-testid="not-signed">
            <div className="unsigned-label">Not part of what you sign</div>
            {(p.context?.items[i]?.warnings ?? []).map((w, j) => <Notice key={j} tone="bad" title="Careful">{w}</Notice>)}
            <dl className="facts">
              {(p.context?.items[i]?.facts ?? []).map((f, j) => (
                <React.Fragment key={j}><dt>{f.label}</dt><dd className={f.tone ? `tone-${f.tone}` : ""}>{f.tone === "ok" ? <Icon name="check" /> : f.tone === "warn" ? <Icon name="alert" /> : f.tone === "bad" ? <Icon name="stop" /> : null}{f.value}</dd></React.Fragment>
              ))}
              {!p.context && <><dt>Context</dt><dd>could not be read right now</dd></>}
            </dl>
          </div>
        </article>
      ))}
      <div className="unsigned small">Requested by <span className="mono">{p.origin || "this device"}</span>. The contract's text from {c.rpcUrls.length} endpoint{c.rpcUrls.length > 1 ? "s" : ""} matches this Approver's own, byte for byte.</div>
      {blocked && <Notice tone="bad" title="Approving is disabled">{blocked}</Notice>}
      {!blocked && c.state !== "unlocked" && (
        <Field label="Passphrase" hint="Unlocks for this approval; locks again after 5 minutes without use." error={err}>
          {(id, db) => <input id={id} aria-describedby={db} type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" onKeyDown={(e) => { if (e.key === "Enter" && pass) void approve(); }} />}
        </Field>
      )}
      {!blocked && c.state === "unlocked" && err && <Notice tone="bad" title="Not approved">{err}</Notice>}
      <div className="btn-row">
        <button className="btn" disabled={!!blocked || busy || (c.state !== "unlocked" && !pass)} onClick={approve}>{busy ? "Unlocking…" : "Approve"}</button>
        <button className="btn secondary" disabled={busy} onClick={() => c.decline()}>Decline</button>
      </div>
    </section>
  );
}

function RefusalScreen({ c }: { c: ApproverController }) {
  const r = c.refusal!;
  const plain = r.code === "RenderMismatch" ? r.message
    : r.code === "AppNotInManifest" ? "The request names a contract that is not one of Keel's in this Approver's own list. Nothing was signed."
    : r.code === "WindowOverBounds" || r.code === "TargetsNotManifest" ? "The login asked for more than this Approver allows (too long, too many transactions, too much in fees, or contracts that aren't Keel's). Nothing was signed."
    : r.code === "WrongAccount" ? "The request is for another account. Nothing was signed."
    : r.code === "SheetNotOwn" ? "This would commit a recovery sheet or safe account that this Approver did not make with you. Whoever holds that sheet could move your whole account. Nothing was signed."
    : r.code === "BadRequest" ? "The request was malformed or carried fields that aren't allowed. Nothing was signed."
    : "This Approver refused the request. Nothing was signed.";
  return (
    <section>
      <Notice tone="bad" title="Stopped. Nothing was signed.">{plain}</Notice>
      <Details><pre>{r.code}: {r.message}</pre></Details>
      <button className="btn secondary" onClick={() => { c.refusal = null; c.emit(); }}>OK</button>
    </section>
  );
}

function readText(f: Blob): Promise<string> {
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = () => reject(r.error); r.readAsText(f); });
}

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function CreateKey({ c, account, postSetup }: { c: ApproverController; account?: string; postSetup: (m: any) => void }) {
  const generated = useMemo(() => envelope.generatePassphrase(), []);
  const [own, setOwn] = useState(false);
  const [pass, setPass] = useState("");
  const [wrote, setWrote] = useState(false);
  const [phase, setPhase] = useState<"pass" | "working" | "backup" | "done">(c.state === "no-key" ? "pass" : "done");
  const [err, setErr] = useState<string | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [testPass, setTestPass] = useState("");
  const chosen = own ? pass : generated;
  const rule = own ? envelope.checkPassphrase(pass) : { ok: true };
  if (!account && c.state === "no-key") return <Notice tone="warn" title="Open this from Keel">Start in the Keel app: it opens this window for you.</Notice>;
  if (account && !isAddress(account)) return <Notice tone="bad" title="This link is broken">Start again from the Keel app.</Notice>;

  if (phase === "pass") return (
    <section>
      <h1>Create your Approver key</h1>
      <p className="lede">It must agree to anything big. It stays in this window, encrypted under a passphrase.</p>
      <p>For the wallet key <span className="mono">{groupedAddr(account!)}</span></p>
      {!own ? (
        <>
          <label>Your passphrase</label>
          <p className="passphrase mono" aria-label="Generated passphrase">{generated}</p>
          <p className="hint">Seven random words, about 77 bits. Write them down on paper now. They are the only thing that protects your backup file.</p>
          <button className="linkish" onClick={() => setOwn(true)}>Use my own passphrase instead</button>
        </>
      ) : (
        <Field label="Your passphrase" hint="At least 14 characters and at least 3 words. It is the only thing that protects your backup file." error={pass && !rule.ok ? `Needs ${(rule as any).reason}.` : null}>
          {(id, db) => <input id={id} aria-describedby={db} type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />}
        </Field>
      )}
      <Check checked={wrote} onChange={setWrote}>I have written my passphrase down</Check>
      {err && <Notice tone="bad" title="Not created">{err}</Notice>}
      <button className="btn" disabled={!wrote || !rule.ok} onClick={async () => { setPhase("working"); try { await c.create(account!, chosen); setPhase("backup"); } catch (e: any) { setErr(e.message); setPhase("pass"); } }}>Create the Approver key</button>
    </section>
  );
  if (phase === "working") return <p role="status" className="lede">Protecting your key with your passphrase… (a few seconds, on purpose: it makes guessing slow)</p>;
  if (phase === "backup") return (
    <section>
      <h1>Back up your Approver key</h1>
      <p>Download the backup file and keep it off this computer. Then check it once: pick the file and type your passphrase.</p>
      <button className="btn" onClick={() => { const b = c.exportBackup(); download(b.filename, b.text); }}>Download backup file</button>
      <Field label="Check the backup: choose the file you downloaded">{(id) => <input id={id} type="file" accept=".keelkey,application/json" onChange={async (e) => { const f = e.target.files?.[0]; setFile(f ? await readText(f) : null); }} />}</Field>
      <Field label="Passphrase" error={err}>{(id, db) => <input id={id} aria-describedby={db} type="password" value={testPass} onChange={(e) => setTestPass(e.target.value)} />}</Field>
      <div className="btn-row">
        <button className="btn" disabled={!file || !testPass} onClick={async () => { setErr(null); try { await c.testBackup(file!, testPass); void c.factsMessage().then(postSetup); setPhase("done"); } catch (e: any) { setErr(/WrongPassphrase/.test(e.code ?? e.message) ? "That passphrase does not open this file." : e.message); } }}>Check the backup</button>
        <button className="btn secondary" onClick={() => { void c.factsMessage().then(postSetup); setPhase("done"); }}>Skip: I'll rely on the recovery sheet</button>
      </div>
    </section>
  );
  return (
    <section>
      <Notice tone="ok" title="Your Approver key is ready">Return to the Keel window to continue. Keep this window open: Keel will ask here when it needs an approval.</Notice>
      <button className="btn secondary" onClick={() => void c.factsMessage().then(postSetup)}>Send the setup to Keel again</button>
    </section>
  );
}

function SheetFlow({ c, postSetup }: { c: ApproverController; postSetup: (m: any) => void }) {
  const words = useMemo(() => sheetLib.generateWords().split(" "), []);
  const positions = useMemo(() => sheetLib.confirmPositions(3) as number[], []);
  const [phase, setPhase] = useState<"show" | "confirm" | "safe" | "done">(c.sheet ? "done" : "show");
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const derived = useRef<any>(null);
  useEffect(() => () => { if (derived.current) sdk.bytes.zeroize(derived.current.safe.mldsaSeed); }, []);
  if (!c.account) return <Notice tone="warn" title="Create your Approver key first" />;
  if (phase === "safe") return <SafeAccountRegister d={derived.current} setup={realSafeSetup(c)} onDone={async (registered) => {
    const d = derived.current;
    await c.saveSheet({ sheetTip: d.tip, safeAccount: d.safe.address, safePublicKey: sdk.bytes.hex(d.safe.pqPublicKey) });
    sdk.bytes.zeroize(d.safe.mldsaSeed);
    derived.current = null;
    void registered;
    void c.factsMessage().then(postSetup);
    setPhase("done");
  }} />;
  if (phase === "show") return (
    <section>
      <h1>Your recovery sheet</h1>
      <p className="lede">Write these 24 words on paper, in order. Don't photograph them or store them on a computer.</p>
      <Notice tone="warn" title="Anyone with these words controls your safe account">If you ever use the sheet, everything moves to the safe account it controls. Keep the paper as safe as cash.</Notice>
      <ol className="words" aria-label="Recovery words">{words.map((w, i) => <li key={i}>{w}</li>)}</ol>
      <button className="btn" onClick={() => setPhase("confirm")}>I've written them down</button>
    </section>
  );
  if (phase === "confirm") return (
    <section>
      <h1>Check three words</h1>
      <p>So we know the paper is right.</p>
      <form onSubmit={async (e) => {
        e.preventDefault();
        if (!positions.every((p) => (answers[p] ?? "").trim().toLowerCase() === words[p - 1])) { setErr("At least one word doesn't match. Check your paper."); return; }
        const d = sheetLib.deriveSheet(words.join(" "), c.account);
        if (!config.isLocal) { derived.current = d; setPhase("safe"); return; } // QoreChain: the safe account registers first
        await c.saveSheet({ sheetTip: d.tip, safeAccount: d.safe.address, safePublicKey: sdk.bytes.hex(d.safe.pqPublicKey) });
        sdk.bytes.zeroize(d.safe.mldsaSeed);
        void c.factsMessage().then(postSetup);
        setPhase("done");
      }}>
        {positions.map((p) => (
          <Field key={p} label={`Word ${p}`}>{(id) => <input id={id} value={answers[p] ?? ""} onChange={(e) => setAnswers({ ...answers, [p]: e.target.value })} autoComplete="off" spellCheck={false} />}</Field>
        ))}
        {err && <Notice tone="bad" title="Not yet">{err}</Notice>}
        <button className="btn" type="submit">Confirm</button>
      </form>
    </section>
  );
  return (
    <section>
      <Notice tone="ok" title="Recovery sheet set">Safe account <span className="mono">{groupedAddr(c.sheet!.safeAccount)}</span>. Return to Keel to continue.</Notice>
      <Details>
        <p className="small">The sheet's hash-chain tip is committed when the account opens (or with SET SAFE ACCOUNT). This Approver keeps only the tip and the safe address, never the words, and refuses to approve any other tip or safe account.</p>
        {config.isLocal
          ? <p className="small">KeelAccounts accepts a safe account only if it has its own registered post-quantum key. On this local test chain the key-registry stand-in reports the safe account's public key, which this Approver passes to Keel (public facts only). On QoreChain the safe account registers itself.</p>
          : <p className="small">On QoreChain the safe account must have its own registered key before your account opens. This window registered it right after you confirmed the words (unless you skipped that; then Keel opens without the safe account, and you can add one later on the Safety page: a new safe account waits 72 hours).</p>}
      </Details>
      <button className="btn secondary" onClick={() => void c.factsMessage().then(postSetup)}>Send the setup to Keel again</button>
    </section>
  );
}

/** A failure of the connection itself (fetch could not reach the server), not an answer from the chain. */
export function isNetworkError(e: any): boolean {
  const m = String(e?.message ?? e ?? "");
  return (e?.name === "TypeError" && /fetch|network|load failed/i.test(m)) || /Failed to fetch|NetworkError|ERR_NETWORK|ECONNRESET|ETIMEDOUT|Unavailable|Timeout/i.test(m) || e?.code === "Unavailable" || e?.code === "Timeout";
}

/** Registration fee of the safe account's first tx (600,000 gas at 0.15 uqor/gas = 90,000 uqor) plus a margin. */
const SAFE_FEE_UQOR = sdk.safe.SAFE_SETUP_UQOR as bigint; // register + window + acceptAsSafe + close (sdk/keel/safe.js)

export type SafeSetup = (d: any, onStep: (step: string) => void) => Promise<void>;

/**
 * The real set-up of the sheet's safe account on QoreChain, in the chain's order: register its key (its first tx), open
 * a short window that lists only KeelAccounts, send acceptAsSafe(account, true) from the safe address, close the window.
 * The safe account's own keys are in `d`; the account being opened is this Approver's account (known before `open`).
 */
export function realSafeSetup(c: ApproverController): SafeSetup {
  return async (d, onStep) => {
    const inpage = await import("keel-sdk/inpage");
    const session = inpage.createInpageProvider({ withPrivateKey: async (_a: string, fn: any) => fn(d.safe.privateKey), lcd: config.lcd });
    await sdk.safe.acceptAsOwnSafe({ provider: c.providers[0], session, manifest: c.manifest, account: c.account!, safe: { privateKey: d.safe.privateKey, mldsaSeed: d.safe.mldsaSeed }, onStep });
  };
}

const SAFE_STEP_WORDS: Record<string, string> = {
  registering: "Registering the safe account's key on QoreChain…",
  window: "Opening a short login for the safe account…",
  accepting: "The safe account is accepting your account…",
  closing: "Closing the safe account's login…",
};

/**
 * QoreChain only (D27): the safe account must have its own registered quantum-safe key before KeelAccounts accepts it.
 * Right after the sheet is confirmed this window still holds the two keys the words derive (sdk/keel/sheet.js), so it
 * registers the safe account itself as soon as the address holds the fee: the account's first tx, classical-only with
 * a proof of possession by its own ML-DSA-87 key. The keys are wiped when this screen goes (they live on paper only).
 */
export function SafeAccountRegister({ d, onDone, setup }: { d: any; onDone: (registered: boolean) => Promise<void>; setup: SafeSetup }) {
  const [state, setState] = useState<"waiting" | "registering" | "failed">("waiting");
  const [step, setStep] = useState<string>("registering");
  const [bal, setBal] = useState<bigint | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [net, setNet] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const qor1 = sdk.approver.cosmos.qorOf(d.safe.address);
  useEffect(() => {
    let on = true;
    (async () => {
      const inpage = await import("keel-sdk/inpage");
      while (on) {
        try {
          const b: bigint = await inpage.uqorBalance({ address: d.safe.address, lcd: config.lcd });
          if (!on) return;
          setBal(b); setNet(null);
          if (b >= SAFE_FEE_UQOR) {
            setState("registering");
            await setup(d, setStep);
            if (on) await onDone(true);
            return;
          }
        } catch (e: any) {
          if (!on) return;
          // A dropped connection (seen on Diana: "Failed to fetch" after the computer suspended its network) is not a
          // refusal: keep waiting and try again. every step of the set-up is idempotent (it checks the chain first).
          if (isNetworkError(e)) { setNet(e?.message ?? String(e)); setState("waiting"); }
          else { setErr(e?.message ?? String(e)); setState("failed"); return; }
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
    })();
    return () => { on = false; };
  }, [attempt]);
  return (
    <section>
      <h1>Register your safe account</h1>
      <p>Your sheet controls a <b>safe account</b>. On QoreChain it needs its own post-quantum key and must accept your account once; this window does both. The fees come to about 0.22 test QOR.</p>
      <p>Send 0.3 test QOR to the safe account (0.25 is the least this window waits for):</p>
      <p className="address" aria-label="Safe account QoreChain address">{qor1}</p>
      <p className="mono small" aria-label="Safe account address">{d.safe.address}</p>
      {state === "waiting" && <p role="status" className="hint">Waiting for the fees to arrive{bal !== null ? ` (now ${Number(bal) / 1e6} QOR)` : ""}… This window registers it by itself.</p>}
      {state === "registering" && <p role="status" className="hint">{SAFE_STEP_WORDS[step] ?? "Setting up the safe account…"}</p>}
      {net && state === "waiting" && <p role="status" className="hint">Connection problem ({net}); trying again…</p>}
      {state === "failed" && (
        <>
          <Notice tone="bad" title="The safe account was not set up">{err} Nothing is lost: try again, or open without the safe account and add it later on the Safety page.</Notice>
          <button className="btn" onClick={() => { setErr(null); setState("waiting"); setAttempt((n) => n + 1); }}>Try again</button>
        </>
      )}
      <Details><p className="small">Registering is the safe account's first transaction (QoreChain allows it without a post-quantum signature only once, so nobody else can register a key for it first). Its proof of possession is signed by the safe account's own ML-DSA-87 key, derived from your words. After that it opens a short login that lists only Keel's accounts contract, sends one acceptance for your account from the safe account, and closes the login. Neither key is stored: this window forgets them when you leave this screen.</p></Details>
      <button className="btn secondary" disabled={state === "registering"} onClick={() => void onDone(false)}>Skip: open without the safe account for now</button>
    </section>
  );
}

function Connect({ c, postSetup }: { c: ApproverController; postSetup: (m: any) => void }) {
  useEffect(() => { if (c.account) void c.factsMessage().then(postSetup); }, [c.account]);
  return c.account ? <Notice tone="ok" title="Connected">Keel now knows this Approver's public key. You can keep this window open.</Notice> : <Notice tone="warn" title="No Approver key here yet" />;
}
