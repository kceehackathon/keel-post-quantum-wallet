// @vitest-environment jsdom
// Regressions for what the real QoreChain Diana run exposed (docs/LIVE_APP_RUN.md "Bugs found on the real chain").
import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { Wallet } from "ethers";

const calls = { balance: 0, register: 0 };
vi.mock("keel-sdk/inpage", () => ({
  createInpageProvider: () => null,
  qoreCosmos: {},
  uqorBalance: async () => {
    calls.balance++;
    if (calls.balance === 1) throw new TypeError("Failed to fetch"); // the dropped connection seen on Diana
    return 300_000n; // at least the whole set-up (register + window + accept + close)
  },
  registerOwnKey: async () => { calls.register++; return { txHash: "AB", address: "0x" }; },
}));

import { SafeAccountRegister, isNetworkError } from "../src/approver/ApproverApp";
import sdkApp from "keel-sdk/app";
import { KeelApp } from "../src/app/services";
import { App } from "../src/app/App";
import { manifest, rpcUrl } from "./helpers";

afterEach(() => cleanup());

describe("Diana regressions", () => {
  it("unit.safe_account_registration_survives_a_dropped_connection", async () => {
    // Bug 3 (Diana, 2026-11-29): one "Failed to fetch" while polling the safe account's balance ended the screen with
    // "The safe account was not registered", although the fee had arrived; the account never registered.
    const w = Wallet.createRandom();
    const d = { safe: { address: w.address, privateKey: w.privateKey, mldsaSeed: new Uint8Array(32).fill(7) } };
    const done = vi.fn(async () => {});
    const setup = vi.fn(async () => { calls.register++; });
    render(<SafeAccountRegister d={d} onDone={done} setup={setup} />);
    await waitFor(() => expect(done).toHaveBeenCalledWith(true), { timeout: 10_000 });
    expect(calls.balance).toBe(2);
    expect(calls.register).toBe(1);
    expect(setup).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("The safe account was not set up")).toBeNull();
  }, 20_000);

  it("unit.deep_link_survives_reload_before_keys_are_read", async () => {
    // Bug 4 (Diana run, 2026-11-29): a returning user who opens #/send (or reloads it) was shown onboarding while the
    // browser's storage was still being read, which moved the page to #/onboard and then to Home.
    const store = sdkApp.walletkey.memoryStore();
    await sdkApp.walletkey.WalletKey.create({ store });
    const kv = new Map<string, string>();
    const app = new KeelApp({ manifestJson: manifest(), evmRpc: rpcUrl(), store, kv: { getItem: (k) => kv.get(k) ?? null, setItem: (k, v) => void kv.set(k, v) }, transport: () => ({ request: async () => [] }) });
    window.location.hash = "#/send";
    render(<App app={app} />);
    await new Promise((r) => setTimeout(r, 1500));
    expect(window.location.hash).toBe("#/send");
    expect(screen.queryByText("Set up Keel")).toBeNull();
    expect(screen.queryByText(/Reading the chain/)).not.toBeNull();
    await app.load();
    await waitFor(() => expect(screen.queryByText(/Reading the chain/)).toBeNull(), { timeout: 15_000 });
    window.location.hash = "#/";
  }, 30_000);

  it("unit.network_errors_are_told_apart_from_refusals", () => {
    expect(isNetworkError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isNetworkError({ code: "Timeout", message: "register: X not included after 40 polls" })).toBe(true);
    expect(isNetworkError(new Error("Refused: register: broadcast refused: account already registered"))).toBe(false);
    expect(isNetworkError(new Error("BadPossession: the possession proof does not verify"))).toBe(false);
  });
});
