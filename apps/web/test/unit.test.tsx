// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { JsonRpcProvider, Wallet, getAddress } from "ethers";
import sdkApp from "keel-sdk/app";
import sdkAp from "keel-sdk/approver";
import * as qc from "keel-sdk/qore-cosmos";
import { isLookalike, lookalikesOf } from "../src/shared/lookalike";
import { formatCanBorrow, formatHealth } from "../src/shared/format";
import { fetchContext } from "../src/approver/context";
import { ApproverController, IDLE_MS } from "../src/approver/controller";
import { ApproverApp } from "../src/approver/ApproverApp";
import { manifest, rpcUrl } from "./helpers";

const PASS = "harbour lantern copper meadow violet anchor";
afterEach(() => { cleanup(); vi.useRealTimers(); window.location.hash = "#/"; });

async function controllerFor(account: string, idleMs?: number) {
  const parsed = sdkAp.deployments.parseManifest(manifest(), { requiredContracts: ["KeelAccounts", "KeelRender"] });
  const c = new ApproverController({ manifest: parsed, store: sdkAp.walletkey.memoryStore(), rpcUrls: [rpcUrl()], idleMs });
  await c.load();
  await c.create(account, PASS);
  return c;
}

describe("P16 W1 units", () => {
  it("unit.lookalike_warning_first4_last4", async () => {
    const real = "0x1234aBcDeF0123456789aBcDeF0123456789aBcD";
    const fake = "0x1234" + "0".repeat(32) + "abcd";
    expect(isLookalike(fake, real)).toBe(true); // same first 4 and last 4 hex digits, different address
    expect(isLookalike(real.toLowerCase(), real)).toBe(false); // the same address (case differs) is not a look-alike
    expect(isLookalike("0x1235" + fake.slice(6), real)).toBe(false); // first 4 differ
    expect(isLookalike(fake.slice(0, -1) + "e", real)).toBe(false); // last 4 differ
    expect(lookalikesOf(fake, [real, real.toLowerCase(), Wallet.createRandom().address])).toEqual([real]);
    // In the Approver: sending to the look-alike of an address used before raises a warning below the signed text.
    const account = Wallet.createRandom().address;
    const text = ["KEEL v1 SEND", "Chain 31337 (Local test chain)", `App ${manifest().contracts.KeelAccounts}`, `Account ${account}`, "Amount 5.00 fUSD", `Token ${manifest().tokens.fUSD.address}`, `To ${getAddress(fake.toLowerCase())}`, "Destination type SAVED PAYEE", "Memo none", "Nonce 0", "Valid until block 99"].join("\n");
    const ctx = await fetchContext({ account, items: [{ kind: "evm-call", text }] }, { manifest: manifest(), provider: new JsonRpcProvider(rpcUrl()), known: [real], sheet: null, ownPkHash: "0x" + "00".repeat(32) });
    expect(ctx.items[0].warnings.join(" ")).toMatch(/Look-alike address: 0x1234…abcd starts and ends like 0x1234…aBcD/i);
    const clean = await fetchContext({ account, items: [{ kind: "evm-call", text: text.replace(/To 0x[0-9a-fA-F]{40}/, `To ${real}`) }] }, { manifest: manifest(), provider: new JsonRpcProvider(rpcUrl()), known: [real], sheet: null, ownPkHash: "0x" + "00".repeat(32) });
    expect(clean.items[0].warnings).toEqual([]);
  });

  it("unit.health_and_can_borrow_rounded_down", () => {
    expect(formatHealth(14_299n)).toBe("1.42");
    expect(formatHealth(10_000n)).toBe("1.00");
    expect(formatHealth(9_999n)).toBe("0.99"); // never shown as 1.00 when it is below 1
    expect(formatHealth(28_500n)).toBe("2.85");
    expect(formatCanBorrow(1_242_859_999n)).toBe("1,242.85"); // 1,242.859999 -> 1,242.85, never rounded up
    expect(formatCanBorrow(999n)).toBe("0.00");
  });

  it("unit.approver_idle_lock_5min", async () => {
    expect(IDLE_MS).toBe(5 * 60_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const c = await controllerFor(Wallet.createRandom().address);
    render(<div data-testid="ap"><ApproverApp c={c} postSetup={() => {}} /></div>);
    const ap = within(screen.getByTestId("ap"));
    expect(c.state).toBe("unlocked");
    vi.advanceTimersByTime(IDLE_MS - 1000);
    expect(c.seeds.unlocked).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(c.seeds.unlocked).toBe(false);
    expect(c.state).toBe("locked");
    await vi.waitFor(() => expect(ap.getAllByText("Locked").length).toBeGreaterThan(0));
    // Unlock again; hiding the tab locks at once.
    await c.unlock(PASS);
    expect(c.state).toBe("unlocked");
    c.seeds.onHidden();
    expect(c.state).toBe("locked");
    // A wrong passphrase does not unlock.
    await expect(c.unlock("wrong passphrase entirely here")).rejects.toMatchObject({ code: "WrongPassphraseOrTampered" });
    expect(c.seeds.unlocked).toBe(false);
  });

  it("unit.approver_refuses_window_over_bounds", async () => {
    const w = Wallet.createRandom();
    const c = await controllerFor(w.address);
    render(<div data-testid="ap"><ApproverApp c={c} postSetup={() => {}} /></div>);
    const ap = within(screen.getByTestId("ap"));
    const targets = [...manifest().windowTargets];
    // A hostile page builds the MsgOpenEVMWindow bytes itself (the honest encoder refuses blocks > 17,280), protobuf by hand.
    const varint = (n: bigint) => { const o: number[] = []; do { let b = Number(n & 0x7fn); n >>= 7n; if (n > 0n) b |= 0x80; o.push(b); } while (n > 0n); return o; };
    const str = (f: number, s: string) => { const b = [...new TextEncoder().encode(s)]; return [...varint(BigInt((f << 3) | 2)), ...varint(BigInt(b.length)), ...b]; };
    const uint = (f: number, n: bigint) => [...varint(BigInt(f << 3)), ...varint(n)];
    const signBytes = (o: { blocks?: number; maxTxs?: number; maxValue?: bigint; allowedTargets?: string[] }) => {
      const value = Uint8Array.from([...str(1, sdkAp.approver.cosmos.qorOf(w.address)), ...uint(2, BigInt(o.blocks ?? 15_000)), ...uint(3, BigInt(o.maxTxs ?? 120)), ...str(4, String(o.maxValue ?? 12_000_000n)), ...(o.allowedTargets ?? targets).flatMap((t) => str(6, t))]);
      const msg = { typeUrl: qc.TYPE.openWindow, value };
      const t = qc.buildTx({ privateKey: w.privateKey, pqc: null, messages: [msg], fee: qc.feeFor(400_000), sequence: 0n, accountNumber: 0n, chainId: "keel-local-model" });
      return sdkAp.bytes.hex(qc.hybridSignBytesV2("keel-local-model", t.bodyBytes, t.authInfoBytes));
    };
    const ask = (calldata: string) => c.handle(sdkApp.protocol.makeRequest({ kind: "window-open", chainId: 31337, account: w.address, calldata }), { origin: "http://evil.example" });
    const cases: Array<[string, any, string]> = [
      ["blocks > 17,280", { blocks: 17_281 }, "WindowOverBounds"],
      ["txs > 200", { maxTxs: 201 }, "WindowOverBounds"],
      ["value > 20 QOR", { maxValue: 20_000_001n }, "WindowOverBounds"],
      ["an extra target", { allowedTargets: [...targets, "0x" + "ee".repeat(20)] }, "TargetsNotManifest"],
      ["a missing target", { allowedTargets: targets.slice(0, -1) }, "TargetsNotManifest"],
      ["a foreign target swapped in", { allowedTargets: ["0x" + "ee".repeat(20), ...targets.slice(1)] }, "TargetsNotManifest"],
    ];
    for (const [why, o, code] of cases) {
      const r = await ask(signBytes(o));
      expect(r.ok, why).toBe(false);
      expect(r.error.code, why).toBe(code);
      expect(c.pending, why).toBeNull(); // never reached the approval screen
      expect(await ap.findByText("Stopped. Nothing was signed.", { exact: false })).toBeTruthy();
    }
    // Control: exactly at the bounds, with the manifest's targets, the request reaches the screen (then is declined).
    const ok = ask(signBytes({ blocks: 17_280, maxTxs: 200, maxValue: 20_000_000n }));
    await vi.waitFor(() => expect(c.pending).not.toBeNull());
    expect(c.pending!.screen.items[0].text).toContain("Log in from this browser for about 7 hours; this browser may then spend up to 20 QOR on fees and send up to 200 transactions, only to Keel.");
    expect(c.pending!.screen.items[0].text).not.toMatch(/EVM window|uqor/);
    c.decline();
    expect((await ok).error.code).toBe("Declined");
  });
});
