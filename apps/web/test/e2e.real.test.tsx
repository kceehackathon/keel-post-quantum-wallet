// @vitest-environment jsdom
// The full M1 story in the app, against the REAL Keel M1 contracts on a local Hardhat node (KeelAccounts, KeelPolicy,
// KeelLedger, ClaimDesk, DepositBoxFactory, KeelParams, KeelRender; scripts/local-chain.mjs). The app and the Approver
// are the real ones, joined by the SDK's DirectTransport. Every check below reads the chain itself, not the screen
// alone; the (ADV) tests really attempt the thing that must fail.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { Contract, Wallet, getAddress } from "ethers";
import {
  approveNext, balanceOf, contracts, eventsOf, fireEvent, getTestFusd, makePair, onboard, renderPair, rpcCall, skipTime, waitFor, within,
} from "./helpers";
import { explain } from "../src/shared/errors";
import { parseAmount } from "../src/shared/format";

const T = { timeout: 30_000 };
const U = 10n ** 6n;
const E = 1n, EQ = 2n;
const DAY = 24 * 3600;

afterEach(() => { cleanup(); window.location.hash = "#/"; });

type UI = Awaited<ReturnType<typeof renderPair>>;
type Pair = ReturnType<typeof makePair>;

async function ready(): Promise<{ p: Pair; ui: UI; pass: string }> {
  const p = makePair();
  const ui = await renderPair(p);
  const pass = await onboard(p, ui);
  currentPair = p;
  return { p, ui, pass };
}

/** Fill and submit the Send (or Withdraw) form. */
async function sendForm(ui: UI, { tab = "send", to, amount, walletOnly = false, button }: { tab?: string; to: string; amount: string; walletOnly?: boolean; button: RegExp }) {
  window.location.hash = `#/send?tab=${tab}`;
  fireEvent.change(await ui.appEl.findByLabelText("To (address)", {}, T), { target: { value: to } });
  fireEvent.change(ui.appEl.getByLabelText("Amount (fUSD)"), { target: { value: amount } });
  if (walletOnly) fireEvent.click(ui.appEl.getByLabelText("Use only the wallet key (never ask the Approver)"));
  await waitFor(() => expect(ui.appEl.getByRole("button", { name: button })).toBeTruthy(), T);
  await waitFor(() => expect((ui.appEl.getByRole("button", { name: button }) as HTMLButtonElement).disabled).toBe(false), T);
  fireEvent.click(ui.appEl.getByRole("button", { name: button }));
}

const failureTitle = async (ui: UI) => (await ui.appEl.findByRole("alert", {}, T)).querySelector(".t")!.textContent!.replace(/^✕ /, "");
/** The screen's "send to new people" figure, once the screen has caught up with the chain (it refreshes every 4 s). */
let currentPair: Pair | null = null;
const today = async (ui: UI, id = "today-new") => {
  window.location.hash = "#/";
  let v = 0n;
  await waitFor(async () => {
    const el = ui.appEl.getByTestId(id);
    v = parseAmount(el.textContent!, 6)!;
    const t = await currentPair!.app.data.walletKeyToday(currentPair!.app.address!);
    expect(t.available && v === (id === "today-new" ? t.value.toNewPeople : t.value.toPayees)).toBe(true);
  }, T);
  return v;
};

