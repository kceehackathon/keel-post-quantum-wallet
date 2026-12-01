// @vitest-environment jsdom
// End-to-end flows (jsdom + a real local Hardhat node with the REAL Keel M1 contracts; see README "Tests").
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { Wallet, getAddress } from "ethers";
import { approveNext, balanceOf, contracts, eventsOf, fireEvent, getTestFusd, makePair, onboard, renderPair, waitFor } from "./helpers";
import { explain } from "../src/shared/errors";

const T = { timeout: 30_000 };
const U = 10n ** 6n;
const E = 1n, EQ = 2n; // Authority

afterEach(() => { cleanup(); window.location.hash = "#/"; });

describe("P16 W1 flows (real contracts)", () => {
  it("e2e.onboard_local_end_to_end", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    await onboard(p, ui);
    const addr = p.app.address!;
    const c = contracts(p);
    // The chain reports exactly the Approver's key, the account is open, a session runs, a window is open.
    const ks = await p.app.data.keyStatus(addr);
    expect(ks.publicKey.toLowerCase()).toBe(p.app.approverInfo!.publicKey.toLowerCase());
    expect(ks.possessionProven).toBe(true);
    const st = await p.app.data.accountState(addr);
    expect(st.opened).toBe(true);
    expect(st.sessionUntilBlock).toBeGreaterThan(BigInt(st.head));
    expect(await p.app.windowNow()).not.toBeNull();
    // Requests the Approver saw: register-key, then ONE bundle (window + OPEN ACCOUNT + START SESSION).
    expect(p.requests.map((r) => r.kind)).toEqual(["register-key", "bundle"]);
    expect(p.requests[1].items.map((i: any) => i.kind)).toEqual(["window-open", "evm-call", "evm-call"]);
    // The account was opened with the sheet the Approver made: KeelPolicy holds that tip and safe account.
    const [safe, tip, uses] = await c.policy.sheetOf(addr);
    expect(tip).toBe(p.approver.sheet!.sheetTip);
    expect(safe).toBe(p.approver.sheet!.safeAccount);
    expect(Number(uses)).toBe(8);
    const opened = await eventsOf(c.accounts, "AccountOpened", addr);
    expect(opened).toHaveLength(1);
    expect(opened[0].pkHash).toBe(p.approver.pkHash);
    expect(await eventsOf(c.accounts, "SessionStarted", addr)).toHaveLength(1);
  });

  it("e2e.send_100_with_wallet_key_only", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    await onboard(p, ui);
    await getTestFusd(ui);
    const before = p.requests.length;
    window.location.hash = "#/send?tab=send";
    const to = Wallet.createRandom().address;
    fireEvent.change(await ui.appEl.findByLabelText("To (address)", {}, T), { target: { value: to } });
    fireEvent.change(ui.appEl.getByLabelText("Amount (fUSD)"), { target: { value: "100" } });
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Send 100.00 fUSD" }, T));
    await ui.appEl.findByText(/Sent 100\.00 fUSD to /, {}, T);
    expect(p.requests.length).toBe(before); // the Approver was never asked
    const sent = (await eventsOf(contracts(p).accounts, "Sent", p.app.address)).at(-1)!;
    expect(sent.by).toBe(E); // E: the wallet key alone, inside the session
    expect(getAddress(sent.to)).toBe(getAddress(to));
    expect(sent.amount).toBe(100n * U);
    expect(await balanceOf(p)).toBe(900n * U);
  });

  it("e2e.withdraw_requires_approver", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    const pass = await onboard(p, ui);
    await getTestFusd(ui);
    const to = Wallet.createRandom().address;
    // (1) The wallet key alone is refused by the contract, and the refusal is shown in plain words.
    const err = await p.app.client!.withdraw({ to, amount: 250n * U, dest: 1, strong: false }).catch((e: any) => e);
    expect(explain(err).title).toBe("This needs your Approver");
    expect(explain(err).code).toBe("OutsideNeedsPayee");
    // (2) Through the screen, the app routes it to the Approver, which shows the contract's WITHDRAW text.
    window.location.hash = "#/send?tab=withdraw";
    fireEvent.change(await ui.appEl.findByLabelText("To (address)", {}, T), { target: { value: to } });
    fireEvent.change(ui.appEl.getByLabelText("Amount (fUSD)"), { target: { value: "250" } });
    const before = p.requests.length;
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Approve withdrawing 250.00 fUSD" }, T));
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("KEEL v1 WITHDRAW");
    expect(signed.textContent).toContain("Amount 250.00 fUSD");
    expect(signed.textContent).toContain(`To ${getAddress(to)}`);
    expect(signed.textContent).toContain("Leaves Keel to an outside address");
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/Withdrawal of 250\.00 fUSD/, {}, T);
    expect(p.requests.length).toBe(before + 1);
    expect((await eventsOf(contracts(p).accounts, "Withdrawn", p.app.address)).at(-1)!.by).toBe(EQ);
    expect(BigInt(await contracts(p).fusd.balanceOf(to))).toBe(250n * U); // real tokens left Keel
  });

  it("e2e.freeze_says_when_the_chain_login_stays_open (found live on Diana: a freeze whose close failed said only 'frozen')", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    await onboard(p, ui);
    window.location.hash = "#/safety";
    fireEvent.click(await ui.appEl.findByRole("button", { name: "❄ Freeze now" }, T));
    await ui.apEl.findByTestId("signed-text", {}, T);
    fireEvent.click(ui.apEl.getByRole("button", { name: "Decline" })); // the contract freeze stands; closing the login is declined
    await ui.appEl.findByText(/Your account is frozen\. The chain login is still open \(closing it did not go through/, {}, T);
    expect(BigInt(await contracts(p).accounts.frozenUntil(p.app.address))).toBe(2n ** 64n - 1n);
  });

  it("e2e.freeze_closes_window_and_session", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    const pass = await onboard(p, ui);
    window.location.hash = "#/safety";
    fireEvent.click(await ui.appEl.findByRole("button", { name: "❄ Freeze now" }, T));
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("Log this browser out of QoreChain");
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText("Your account is frozen and this browser's chain login is closed.", {}, T);
    const c = contracts(p);
    expect(BigInt(await c.accounts.frozenUntil(p.app.address))).toBe(2n ** 64n - 1n);
    expect(BigInt(await c.accounts.sessionUntil(p.app.address))).toBe(0n);
    expect(await p.app.windowNow()).toBeNull();
    await waitFor(() => expect(ui.appEl.getAllByText("Frozen").length).toBeGreaterThan(0), T);
    // Two independent locks now: the contract refuses (frozen) ...
    const viaClient = await p.app.client!.send({ to: Wallet.createRandom().address, amount: 1n }).catch((e: any) => e);
    expect(explain(viaClient).title).toBe("Your account is frozen");
    // ... and, with the window closed, a correctly signed wallet-key tx is not even admitted (here: the MODEL's admission).
    const data = p.app.client!.encodeE("send", [Wallet.createRandom().address, 0, 1n, 1, "0x" + "00".repeat(32), null]);
    const raw = await p.app.client!.wallet.sendTransaction({ to: p.app.manifest.contracts.KeelAccounts, data, gasLimit: 200_000n }).catch((e: any) => e);
    expect(explain(raw).title).toBe("You're logged out on the chain");
  });
});
