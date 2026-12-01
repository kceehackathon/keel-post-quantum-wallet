// Test kit: the real app (KeelApp + React screens) and the real Approver (ApproverController + React screens) side by
// side in one jsdom page, joined by the SDK's DirectTransport (the same protocol messages the browser's postMessage
// transport carries, JSON round-tripped). The chain is a real local Hardhat node with the stand-ins.
import React from "react";
import http from "node:http";
import { inject, expect } from "vitest";
import { render, screen, within, fireEvent, waitFor, act } from "@testing-library/react";
import { Contract } from "ethers";
import sdkApp from "keel-sdk/app";
import sdkAp from "keel-sdk/approver";
import { KeelApp } from "../src/app/services";
import { App } from "../src/app/App";
import { ApproverController } from "../src/approver/controller";
import { ApproverApp } from "../src/approver/ApproverApp";

export { screen, within, fireEvent, waitFor, act };
export const manifest = () => (inject as any)("manifest") as any;
/** The M2 system (pools fETH/fUSD 0, fBTC/fUSD 1, WQOR/fUSD 2, seeded and warm) on the same test node. */
export const manifestM2 = () => (inject as any)("manifestM2") as any;
export const rpcUrl = () => (inject as any)("rpc") as string;

export function memKV() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => (m.has(k) ? m.get(k)! : null), setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
}

/**
 * A JSON-RPC man-in-the-middle in front of the Hardhat node. `rewrite(req, result)` may change any answer; `answer(req)`
 * may answer a request itself. Used to impersonate a lying RPC endpoint (mismatch test) or a KeelLens (lens test).
 */
export async function rpcProxy(target: string, o: { answer?: (req: any) => any; rewrite?: (req: any, result: any) => any } = {}) {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "null");
    const one = async (r: any) => {
      const mine = o.answer?.(r);
      if (mine !== undefined) return { jsonrpc: "2.0", id: r.id, result: mine };
      const up = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r) }).then((x) => x.json());
      if (o.rewrite && up.result !== undefined) up.result = o.rewrite(r, up.result);
      return up;
    };
    const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(out));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export function makePair(o: { appRpc?: string; approverRpcs?: string[]; manifestJson?: any } = {}) {
  const m = o.manifestJson ?? manifest();
  const parsed = sdkAp.deployments.parseManifest(m);
  const approver = new ApproverController({ manifest: parsed, store: sdkAp.walletkey.memoryStore(), rpcUrls: o.approverRpcs ?? [rpcUrl()] });
  const direct = new sdkApp.protocol.DirectTransport({ handle: (msg: any) => approver.handle(msg, { origin: "http://localhost:5173" }), facts: () => approver.factsMessage() });
  const requests: any[] = [];
  const transport = { request: (f: any) => { requests.push(f); return direct.request(f); }, facts: (o: any) => direct.facts(o) };
  const app = new KeelApp({ manifestJson: m, evmRpc: o.appRpc ?? rpcUrl(), store: sdkApp.walletkey.memoryStore(), kv: memKV(), transport: () => transport });
  return { app, approver, requests, transport, direct };
}

export async function renderPair(p: ReturnType<typeof makePair>) {
  await p.approver.load();
  await p.app.load();
  // The Approver's facts push, through the protocol's own validation (as the browser transport does it).
  const postSetup = (msg: any) => { void p.app.acceptFacts(sdkApp.protocol.validateFacts(msg, { chainId: p.app.chainId })); };
  const r = render(
    <div>
      <div data-testid="app"><App app={p.app} /></div>
      <div data-testid="approver"><ApproverApp c={p.approver} postSetup={postSetup} /></div>
    </div>,
  );
  const appEl = within(screen.getByTestId("app"));
  const apEl = within(screen.getByTestId("approver"));
  return { ...r, appEl, apEl, postSetup };
}

const T = { timeout: 30_000 };

/** Wait for the Approver's request screen, check nothing, press Approve (types the passphrase if locked). */
export async function approveNext(apEl: ReturnType<typeof within>, pass?: string) {
  const btn = await apEl.findByRole("button", { name: "Approve" }, T).catch((e) => {
    throw new Error("no approval request appeared. Page text: " + document.body.textContent?.slice(0, 3000) + "\n" + e.message.slice(0, 200));
  });
  const field = apEl.queryByLabelText("Passphrase");
  if (field && pass) fireEvent.change(field, { target: { value: pass } });
  fireEvent.click(btn);
}

