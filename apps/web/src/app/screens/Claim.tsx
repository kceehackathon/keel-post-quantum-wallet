import React, { useEffect, useState } from "react";
import { getAddress } from "ethers";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { Failure, Notice, Unavailable, figureStyle } from "../../shared/ui";
import { shortAddr, usd, whenWords } from "../../shared/format";
import { chainTimeToDate } from "../state";
import type { Claim } from "../data/chain";

/** Claim money sent to you (#/claim/:id) or a pay link (#/link/:id?s=secret). */
export function ClaimPage({ kind, id, secret }: { kind: "claim" | "link"; id: string; secret?: string }) {
  const { app, snap } = useApp();
  const act = useAction();
  const [state, setState] = useState<"loading" | "missing" | "ready">("loading");
  const [claim, setClaim] = useState<Claim | null>(null);
  const d = app.data.fusdDecimals;
  const okId = /^\d+$/.test(id);
  const reload = async () => {
    if (!okId) return;
    const c = await app.data.claimOf(BigInt(id));
    setClaim(c);
    setState(c ? "ready" : "missing");
  };
  useEffect(() => { reload().catch(() => setState("missing")); }, [id]);

  if (!okId) return <Notice tone="bad" title="This link is incomplete">Ask the sender for the full link.</Notice>;
  if (!app.manifest.contracts.ClaimDesk) return <div className="card narrow"><h1>Claim money</h1><Unavailable what="Claims and pay links" why="This deployment has no ClaimDesk." /></div>;
  if (state === "loading") return <p className="muted" role="status">Reading the claim…</p>;
  if (state === "missing" || !claim) return <div className="card narrow"><h1>Claim money</h1><Notice tone="bad" title="No such claim">There is no claim or pay link with this number.</Notice></div>;

  const deskInLogin = app.manifest.windowTargets.includes(String(app.manifest.contracts.ClaimDesk).toLowerCase());
  const mine = !!app.address && claim.to !== "0x0000000000000000000000000000000000000000" && getAddress(claim.to) === getAddress(app.address);
  const open = claim.state === 1;
  async function doClaim() {
    if (kind === "claim") return app.client!.claim(BigInt(id));
    return app.client!.claimLink({ linkId: BigInt(id), secret: secret!, pollMs: 1500, nudge: app.bridge ? () => app.bridge!.mine() : null });
  }
  return (
    <section className="card narrow" aria-labelledby="claim-t">
      <h1 id="claim-t">{kind === "link" ? "Someone sent you a pay link" : "Money is waiting for you"}</h1>
      <p className="balance num" style={figureStyle(usd(claim.amount, d), "fUSD")}>{usd(claim.amount, d)}<small>fUSD</small></p>
      <p className="muted">From {shortAddr(claim.from)}. {open ? `Claim it before ${whenWords(chainTimeToDate(claim.expiresAt, snap)).replace(/^on /, "")}.` : claim.state === 2 ? "Already claimed." : claim.state === 3 ? "The sender cancelled it." : "It went back to the sender."}</p>
      {kind === "link" && !secret && <Notice tone="bad" title="The secret part of the link is missing">Ask the sender for the full link.</Notice>}
      {kind === "claim" && open && app.address && !mine && <Notice tone="warn" title="Not addressed to this account">Only {shortAddr(claim.to)} can claim it.</Notice>}
      {!deskInLogin && <Notice tone="warn" title="This deployment's login doesn't cover claiming">Claiming is a call to ClaimDesk, which this deployment's login list doesn't include. Nothing can be claimed from this browser.</Notice>}
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title="Claimed">{act.done}</Notice>}
      <button className="btn wide" disabled={act.busy || !open || !deskInLogin || (kind === "link" && !secret) || !app.client || (kind === "claim" && !mine)} onClick={() => act.run(async () => { const r = await doClaim(); await reload(); return r; }, () => "The money is in your account.")}>{act.busy ? "Claiming…" : "Claim"}</button>
      {!app.client && <p className="hint">Set up Keel in this browser first to claim.</p>}
      {kind === "link" && <p className="hint">Two steps a block apart (commit, then reveal), so nobody watching can take it first.</p>}
    </section>
  );
}
