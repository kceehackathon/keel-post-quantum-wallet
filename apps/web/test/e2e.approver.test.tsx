// @vitest-environment jsdom
// Adversarial tests of the Approver document: a lying page and a lying RPC endpoint really attempt the deception.
import { afterEach, describe, expect, it } from "vitest";
import React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { Contract, Interface, JsonRpcProvider, Wallet, getAddress, getBytes } from "ethers";
import sdkApp from "keel-sdk/app";
import sdkAp from "keel-sdk/approver";
import { ApproverController } from "../src/approver/controller";
import { ApproverApp } from "../src/approver/ApproverApp";
import { fireEvent, manifest, rpcProxy, rpcUrl } from "./helpers";

const T = { timeout: 30_000 };
const iface = new Interface(sdkApp.abi.ABI.IKeelAccounts);
const PASS = "harbour lantern copper meadow violet anchor";

afterEach(() => { cleanup(); window.location.hash = "#/"; });

async function approverFor(rpcUrls: string[]) {
  const parsed = sdkAp.deployments.parseManifest(manifest(), { requiredContracts: ["KeelAccounts", "KeelRender"] });
  const c = new ApproverController({ manifest: parsed, store: sdkAp.walletkey.memoryStore(), rpcUrls });
  await c.load();
  const account = Wallet.createRandom().address;
  await c.create(account, PASS);
  render(<div data-testid="approver"><ApproverApp c={c} postSetup={() => {}} /></div>);
  // The "page": anything that can post protocol messages to the Approver (here through the SDK's DirectTransport).
  const page = new sdkApp.protocol.DirectTransport({ handle: (m: any) => c.handle(m, { origin: "http://evil.example" }) });
  return { c, account, page, ap: within(screen.getByTestId("approver")) };
}

async function withdrawCalldata(to: string, amount: bigint, nonce = 0n) {
  const head = await new JsonRpcProvider(rpcUrl()).getBlockNumber();
  return iface.encodeFunctionData("withdraw", [to, 0, amount, 1, { nonce, deadlineBlock: BigInt(head + 200), sig: "0x" }]);
}

describe("P16 W1 Approver (ADV)", () => {
  it("e2e.approver_shows_contract_text_not_app_text", async () => {
    const { c, account, page, ap } = await approverFor([rpcUrl()]);
    const attacker = Wallet.createRandom().address;
    const LIE = "Send 10.00 fUSD to Mum (saved payee)";
    // 1. A page may not smuggle a text to display: unknown fields are refused before anything is shown.
    const smuggle = await c.handle({ ...sdkApp.protocol.makeRequest({ kind: "evm-call", chainId: 31337, account, app: manifest().contracts.KeelAccounts, calldata: await withdrawCalldata(attacker, 1_000_000_000n) }), text: LIE }, { origin: "http://evil.example" });
    expect(smuggle.ok).toBe(false);
    expect(smuggle.error.code).toBe("BadRequest");
    expect(c.pending).toBeNull();
    fireEvent.click(await ap.findByRole("button", { name: "OK" }, T));
    // 2. The real attempt: calldata for WITHDRAW 1,000 fUSD to the attacker, with a reassuring display hint.
    const calldata = await withdrawCalldata(attacker, 1_000_000_000n);
    const answer = page.request({ kind: "evm-call", chainId: 31337, account, app: manifest().contracts.KeelAccounts, calldata, hint: LIE });
    const signed = await ap.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("KEEL v1 WITHDRAW");
    expect(signed.textContent).toContain("Amount 1000.00 fUSD");
    expect(signed.textContent).toContain(`To ${getAddress(attacker)}`);
    expect(signed.textContent).toContain("Leaves Keel to an outside address");
    expect(ap.getByRole("heading", { level: 1 }).textContent).toMatch(/^Withdraw 1000\.00 fUSD out of Keel to /);
    // The hint is nowhere in the Approver: not in the signed text, not in the "not part of what you sign" area.
    expect(document.body.textContent).not.toContain("Mum");
    expect(document.body.textContent).not.toContain("10.00 fUSD to");
    // The shown text is byte-for-byte the contract's render.
    const accounts = new Contract(manifest().contracts.KeelAccounts, ["function render(address,bytes) view returns (bytes)"], new JsonRpcProvider(rpcUrl()));
    const contractText = new TextDecoder().decode(getBytes(await accounts.render(account, calldata)));
    expect(c.pending!.screen.items[0].text).toBe(contractText);
    // The person declines; nothing is signed.
    fireEvent.click(ap.getByRole("button", { name: "Decline" }));
    await expect(answer).rejects.toMatchObject({ code: "Declined" });
  });

  it("e2e.approver_mismatch_blocks_signing", async () => {
    // A lying endpoint: every render() answer has "1000.00" rewritten to "0010.00" (what a compromised RPC or a
    // malicious contract would show to make a big withdrawal look small).
    const renderSel = iface.getFunction("render")!.selector;
    const proxy = await rpcProxy(rpcUrl(), {
      rewrite: (req, result) => (req.method === "eth_call" && String(req.params?.[0]?.data ?? req.params?.[0]?.input ?? "").startsWith(renderSel) && typeof result === "string" ? result.replace("313030302e3030", "303031302e3030") : result),
    });
    try {
      for (const rpcs of [[proxy.url], [rpcUrl(), proxy.url]]) {
        cleanup();
        const { c, account, page, ap } = await approverFor(rpcs);
        const attacker = Wallet.createRandom().address;
        const r = page.request({ kind: "evm-call", chainId: 31337, account, app: manifest().contracts.KeelAccounts, calldata: await withdrawCalldata(attacker, 1_000_000_000n) });
        await expect(r).rejects.toMatchObject({ code: "RenderMismatch" });
        expect(await ap.findByText("Keel and this Approver disagree about what you are signing. Nothing was signed.", {}, T)).toBeTruthy();
        expect(ap.queryByRole("button", { name: "Approve" })).toBeNull();
        expect(ap.queryByTestId("signed-text")).toBeNull();
        expect(c.pending).toBeNull();
      }
    } finally {
      await proxy.close();
    }
  });
});
