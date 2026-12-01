// @vitest-environment jsdom
// The Borrowing screen against the real contracts: the limit starts at 0 (off), a raise is Approver-signed and waits
// 48 hours with a countdown and a cancel button, lowering is instant with the wallet key.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { approveNext, contracts, fireEvent, getTestFusd, makePair, onboard, renderPair, skipTime, waitFor } from "./helpers";

const T = { timeout: 30_000 };
const U = 10n ** 6n;
afterEach(() => { cleanup(); window.location.hash = "#/"; });

describe("borrowing screen (real contracts)", () => {
  it("e2e.borrow_limit_off_raise_waits_cancel_and_lower", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    const pass = await onboard(p, ui);
    const c = contracts(p);
    window.location.hash = "#/borrow";
    await ui.appEl.findByRole("heading", { name: "Borrowing" }, T);
    await waitFor(() => expect(ui.appEl.getByTestId("borrow-limit").textContent).toBe("0.00 fUSD"), T);
    expect(ui.appEl.getByTestId("borrow-room").textContent).toBe("0.00 fUSD");
    expect(document.body.textContent).toContain("Borrowing is off for your account");
    expect(ui.appEl.getByTestId("borrow-no-pending")).toBeTruthy();

    // request a raise to 200: Approver-signed text, then it waits 48 hours with a countdown; the limit is unchanged
    fireEvent.change(ui.appEl.getByLabelText("New limit (fUSD)"), { target: { value: "200" } });
    fireEvent.click(ui.appEl.getByRole("button", { name: "Request the raise with your Approver" }));
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("KEEL v1 SET LIMITS");
    expect(signed.textContent).toContain("Borrowing limit (all debt) 200.00 fUSD");
    expect(signed.textContent).toContain("Any raise takes effect only after 48 hours, cancellable");
    await approveNext(ui.apEl, pass);
    const countdown = await ui.appEl.findByTestId("borrow-countdown", {}, T);
    expect(countdown.textContent).toMatch(/Takes effect in 47 hours|Takes effect in 48 hours/);
    expect(ui.appEl.getByTestId("borrow-limit").textContent).toBe("0.00 fUSD");
    expect((await c.policy.limitsOf(p.app.address)).eBorrowMaxUsd).toBe(0n);

    // cancel it (wallet key): nothing changes, and the waiting item is gone
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Cancel the raise" }, T));
    await ui.appEl.findByTestId("borrow-no-pending", {}, T);
    expect((await c.policy.limitsOf(p.app.address)).eBorrowMaxUsd).toBe(0n);

    // request again, wait the 48 hours, run it: the limit is 200 and so is the room left
    fireEvent.change(ui.appEl.getByLabelText("New limit (fUSD)"), { target: { value: "200" } });
    fireEvent.click(ui.appEl.getByRole("button", { name: "Request the raise with your Approver" }));
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByTestId("borrow-countdown", {}, T);
    await skipTime(48 * 3600 + 120);
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Run it now" }, T));
    await waitFor(() => expect(ui.appEl.getByTestId("borrow-limit").textContent).toBe("200.00 fUSD"), T);
    expect(ui.appEl.getByTestId("borrow-room").textContent).toBe("200.00 fUSD");
    expect((await c.policy.limitsOf(p.app.address)).eBorrowMaxUsd).toBe(200n * U);

    // lowering is instant and needs no Approver
    const before = p.requests.length;
    fireEvent.change(ui.appEl.getByLabelText("New limit (fUSD)"), { target: { value: "50" } });
    fireEvent.click(ui.appEl.getByRole("button", { name: "Lower now" }));
    await waitFor(() => expect(ui.appEl.getByTestId("borrow-limit").textContent).toBe("50.00 fUSD"), T);
    expect(p.requests.length).toBe(before);
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Switch borrowing off" }, T));
    await waitFor(() => expect(ui.appEl.getByTestId("borrow-limit").textContent).toBe("0.00 fUSD"), T);
    expect(document.body.textContent).toContain("Borrowing is off for your account");
  });
});