/** Full onboarding through both UIs. Returns the passphrase. */
export async function onboard(p: ReturnType<typeof makePair>, ui: Awaited<ReturnType<typeof renderPair>>, o: { stopBeforeOpen?: boolean } = {}) {
  const { appEl, apEl } = ui;
  fireEvent.click(await appEl.findByRole("button", { name: "Make the wallet key" }, T));
  await appEl.findByRole("button", { name: "Open the Approver" }, T);
  // The app would open approve.html#/create?account=...; here the Approver is already on the page.
  window.location.hash = `#/create?account=${p.app.address}`;
  const passEl = await apEl.findByLabelText("Generated passphrase", {}, T);
  const pass = passEl.textContent!;
  fireEvent.click(apEl.getByLabelText("I have written my passphrase down"));
  fireEvent.click(apEl.getByRole("button", { name: "Create the Approver key" }));
  await apEl.findByRole("button", { name: "Download backup file" }, T);
  // Backup check with the real exported file text and the passphrase (A3.2).
  const backup = p.approver.exportBackup();
  const fileInput = apEl.getByLabelText("Check the backup: choose the file you downloaded") as HTMLInputElement;
  const file = new File([backup.text], backup.filename, { type: "application/json" });
  Object.defineProperty(fileInput, "files", { value: [file] });
  fireEvent.change(fileInput);
  fireEvent.change(apEl.getByLabelText("Passphrase"), { target: { value: pass } });
  await waitFor(() => expect((apEl.getByRole("button", { name: "Check the backup" }) as HTMLButtonElement).disabled).toBe(false), T);
  fireEvent.click(apEl.getByRole("button", { name: "Check the backup" }));
  await apEl.findByText(/Your Approver key is ready/, {}, T);
  window.location.hash = "#/onboard";
  fireEvent.click(await appEl.findByRole("button", { name: "Get test funds" }, T));
  fireEvent.click(await appEl.findByRole("button", { name: "Register with the Approver" }, T));
  await approveNext(apEl, pass);
  // Recovery sheet in the Approver.
  await appEl.findByRole("button", { name: "Make the sheet in the Approver" }, T);
  window.location.hash = "#/sheet";
  const list = await apEl.findByRole("list", { name: "Recovery words" }, T);
  const words = within(list).getAllByRole("listitem").map((li) => li.textContent!.trim());
  expect(words).toHaveLength(24);
  (p as any).sheetWords = words; // so a test can derive the safe account's keys, as the Approver does
  fireEvent.click(apEl.getByRole("button", { name: "I've written them down" }));
  await apEl.findByRole("button", { name: "Confirm" }, T);
  for (let n = 1; n <= 24; n++) {
    const f = apEl.queryByLabelText(`Word ${n}`);
    if (f) fireEvent.change(f, { target: { value: words[n - 1] } });
  }
  fireEvent.click(apEl.getByRole("button", { name: "Confirm" }));
  await apEl.findByText(/Recovery sheet set/, {}, T);
  window.location.hash = "#/onboard";
  if (o.stopBeforeOpen) { await appEl.findByRole("button", { name: "Open and log in" }, T); return pass; }
  fireEvent.click(await appEl.findByRole("button", { name: "Open and log in" }, T));
  await approveNext(apEl, pass);
  await appEl.findByText(/^Logged in · /, {}, { timeout: 60_000 }).catch((e) => {
    throw new Error("not logged in. Status: " + [...document.querySelectorAll(".pill")].map((x) => x.textContent).join(" | ") + " Page: " + document.body.textContent?.slice(0, 1500));
  });
  return pass;
}

// ------------------------------------------------------------------ real-system helpers

/** Raw JSON-RPC to the test node. */
export async function rpcCall(method: string, params: any[] = []) {
  const r = await fetch(rpcUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(r.error.message);
  return r.result;
}

/** Move the test chain's clock forward (24-hour holds) and mine a block. */
export async function skipTime(seconds: number) {
  await rpcCall("evm_increaseTime", [seconds]);
  await rpcCall("evm_mine", []);
}

/** "Get test fUSD" through the Home screen (mint to the deposit address, credited by the local keeper stand-in). */
export async function getTestFusd(ui: { appEl: ReturnType<typeof within> }) {
  window.location.hash = "#/";
  fireEvent.click(await ui.appEl.findByRole("button", { name: "Get test fUSD" }, T));
  await ui.appEl.findByText(/test fUSD sent to your deposit address and credited/, {}, T);
}

/** Contracts of the test system (real M1), with the IKeelAccounts / IKeelPolicy / IKeelLedger ABIs. */
export function contracts(p: { app: KeelApp }) {
  const m = p.app.manifest;
  const A = sdkApp.abi.ABI;
  return {
    accounts: new Contract(m.contracts.KeelAccounts, A.IKeelAccounts, p.app.provider),
    policy: new Contract(m.contracts.KeelPolicy, [...A.IKeelPolicy, "function pendingOutflowsOf(address) view returns (uint256[])"], p.app.provider),
    ledger: new Contract(m.contracts.KeelLedger, A.IKeelLedger, p.app.provider),
    desk: new Contract(m.contracts.ClaimDesk, A.IClaimDesk, p.app.provider),
    fusd: new Contract(m.tokens.fUSD.address, ["function balanceOf(address) view returns (uint256)"], p.app.provider),
  };
}

/** The account's fUSD balance in Keel (KeelLedger.supplyOf), in base units. */
export async function balanceOf(p: { app: KeelApp }, who?: string): Promise<bigint> {
  return BigInt((await contracts(p).ledger.supplyOf(0, who ?? p.app.address)).amount);
}

/** Parsed events `name` of contract `c` matching the indexed `filter` values. */
export async function eventsOf(c: any, name: string, ...filter: any[]) {
  return (await c.queryFilter(c.filters[name](...filter))).map((e: any) => e.args);
}
