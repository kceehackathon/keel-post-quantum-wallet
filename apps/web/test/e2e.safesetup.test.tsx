// @vitest-environment jsdom
// The sheet's safe account accepts the account from the Approver's set-up screen, WITHOUT impersonation (the path a
// real chain takes): register key -> short window listing only KeelAccounts -> acceptAsSafe from the safe -> close.
// The window and key rules come from the SDK's MODEL session provider; the contract is the real KeelAccounts.
import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor as rtlWaitFor } from "@testing-library/react";
import sdkApp from "keel-sdk/app";
import sdkAp from "keel-sdk/approver";
import { getBytes } from "ethers";
import { approveNext, contracts, fireEvent, makePair, onboard, renderPair, rpcCall, waitFor } from "./helpers";

vi.mock("keel-sdk/inpage", () => ({
  createInpageProvider: () => null,
  qoreCosmos: {},
  uqorBalance: async () => 300_000n,
  registerOwnKey: async () => ({ txHash: "AB", address: "0x" }),
}));
import { SafeAccountRegister } from "../src/approver/ApproverApp";

const T = { timeout: 30_000 };
afterEach(() => { cleanup(); window.location.hash = "#/"; });

/** A model session for the safe address that moves the EVM nonce like a Cosmos tx does and records the order. */
function safeSession(app: any, safe: { privateKey: string }, order: string[]) {
  return new sdkApp.model.ModelSessionProvider({
    getBlockNumber: () => app.provider.getBlockNumber(),
    withPrivateKey: async (_a: string, fn: any) => fn(safe.privateKey),
    onWindowTx: async (address: string, what: string) => {
      order.push(what);
      const n = await app.provider.getTransactionCount(address, "pending");
      await rpcCall("hardhat_setNonce", [address, "0x" + (n + 1).toString(16)]);
    },
  });
}

describe("safe account accepts from the Approver (no impersonation)", () => {
  it("e2e.safe_setup_screen_registers_windows_accepts_closes_and_onboarding_continues", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    const pass = await onboard(p, ui, { stopBeforeOpen: true });
    const app = p.app, account = app.address!, safe = app.approverInfo!.safeAccount!;
    const c = contracts(p);
    const d = sdkAp.approver.sheet.deriveSheet((p as any).sheetWords.join(" "), account);
    expect(d.safe.address).toBe(safe);
    const bridge = app.bridge!;
    app.bridge = null; // the real-chain path: no impersonation shortcut, no auto-accept at open
    await rpcCall("hardhat_setBalance", [safe, "0x" + (10n ** 18n).toString(16)]);

    // 1. onboarding refuses to go on with the sheet while the safe has not accepted, and offers the fallback
    const open = ui.appEl.getByRole("button", { name: "Open and log in" }) as HTMLButtonElement;
    await waitFor(() => expect(open.disabled).toBe(true), T);
    expect(ui.appEl.getByRole("button", { name: "Open without the sheet for now" })).toBeTruthy();
    expect(await c.accounts.acceptsAsSafe(safe, account)).toBe(false);

    // 2. the Approver's set-up screen does the whole sequence once the fees are there
    const order: string[] = [];
    const session = safeSession(app, d.safe, order);
    const keyRegistry = session.registerKey.bind(session);
    session.registerKey = async (a: any) => { const r = await keyRegistry(a); await bridge.registerKeyStatus(a.address, a.pqPublicKey); return r; }; // the chain's own key registry
    const steps: string[] = [];
    const setup = (dd: any, onStep: (s: string) => void) => sdkAp.safe.acceptAsOwnSafe({ provider: app.provider, session, manifest: app.manifest, account, safe: { privateKey: dd.safe.privateKey, mldsaSeed: dd.safe.mldsaSeed }, onStep: (s: string) => { steps.push(s); onStep(s); }, noncePoll: { pollMs: 20, tries: 50 } });
    const done = vi.fn(async () => {});
    render(<SafeAccountRegister d={d} onDone={done} setup={setup} />);
    await rtlWaitFor(() => expect(done).toHaveBeenCalledWith(true), T);
    expect(order).toEqual(["register", "open", "close"]);
    expect(steps).toEqual(["registering", "window", "accepting", "closing"]);
    expect(await c.accounts.acceptsAsSafe(safe, account)).toBe(true);
    expect(screen.queryByText("The safe account was not set up")).toBeNull();

    // 3. onboarding re-checks by itself, enables the button, and opens the account with the sheet
    await waitFor(() => expect((ui.appEl.getByRole("button", { name: "Open and log in" }) as HTMLButtonElement).disabled).toBe(false), T);
    expect(ui.appEl.getByTestId("safe-acceptance").textContent).toContain("It has accepted");
    fireEvent.click(ui.appEl.getByRole("button", { name: "Open and log in" }));
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/^Logged in · /, {}, { timeout: 60_000 });
    expect((await c.policy.sheetOf(account))[0]).toBe(safe);
  }, 120_000);

  it("e2e.safe_setup_screen_says_so_in_plain_words_when_it_fails_and_keeps_the_fallback", async () => {
    const done = vi.fn(async () => {});
    const setup = vi.fn(async () => { throw new Error("the chain refused the window"); });
    const d = { safe: { address: "0x" + "11".repeat(20), privateKey: "0x" + "22".repeat(32), mldsaSeed: new Uint8Array(32) } };
    render(<SafeAccountRegister d={d} onDone={done} setup={setup} />);
    await screen.findByText(/The safe account was not set up/, {}, T);
    expect(screen.getByText(/the chain refused the window/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip: open without the safe account for now" }));
    await rtlWaitFor(() => expect(done).toHaveBeenCalledWith(false), T);
    void getBytes;
  });
});
