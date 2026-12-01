// @vitest-environment jsdom
// Safe-account acceptance in the app (FORMAL_SAFETY C1): the accept page that the controller of a safe address opens,
// and the onboarding panel that shows whether the safe address has accepted. Real contracts on the local node; the
// "wallet" here is the local test chain's shortcut (the node lets the page act as the safe address).
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { Wallet, getAddress } from "ethers";
import { approveNext, contracts, fireEvent, makePair, onboard, renderPair, waitFor } from "./helpers";

const T = { timeout: 30_000 };

afterEach(() => { cleanup(); window.location.hash = "#/"; });

describe("safe-account acceptance (real contracts)", () => {
  it("e2e.accept_safe_page_accepts_and_withdraws", async () => {
    const account = Wallet.createRandom().address, safe = Wallet.createRandom().address;
    window.location.hash = `#/accept-safe?account=${account}&safe=${safe}`; // a deep link, as when the link is opened
    const p = makePair();
    const ui = await renderPair(p);
    const c = contracts(p);
    expect(await c.accounts.acceptsAsSafe(safe, account)).toBe(false);
    // the page says what accepting means, in plain words, and names both addresses
    await ui.appEl.findByRole("heading", { name: "Accept an account's rescue funds" }, T);
    expect(ui.appEl.getByTestId("as-account").textContent).toBe(account);
    expect(ui.appEl.getByTestId("as-safe").textContent).toBe(safe);
    expect(document.body.textContent).toContain("Accepting can only add funds to this address");
    expect(document.body.textContent).toContain("never gives this address any debt");
    expect(document.body.textContent).toContain("withdraw your acceptance");
    await ui.appEl.findByText("Not accepted yet", {}, T);
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Accept (local test chain)" }, T));
    await ui.appEl.findByText("Accepted", {}, T);
    expect(await c.accounts.acceptsAsSafe(safe, account)).toBe(true);
    // the other direction and other accounts are untouched
    expect(await c.accounts.acceptsAsSafe(account, safe)).toBe(false);
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Withdraw my acceptance" }, T));
    await ui.appEl.findByText("Not accepted yet", {}, T);
    expect(await c.accounts.acceptsAsSafe(safe, account)).toBe(false);
  });

  it("e2e.accept_safe_page_needs_a_complete_link", async () => {
    window.location.hash = "#/accept-safe?account=0x12";
    const p = makePair();
    const ui = await renderPair(p);
    await ui.appEl.findByText(/This link is not complete/, {}, T);
  });

  it("e2e.onboarding_shows_acceptance_and_a_link_that_works", async () => {
    const p = makePair();
    const ui = await renderPair(p);
    const pass = await onboard(p, ui, { stopBeforeOpen: true });
    const safe = p.app.approverInfo!.safeAccount!;
    const account = p.app.address!;
    const c = contracts(p);
    // the panel names the safe address, says it has not accepted, and gives a link to its accept page
    const panel = await ui.appEl.findByTestId("safe-acceptance", {}, T);
    expect(panel.textContent).toContain(safe);
    await waitFor(() => expect(panel.textContent).toContain("Not accepted yet"), T);
    const link = ui.appEl.getByTestId("accept-link").textContent!;
    expect(link).toContain("#/accept-safe?");
    expect(link).toContain(`account=${account}`);
    expect(link).toContain(`safe=${safe}`);
    expect(await c.accounts.acceptsAsSafe(safe, account)).toBe(false);
    // whoever controls the safe address opens the link and accepts (here: the local shortcut)
    const query = Object.fromEntries(new URLSearchParams(link.split("?")[1]));
    expect(getAddress(query.safe)).toBe(safe);
    await p.app.acceptLocally(safe, account);
    expect(await c.accounts.acceptsAsSafe(safe, account)).toBe(true);
    // onboarding re-checks by itself and then opens the account with the sheet
    await waitFor(() => expect(ui.appEl.getByTestId("safe-acceptance").textContent).toContain("It has accepted"), T);
    fireEvent.click(ui.appEl.getByRole("button", { name: "Open and log in" }));
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/^Logged in · /, {}, { timeout: 60_000 });
    expect((await c.policy.sheetOf(account))[0]).toBe(safe);
  });
});