describe("P16 the M1 story on the real contracts", () => {
  it("e2e.real.onboard_deposit_shows_balance", async () => {
    const { p, ui } = await ready();
    const c = contracts(p);
    window.location.hash = "#/";
    // The deposit address on screen is the account's own deposit box (DepositBoxFactory.boxOf).
    const shown = (await ui.appEl.findByTestId("deposit-address", {}, T)).textContent!;
    const box = await new Contract(p.app.manifest.contracts.DepositBoxFactory, ["function boxOf(address) view returns (address)"], p.app.provider).boxOf(p.app.address);
    expect(getAddress(shown)).toBe(getAddress(box));
    // "Get test fUSD": minted to that box and credited; the balance on screen is KeelLedger's.
    await getTestFusd(ui);
    expect(await balanceOf(p)).toBe(1_000n * U);
    await waitFor(() => expect(ui.appEl.getByTestId("balance").textContent).toBe("1,000.00fUSD"), T);
    // A plain token transfer to the box (what any QoreChain wallet does) waits until it is credited.
    const dep = await rpcCall("eth_accounts");
    const fusd = new Contract(p.app.manifest.tokens.fUSD.address, ["function mint(address,uint256)"], await p.app.provider.getSigner(dep[0]));
    await (await fusd.mint(box, 25n * U)).wait();
    await ui.appEl.findByText("Waiting to be credited", {}, T);
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Credit it now" }, T));
    await waitFor(() => expect(ui.appEl.getByTestId("balance").textContent).toBe("1,025.00fUSD"), T);
    expect(await balanceOf(p)).toBe(1_025n * U);
    const deposits = await eventsOf(c.ledger, "Deposited", p.app.address);
    expect(deposits.map((d: any) => d.amount)).toEqual([1_000n * U, 25n * U]);
    await ui.appEl.findByText("Added 25.00 fUSD (deposit credited)", {}, T);
  });

  it("e2e.real.send_small_wallet_key_only", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    expect(await today(ui)).toBe(100n * U);
    const asked = p.requests.length;
    const to = Wallet.createRandom().address;
    await sendForm(ui, { to, amount: "25", button: /^Send 25\.00 fUSD$/ });
    await ui.appEl.findByText(/Sent 25\.00 fUSD to /, {}, T);
    expect(p.requests.length).toBe(asked); // the Approver was never asked
    const sent = (await eventsOf(contracts(p).accounts, "Sent", p.app.address)).at(-1)!;
    expect([getAddress(sent.to), sent.amount, sent.by]).toEqual([getAddress(to), 25n * U, E]);
    expect(await balanceOf(p)).toBe(975n * U);
    // to an address that is not a Keel account, the money waits as a claim for that address
    const claims = await eventsOf(contracts(p).desk, "ClaimableCreated", null, p.app.address);
    expect(getAddress(claims.at(-1).to)).toBe(getAddress(to));
    await waitFor(async () => expect(await today(ui)).toBe(75n * U), T);
  });

  it("e2e.real.send_over_daily_cap_refused_plain_words (ADV)", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    const asked = p.requests.length;
    await sendForm(ui, { to: Wallet.createRandom().address, amount: "150", walletOnly: true, button: /^Send 150\.00 fUSD$/ });
    expect(await failureTitle(ui)).toBe("Over today's wallet-key limit for new people");
    expect(ui.appEl.getByText(/The wallet key alone may send only a small amount a day/)).toBeTruthy();
    expect(p.requests.length).toBe(asked);
    expect(await balanceOf(p)).toBe(1_000n * U); // nothing moved
    expect(await eventsOf(contracts(p).accounts, "Sent", p.app.address)).toHaveLength(0);
  });

  it("e2e.real.withdraw_wallet_key_to_unsaved_refused (ADV)", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    const to = Wallet.createRandom().address;
    const asked = p.requests.length;
    await sendForm(ui, { tab: "withdraw", to, amount: "50", walletOnly: true, button: /^Withdraw 50\.00 fUSD$/ });
    expect(await failureTitle(ui)).toBe("This needs your Approver");
    expect(ui.appEl.getByText(/money can leave Keel only to a saved payee/)).toBeTruthy();
    expect(p.requests.length).toBe(asked);
    expect(BigInt(await contracts(p).fusd.balanceOf(to))).toBe(0n);
    expect(await balanceOf(p)).toBe(1_000n * U);
    // the same through the SDK, read as a stable code
    const err = await p.app.client!.withdraw({ to, amount: 1n * U, dest: 1, strong: false }).catch((e: any) => e);
    expect(explain(err).code).toBe("OutsideNeedsPayee");
  });

  it("e2e.real.withdraw_with_approver_succeeds", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    const to = Wallet.createRandom().address;
    await sendForm(ui, { tab: "withdraw", to, amount: "300", button: /^Approve withdrawing 300\.00 fUSD$/ });
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("KEEL v1 WITHDRAW");
    expect(signed.textContent).toContain("Amount 300.00 fUSD");
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/Withdrawal of 300\.00 fUSD/, {}, T);
    const w = (await eventsOf(contracts(p).accounts, "Withdrawn", p.app.address)).at(-1)!;
    expect([getAddress(w.to), w.amount, w.by]).toEqual([getAddress(to), 300n * U, EQ]);
    expect(BigInt(await contracts(p).fusd.balanceOf(to))).toBe(300n * U);
    expect(await balanceOf(p)).toBe(700n * U);
    window.location.hash = "#/";
    await waitFor(() => expect(ui.appEl.getByTestId("balance").textContent).toBe("700.00fUSD"), T);
  });

  it("e2e.real.big_send_to_new_person_is_held_24h_then_executes", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFusd(ui);
    const to = Wallet.createRandom().address;
    await sendForm(ui, { to, amount: "1500", button: /^Approve sending 1,500\.00 fUSD$/ });
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/^Waiting 24 hours \(item \d+\)/, {}, T);
    const c = contracts(p);
    const held = (await eventsOf(c.policy, "Held", null, p.app.address)).at(-1)!;
    expect(Number(held.kind)).toBe(1);
    expect(await balanceOf(p)).toBe(500n * U); // escrowed at queue time
    expect(await eventsOf(c.accounts, "Sent", p.app.address)).toHaveLength(0); // not sent yet
    window.location.hash = "#/";
    const list = await ui.appEl.findByTestId("waiting", {}, T);
    expect(list.textContent).toMatch(/Send 1,500\.00 fUSD to 0x/);
    expect(list.textContent).toMatch(/Waiting · ready (today|tomorrow) at \d\d:\d\d/);
    expect(within(list).queryByRole("button", { name: "Run it now" })).toBeNull(); // not before its time
    const early = await p.app.client!.execute(held.heldId, held.content).catch((e: any) => e);
    expect(explain(early).code).toBe("HeldNotExecutable");
    await skipTime(DAY + 60);
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Run it now" }, { timeout: 30_000 }));
    await ui.appEl.findByText(`Item ${held.heldId} done.`, {}, T);
    const sent = (await eventsOf(c.accounts, "Sent", p.app.address)).at(-1)!;
    expect([getAddress(sent.to), sent.amount, sent.by]).toEqual([getAddress(to), 1_500n * U, EQ]);
    expect(Number((await c.policy.heldItem(held.heldId)).state)).toBe(2);
    await ui.appEl.findByText("Nothing is waiting.", {}, T);
  });

  it("e2e.real.held_item_cancel", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFusd(ui);
    await sendForm(ui, { to: Wallet.createRandom().address, amount: "1200", button: /^Approve sending 1,200\.00 fUSD$/ });
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/^Waiting 24 hours/, {}, T);
    expect(await balanceOf(p)).toBe(800n * U);
    window.location.hash = "#/";
    const list = await ui.appEl.findByTestId("waiting", {}, T);
    const asked = p.requests.length;
    fireEvent.click(within(list).getByRole("button", { name: "Cancel" })); // the wallet key may cancel (3 per 30 days)
    await ui.appEl.findByText(/cancelled\. \(The wallet key may cancel 3 times in 30 days\.\)/, {}, T);
    expect(p.requests.length).toBe(asked);
    const c = contracts(p);
    const cancelled = await eventsOf(c.policy, "HeldCancelled", null, p.app.address);
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].by).toBe(E);
    expect(await balanceOf(p)).toBe(2_000n * U); // the escrow came back
    await skipTime(DAY + 60); // and it can never run
    const h = (await eventsOf(c.policy, "Held", null, p.app.address)).at(-1)!;
    expect(explain(await p.app.client!.execute(h.heldId, h.content).catch((e: any) => e)).code).toBe("HeldNotExecutable");
  });

  it("e2e.real.save_payee_usable_after_24h", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    const payee = Wallet.createRandom().address;
    window.location.hash = "#/safety";
    fireEvent.change(await ui.appEl.findByLabelText("Save a new payee", {}, T), { target: { value: payee } });
    fireEvent.click(ui.appEl.getByRole("button", { name: "Save payee with your Approver" }));
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("KEEL v1 SAVE PAYEE");
    expect(signed.textContent).toContain(`Payee ${getAddress(payee)}`);
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/It becomes usable (today|tomorrow) at \d\d:\d\d/, {}, T);
    const row = await ui.appEl.findByTestId("payees", {}, T);
    expect(row.textContent).toMatch(/Saved payee: usable tomorrow at \d\d:\d\d|Saved payee: usable today at \d\d:\d\d/);
    // not usable yet: the wallet key cannot withdraw to it
    const now = await p.app.client!.withdraw({ to: payee, amount: 10n * U, dest: 0, strong: false }).catch((e: any) => e);
    expect(explain(now).code).toBe("NotSavedPayee");
    await skipTime(DAY + 60);
    window.location.hash = "#/safety";
    await waitFor(() => expect(ui.appEl.getByTestId("payees").textContent).toContain("Usable now"), T);
    const asked = p.requests.length;
    await sendForm(ui, { tab: "withdraw", to: payee, amount: "40", walletOnly: true, button: /^Withdraw 40\.00 fUSD$/ });
    await ui.appEl.findByText(/Withdrawal of 40\.00 fUSD/, {}, T);
    expect(p.requests.length).toBe(asked); // the wallet key alone, to a saved payee
    const w = (await eventsOf(contracts(p).accounts, "Withdrawn", p.app.address)).at(-1)!;
    expect([getAddress(w.to), w.amount, w.by, Number(w.dest)]).toEqual([getAddress(payee), 40n * U, E, 0]);
    expect(BigInt(await contracts(p).fusd.balanceOf(payee))).toBe(40n * U);
  });

  it("e2e.real.logged_out_wallet_key_refused (ADV)", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    window.location.hash = "#/safety";
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Log out" }, T));
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText("Logged out. The wallet key can't move anything now.", {}, T);
    window.location.hash = "#/";
    await waitFor(() => expect(ui.appEl.getByTestId("wallet-key-box").textContent).toMatch(/Nothing\. You're logged out/), T);
    const to = Wallet.createRandom().address;
    // 1. two locks, each tried on its own: the contract refuses the wallet key outside a session (seen already at the
    //    gas estimate) ...
    const a = await p.app.client!.send({ to, amount: 1n * U }).catch((e: any) => e);
    expect(explain(a).code).toBe("NoSession");
    // ... and a correctly signed transaction sent anyway (fixed gas, no estimate) is not even admitted by the chain
    //    (the MODEL of QoreChain's window here)
    const data = p.app.client!.encodeE("send", [to, 0, 1n * U, 1, "0x" + "00".repeat(32), null]);
    const raw = await p.app.client!.wallet.sendTransaction({ to: p.app.manifest.contracts.KeelAccounts, data, gasLimit: 400_000n }).catch((e: any) => e);
    expect(explain(raw).code).toBe("Chain.LoggedOut");
    // 2. even with a chain login open again (Approver-approved window only, no START SESSION), the CONTRACT refuses
    const win = p.app.client!.ensureWindow();
    await approveNext(ui.apEl, pass);
    await win;
    const b = await p.app.client!.send({ to, amount: 1n * U }).catch((e: any) => e);
    expect(explain(b).code).toBe("NoSession");
    expect(explain(b).title).toBe("You're logged out");
    // 3. and the wallet key cannot start a session by itself
    const head = await p.app.provider.getBlockNumber();
    const s = await p.app.client!.sendTx(p.app.client!.encodeE("startSession", [BigInt(head + 500), null])).catch((e: any) => e);
    expect(explain(s).code).toBe("PhoneKeyRequired");
    expect(await balanceOf(p)).toBe(1_000n * U);
    expect(await eventsOf(contracts(p).accounts, "Sent", p.app.address)).toHaveLength(0);
  });

  it("e2e.real.freeze_blocks_everything_but_cancel", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFusd(ui);
    await sendForm(ui, { to: Wallet.createRandom().address, amount: "1100", button: /^Approve sending 1,100\.00 fUSD$/ });
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/^Waiting 24 hours/, {}, T);
    window.location.hash = "#/safety";
    fireEvent.click(await ui.appEl.findByRole("button", { name: "❄ Freeze now" }, T));
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText("Your account is frozen and this browser's chain login is closed.", {}, T);
    const c = contracts(p);
    const h = (await eventsOf(c.policy, "Held", null, p.app.address)).at(-1)!;
    const to = Wallet.createRandom().address;
    const cl = p.app.client!;
    // the contract refuses every way out while frozen (each read from its revert)
    expect(explain(await cl.send({ to, amount: 1n * U }).catch((e: any) => e)).code).toBe("AccountFrozen");
    expect(explain(await cl.withdraw({ to, amount: 1n * U, dest: 1, strong: false }).catch((e: any) => e)).code).toBe("AccountFrozen");
    expect(explain(await cl.sendTx(cl.encodeE("startSession", [BigInt((await p.app.provider.getBlockNumber()) + 500), null])).catch((e: any) => e)).code).toBe("AccountFrozen");
    await skipTime(DAY + 60);
    expect(explain(await cl.execute(h.heldId, h.content).catch((e: any) => e)).code).toBe("AccountFrozen"); // a ready held send can't run
    window.location.hash = "#/";
    expect((await ui.appEl.findByTestId("wallet-key-box", {}, T)).textContent).toMatch(/Nothing\. Your account is frozen/);
    // ... but cancelling still works (with the Approver: one approval for a chain login, one for CANCEL)
    const list = await ui.appEl.findByTestId("waiting", {}, T);
    fireEvent.click(within(list).getByRole("button", { name: "Cancel with Approver" }));
    await approveNext(ui.apEl, pass); // the chain login
    await approveNext(ui.apEl, pass); // CANCEL
    await ui.appEl.findByText(`Item ${h.heldId} cancelled with your Approver.`, {}, T);
    const cancelled = await eventsOf(c.policy, "HeldCancelled", null, p.app.address);
    expect(cancelled.at(-1).by).toBe(EQ);
    expect(await balanceOf(p)).toBe(2_000n * U);
    expect(BigInt(await c.accounts.frozenUntil(p.app.address))).toBe(2n ** 64n - 1n); // still frozen
  });

  it("e2e.real.pay_link_create_and_claim", async () => {
    // Alice makes a pay link with the wallet key
    const alice = await ready();
    await getTestFusd(alice.ui);
    window.location.hash = "#/send?tab=link";
    fireEvent.change(await alice.ui.appEl.findByLabelText("Amount (fUSD)", {}, T), { target: { value: "20" } });
    fireEvent.click(await alice.ui.appEl.findByRole("button", { name: "Create pay link" }, T));
    const link = (await alice.ui.appEl.findByTestId("pay-link", {}, T)).textContent!;
    const m = /#\/link\/(\d+)\?s=(0x[0-9a-f]{64})$/.exec(link)!;
    expect(m).toBeTruthy();
    const linkId = BigInt(m[1]);
    const c = contracts(alice.p);
    expect(await balanceOf(alice.p)).toBe(980n * U);
    expect(Number((await c.desk.claimOf(linkId)).state)).toBe(1);
    await waitFor(() => expect(alice.ui.appEl.getByTestId("my-claims").textContent).toMatch(/Pay link #\d+ · 20\.00 fUSD · ⏳?open/), T);
    // a second link, cancelled by Alice: the money comes back
    fireEvent.change(alice.ui.appEl.getByLabelText("Amount (fUSD)"), { target: { value: "5" } });
    fireEvent.click(await alice.ui.appEl.findByRole("button", { name: "Create pay link" }, T));
    await waitFor(() => expect(alice.ui.appEl.getByTestId("my-claims").textContent).toMatch(/5\.00 fUSD · ⏳?open/), T);
    expect(await balanceOf(alice.p)).toBe(975n * U);
    const second = within(alice.ui.appEl.getByTestId("my-claims")).getAllByRole("button", { name: "Cancel" })[0];
    fireEvent.click(second);
    await alice.ui.appEl.findByText(/cancelled: the money is back in your balance/, {}, T);
    expect(await balanceOf(alice.p)).toBe(980n * U);
    cleanup();
    // Bob, a separate browser with his own keys, opens the link and claims it (commit, next block, reveal)
    window.location.hash = "#/";
    const bob = await ready();
    expect(await balanceOf(bob.p)).toBe(0n);
    window.location.hash = `#/link/${m[1]}?s=${m[2]}`;
    await bob.ui.appEl.findByText("Someone sent you a pay link", {}, T);
    fireEvent.click(await bob.ui.appEl.findByRole("button", { name: "Claim" }, T));
    await bob.ui.appEl.findByText("The money is in your account.", {}, { timeout: 60_000 });
    expect(await balanceOf(bob.p)).toBe(20n * U); // delivered as Keel savings (Bob's account is open)
    const claimed = await eventsOf(c.desk, "Claimed", linkId);
    expect(getAddress(claimed[0].to)).toBe(getAddress(bob.p.app.address!));
    expect(claimed[0].asShares).toBe(true);
    expect(Number((await c.desk.claimOf(linkId)).state)).toBe(2);
    // a second claim of the same link is refused by ClaimDesk
    const again = await bob.p.app.client!.claimLink({ linkId, secret: m[2], nudge: () => bob.p.app.bridge!.mine() }).catch((e: any) => e);
    expect(explain(again).code).toBe("BadClaim");
  });

  it("e2e.real.remaining_today_matches_what_actually_succeeds (ADV)", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    const to = () => Wallet.createRandom().address;
    let left = await today(ui);
    expect(left).toBe(100n * U);
    // spend part of it; the screen's figure is then exactly what the contract still accepts
    await sendForm(ui, { to: to(), amount: "37.5", walletOnly: true, button: /^Send 37\.50 fUSD$/ });
    await ui.appEl.findByText(/Sent 37\.50 fUSD/, {}, T);
    await waitFor(async () => expect(await today(ui)).toBe(62_500_000n), T);
    left = await today(ui);
    // one base unit more than the screen says: refused by the contract
    const over = await p.app.client!.send({ to: to(), amount: left + 1n }).catch((e: any) => e);
    expect(explain(over).code).toBe("LimitExceeded.eNew");
    // exactly the screen's figure: accepted
    const exact = await p.app.client!.send({ to: to(), amount: left });
    expect(exact.receipt.status).toBe(1);
    await waitFor(async () => expect(await today(ui)).toBe(0n), T);
    // and now nothing more
    const one = await p.app.client!.send({ to: to(), amount: 1n * U }).catch((e: any) => e);
    expect(explain(one).code).toBe("LimitExceeded.eNew");
    expect(await balanceOf(p)).toBe(900n * U);
    // the 30-day figure moved by the same 100
    expect(ui.appEl.getByTestId("wallet-key-box").textContent).toContain("Over 30 days: 400.00 more to new people");
  });

  it("e2e.real.thief_view_total_never_exceeds_daily_allowance (ADV)", async () => {  // runs eleven real attempts
    const { p, ui } = await ready();
    await getTestFusd(ui);
    const start = await balanceOf(p);
    const allowance = await today(ui);
    const asked = p.requests.length;
    window.location.hash = "#/thief";
    fireEvent.click(await ui.appEl.findByRole("button", { name: "The wallet key has leaked" }, T));
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Try everything a thief would" }, T));
    const total = await ui.appEl.findByText(/Total taken: /, {}, { timeout: 120_000 });
    const taken = parseAmount(ui.appEl.getByTestId("thief-taken").textContent!.split("of")[0], 6)!;
    const end = await balanceOf(p);
    // the page's total is the chain's: start - end, and it never exceeds the wallet key's daily allowance
    expect(taken).toBe(start - end);
    expect(taken <= allowance).toBe(true);
    expect(taken).toBe(100n * U);
    expect(total.textContent).toContain("100.00 fUSD of 1,000.00");
    expect(p.requests.length).toBe(asked); // the thief has no Approver: nothing was ever asked of it
    // every attempt ended with the contract's own answer
    const rows = [...ui.appEl.getByTestId("thief-attempts").querySelectorAll("li")];
    const codes = rows.map((r) => /\(([A-Za-z.]+)\)$/.exec(r.textContent!.trim())?.[1] ?? r.getAttribute("data-status"));
    expect(codes).toEqual(["LimitExceeded.eNew", "OutsideNeedsPayee", "PhoneKeyRequired", "NotSavedPayee", "BadLimits", "done", "LimitExceeded.eNew", "LimitExceeded.eNew", "done", "PhoneKeyRequired", "NoSession"]);
    expect(rows.every((r) => r.getAttribute("data-status") !== "running")).toBe(true);
    // after the thief logged the owner out, the wallet key can do nothing more
    expect(BigInt(await contracts(p).accounts.sessionUntil(p.app.address))).toBe(0n);
  }, 300_000);
});
