// @vitest-environment jsdom
// e2e.main_screen_numbers_equal_lens: every number on the main screen is KeelLens's number. KeelLens (P45) is not
// built yet, so a JSON-RPC stand-in answers its three views with the design's example state (A2.4 / P45
// lens.main_screen_example_11600), ABI-encoded with the frozen IKeelLens ABI; everything else is the real local chain.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { Interface, ZeroAddress, ZeroHash } from "ethers";
import sdk from "keel-sdk/app";
import { makePair, manifest, onboard, renderPair, rpcCall, rpcProxy, rpcUrl, waitFor } from "./helpers";

const LENS = "0x000000000000000000000000000000000000Le45".replace("Le45", "1e45");
const lensIface = new Interface(sdk.abi.ABI.IKeelLens);
const U = (x: number) => BigInt(Math.round(x * 1e6));

afterEach(() => { cleanup(); window.location.hash = "#/"; });

describe("main screen", () => {
  it("e2e.main_screen_numbers_equal_lens", async () => {
    // the chain's clock (earlier tests move the local chain forward in time; the app compares with the chain, not the computer)
    const now = Number(BigInt((await rpcCall("eth_getBlockByNumber", ["latest", false])).timestamp));
    const view = {
      opened: true, closed: false, sessionUntilBlock: 0n, frozenUntil: 0n, pinnedKeyHash: ZeroHash, chainKeyMatches: true,
      supply: [U(4285.71), 0n, 0n, 0n, 0n, 0n, 0n, 0n], debt: Array(8).fill(0n), lpUnits: Array(7).fill(0n), collateralMask: 0,
      balanceUsdMid: U(11600), health: { hCfBps: 28_500n, hLtBps: 30_000n }, canBorrowUsd: U(1242.85),
      allowances: { eNewDay: U(62), eNewMonth: U(462), ePayeeDay: U(500), ePayeeMonth: U(2500), eSwapDay: U(500), eSwapMonth: U(2500), eLossDay: U(10), eLossMonth: U(50), eBorrowLeft: U(250), qStrangerDay: U(1000), totalDay: U(25000) },
      limits: { eNewPerDayUsd: U(100), ePayeePerDayUsd: U(500), eSwapPerDayUsd: U(500), eBorrowMaxUsd: U(250), dailyTotalUsd: U(25000) },
      safeAccount: ZeroAddress, sheetUsesLeft: 8, guardianK: 0, guardianN: 0,
    };
    const today = [U(62), U(500), U(500), U(250)];
    const held = [[7n], [{ account: ZeroAddress, kind: 1, state: 1, queuedAt: BigInt(now), readyAt: BigInt(now + 3600), expiresAt: BigInt(now + 3600 + 7 * 86400), contentHash: ZeroHash }]];
    const answers: Record<string, string> = {
      [lensIface.getFunction("accountView")!.selector]: lensIface.encodeFunctionResult("accountView", [view]),
      [lensIface.getFunction("walletKeyToday")!.selector]: lensIface.encodeFunctionResult("walletKeyToday", today),
      [lensIface.getFunction("heldOf")!.selector]: lensIface.encodeFunctionResult("heldOf", held),
    };
    const proxy = await rpcProxy(rpcUrl(), {
      answer: (req) => {
        const p = req.params?.[0];
        if (req.method === "eth_getCode" && String(p).toLowerCase() === LENS.toLowerCase()) return "0x6001";
        if (req.method === "eth_call" && String(p?.to).toLowerCase() === LENS.toLowerCase()) return answers[String(p.data ?? p.input).slice(0, 10)];
        return undefined;
      },
    });
    try {
      const m = { ...manifest(), contracts: { ...manifest().contracts, KeelLens: LENS } };
      const p = makePair({ manifestJson: m, appRpc: proxy.url });
      const ui = await renderPair(p);
      await onboard(p, ui);
      await waitFor(() => expect(ui.appEl.getByText("read from KeelLens")).toBeTruthy(), { timeout: 30_000 });
      const balance = ui.container.querySelector(".balance")!.textContent;
      expect(balance).toBe("11,600.00fUSD");
      expect(ui.appEl.getByText("4,285.71 fUSD")).toBeTruthy();
      const box = ui.container.querySelector(".allowance")!;
      const rows = [...box.querySelectorAll("li")].map((li) => li.textContent);
      expect(rows).toEqual(["send to new people62.00", "send to saved payees500.00", "swap500.00", "borrow250.00"]);
      expect(ui.appEl.getByText("Send to someone new")).toBeTruthy();
      expect(ui.appEl.getByText(/Waiting · ready today at|Waiting · ready tomorrow at/)).toBeTruthy();
      // And no number that the lens did not give appears in the allowance box.
      expect(box.textContent).not.toMatch(/100\.00/);
    } finally {
      await proxy.close();
    }
  });
});
