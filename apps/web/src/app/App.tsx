import React, { createContext, useContext, useEffect, useState } from "react";
import { Icon, Mark, Notice, Pill } from "../shared/ui";
import { BLOCK_SECONDS, config } from "../shared/config";
import { blocksToDuration } from "../shared/format";
import type { KeelApp } from "./services";
import { isLoggedIn, useSnapshot, type Snapshot } from "./state";
import { Onboard } from "./screens/Onboard";
import { Home } from "./screens/Home";
import { SendPage } from "./screens/Send";
import { Safety } from "./screens/Safety";
import { ClaimPage } from "./screens/Claim";
import { ThiefPage } from "./screens/Thief";
import { SwapPage } from "./screens/Swap";
import { EarnPage } from "./screens/Earn";
import { AcceptSafePage } from "./screens/AcceptSafe";
import { BorrowPage } from "./screens/Borrow";

type Ctx = { app: KeelApp; snap: Snapshot; refresh: (onApplied?: () => void) => Promise<void>; go: (to: string) => void };
const AppCtx = createContext<Ctx | null>(null);
export const useApp = () => {
  const c = useContext(AppCtx);
  if (!c) throw new Error("no app context");
  return c;
};

/** Minimal hash router: "#/send?tab=withdraw" -> { path: "/send", query }. */
export function parseHash(h: string) {
  const raw = h.replace(/^#/, "") || "/";
  const [path, q = ""] = raw.split("?");
  return { path: path || "/", query: Object.fromEntries(new URLSearchParams(q)) as Record<string, string> };
}
function useHash() {
  const [h, setH] = useState(() => window.location.hash);
  useEffect(() => {
    const on = () => setH(window.location.hash);
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return parseHash(h);
}

/** "Logged in · 5 h 41 m left" / "Logged out" / "Frozen". Words and symbol, not colour alone. */
export function StatusPill({ snap }: { snap: Snapshot }) {
  const a = snap.account;
  if (!a || !a.opened) return <Pill kind="out">Not set up yet</Pill>;
  if (a.frozen) return <Pill kind="frozen">Frozen</Pill>;
  const left = Number(a.sessionUntilBlock) - snap.head;
  if (isLoggedIn(snap)) return <Pill kind="in">Logged in · {blocksToDuration(left, BLOCK_SECONDS)} left</Pill>;
  return <Pill kind="out">Logged out</Pill>;
}

export function App({ app }: { app: KeelApp }) {
  const { snap, refresh } = useSnapshot(app);
  return <AppView app={app} snap={snap} refresh={refresh} />;
}

/** The whole app for a given snapshot (App reads the chain; the design fixture in scripts/stress passes made-up data). */
export function AppView({ app, snap, refresh }: { app: KeelApp; snap: Snapshot; refresh: (onApplied?: () => void) => Promise<void> }) {
  const { path, query } = useHash();
  const go = (to: string) => { window.location.hash = to; };
  const onboarded = !!snap.account?.opened;
  const needsOnboarding = snap.ready && !onboarded && !path.startsWith("/claim") && !path.startsWith("/link") && !path.startsWith("/accept-safe");

  let page: React.ReactNode;
  if (!snap.ready) page = <p className="muted" role="status">Reading the chain…</p>;
  else if (path === "/accept-safe") page = <AcceptSafePage query={query} />;
  else if (needsOnboarding || path === "/onboard") page = <Onboard />;
  else if (path === "/send") page = <SendPage tab={query.tab} />;
  else if (path === "/safety") page = <Safety />;
  else if (path === "/thief") page = <ThiefPage />;
  else if (path === "/swap") page = <SwapPage />;
  else if (path === "/earn") page = <EarnPage />;
  else if (path === "/borrow") page = <BorrowPage />;
  else if (path.startsWith("/claim/")) page = <ClaimPage kind="claim" id={path.slice(7)} />;
  else if (path.startsWith("/link/")) page = <ClaimPage kind="link" id={path.slice(6)} secret={query.s} />;
  else page = <Home />;

  const nav = [
    ["/", "Home"],
    ["/send", "Send"],
    ...(app.manifest.contracts.KeelPools ? [["/swap", "Swap"], ["/earn", "Earn"]] : []),
    ["/borrow", "Borrowing"],
    ["/safety", "Safety"],
    ["/thief", "Thief view"],
  ];
  return (
    <AppCtx.Provider value={{ app, snap, refresh, go }}>
      <a className="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      <header className="topbar">
        <div className="topbar-in">
          <a className="brand" href="#/"><Mark /> Keel</a>
          {onboarded && (
            <nav className="nav" aria-label="Main">
              {nav.map(([to, label]) => (
                <a key={to} href={`#${to}`} aria-current={path === to ? "page" : undefined}>{label}</a>
              ))}
            </nav>
          )}
          <span className="status"><StatusPill snap={snap} /></span>
        </div>
      </header>
      <div className="shell">
        {config.isLocal && (
          <div className="banner" role="note">
            <Icon name="info" />
            <span><b>Local test chain</b>, not QoreChain. Test tokens only: nothing here is real money. <a href="#/safety">What runs where</a></span>
          </div>
        )}
        {!config.isLocal && (
          <div className="banner" role="note" data-testid="network-banner">
            <Icon name="info" />
            <span><b>QoreChain Diana testnet.</b> Test money only: nothing here has real value. <a href="#/safety">What runs where</a></span>
          </div>
        )}
        {app.approverBusy && (
          <Notice tone="warn" title="Waiting for your Approver">
            Read what the Approver window shows, then approve or decline there.
          </Notice>
        )}
        {snap.error && (
          <Notice tone="bad" title="Can't read the chain right now">
            <p>Keel keeps trying every few seconds.</p>
            <details><summary>Details</summary><pre>{snap.error}</pre></details>
          </Notice>
        )}
        <main id="main" tabIndex={-1} style={{ outline: "none" }}>{page}</main>
        <footer className="footer">Testnet software, not audited for real money. Build {config.build.commit}.</footer>
      </div>
    </AppCtx.Provider>
  );
}
