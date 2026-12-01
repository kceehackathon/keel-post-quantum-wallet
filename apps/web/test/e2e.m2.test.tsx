// @vitest-environment jsdom
// W2: swap and earn in the app, against the REAL Keel M2 contracts on the local Hardhat node (KeelPools, KeelAccounts +
// KeelAccountsExt, KeelPolicy, KeelLedger, KeelRender R2, ...; scripts/local-chain.mjs M2 mode, pools seeded by the
// local market maker's strong-key adds and warm). The app and the Approver are the real ones (DirectTransport). Every
// check reads the chain itself; the (ADV) tests really attempt what must fail. Each test runs on a snapshot of the
// chain that is reverted afterwards, so one test's price moves never leak into the next.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { Contract, getAddress, toUtf8String } from "ethers";
import sdkApp from "keel-sdk/app";
import { approveNext, fireEvent, getTestFusd, makePair, manifestM2, onboard, renderPair, rpcCall, rpcUrl, waitFor, within } from "./helpers";
import { explain } from "../src/shared/errors";
import { parseAmount, usd } from "../src/shared/format";
import { createMaker } from "../scripts/market-maker.mjs";

const T = { timeout: 30_000 };
const U = 10n ** 6n;
const ETH = 10n ** 18n;
const DAY = 24 * 3600;
const P = sdkApp.pools;

type UI = Awaited<ReturnType<typeof renderPair>>;
type Pair = ReturnType<typeof makePair>;

let snapId: string | null = null;
beforeEach(async () => { snapId = await rpcCall("evm_snapshot"); });
afterEach(async () => { cleanup(); window.location.hash = "#/"; if (snapId) await rpcCall("evm_revert", [snapId]); snapId = null; });

async function ready(): Promise<{ p: Pair; ui: UI; pass: string }> {
  const p = makePair({ manifestJson: manifestM2() });
  const ui = await renderPair(p);
  const pass = await onboard(p, ui);
  return { p, ui, pass };
}
const maker = () => createMaker({ rpc: rpcUrl(), manifest: manifestM2() }).setup();
const poolsC = (p: Pair) => new Contract(p.app.manifest.contracts.KeelPools, P.POOLS_ABI, p.app.provider);
const swappedOf = async (p: Pair, who: string) => (await poolsC(p).queryFilter(poolsC(p).filters.Swapped(who))).map((e: any) => e.args);
const holding = async (p: Pair, asset: number) => BigInt((await new Contract(p.app.manifest.contracts.KeelLedger, sdkApp.abi.ABI.IKeelLedger, p.app.provider).supplyOf(asset, p.app.address)).amount);
async function getTestFeth(ui: UI) {
  window.location.hash = "#/";
  fireEvent.click(await ui.appEl.findByRole("button", { name: "Get test fETH" }, T));
  await ui.appEl.findByText(/1 test fETH sent to your deposit address and credited/, {}, T);
}

/** Fill the Swap form and press `button` once it is enabled. */
async function swapForm(ui: UI, { from, to, amount, walletOnly = false, button }: { from: string; to: string; amount: string; walletOnly?: boolean; button: RegExp }) {
  window.location.hash = "#/swap";
  fireEvent.change(await ui.appEl.findByLabelText("From", {}, T), { target: { value: from } });
  fireEvent.change(ui.appEl.getByLabelText("To"), { target: { value: to } });
  fireEvent.change(ui.appEl.getByLabelText(`Amount (${from})`), { target: { value: amount } });
  if (walletOnly) fireEvent.click(ui.appEl.getByLabelText("Use only the wallet key (never ask the Approver)"));
  await ui.appEl.findByTestId("swap-quote", {}, T);
  await waitFor(() => expect((ui.appEl.getByRole("button", { name: button }) as HTMLButtonElement).disabled).toBe(false), T);
  fireEvent.click(ui.appEl.getByRole("button", { name: button }));
}
const failure = async (ui: UI) => { const a = await ui.appEl.findByRole("alert", {}, T); return { title: a.querySelector(".t")!.textContent!.replace(/^✕ /, ""), text: a.textContent! }; };

/** Add `fusd` fUSD (and fETH at the pool's ratio) through the Earn screen, approved in the Approver. */
async function addViaEarn(ui: UI, pass: string, fusd: string) {
  window.location.hash = "#/earn";
  const card = within(await ui.appEl.findByTestId("pool-fETH", {}, T));
  fireEvent.change(card.getByLabelText("fUSD to add"), { target: { value: fusd } });
  await waitFor(() => expect((card.getByRole("button", { name: "Add with your Approver" }) as HTMLButtonElement).disabled).toBe(false), T);
  fireEvent.click(card.getByRole("button", { name: "Add with your Approver" }));
  const signed = await ui.apEl.findByTestId("signed-text", {}, T);
  expect(signed.textContent).toContain("KEEL v1 ADD LIQUIDITY");
  expect(signed.textContent).toContain("Pool fETH/fUSD");
  await approveNext(ui.apEl, pass);
  await card.findByText(/^Added about /, {}, T);
  return card;
}

describe("W2 swap and earn on the real M2 contracts", () => {
  it("e2e.real.swap_small_wallet_key_only", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    const asked = p.requests.length;
    await swapForm(ui, { from: "fUSD", to: "fETH", amount: "50", button: /^Swap with the wallet key$/ });
    expect(ui.appEl.getByTestId("swap-quote").textContent).toContain("Your wallet key can do this now");
    await ui.appEl.findByText(/^Swapped 50\.00 fUSD for 0\.0\d{3} fETH with your wallet key\.$/, {}, T);
    expect(p.requests.length).toBe(asked); // the Approver was never asked
    const s = (await swappedOf(p, p.app.address!)).at(-1)!;
    expect([s.buyX, s.amountIn, Number(s.mode)]).toEqual([true, 50n * U, 0]);
    expect(await holding(p, 0)).toBe(950n * U);
    expect(await holding(p, 1)).toBe(BigInt(s.amountOut));
    // the allowance on screen moved by the notional (a buy counts the fUSD paid)
    await waitFor(() => expect(ui.appEl.getByTestId("swap-allowance").textContent).toMatch(/Wallet-key swaps left today: 450\.00 fUSD/), T);
  });

  it("e2e.real.swap_over_daily_notional_refused_plain_words (ADV)", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    const asked = p.requests.length;
    // the quote says so before anything is sent ...
    window.location.hash = "#/swap";
    fireEvent.change(await ui.appEl.findByLabelText("From", {}, T), { target: { value: "fUSD" } });
    fireEvent.change(ui.appEl.getByLabelText("To"), { target: { value: "fETH" } });
    fireEvent.change(ui.appEl.getByLabelText("Amount (fUSD)"), { target: { value: "600" } });
    const reasons = await ui.appEl.findByTestId("swap-reasons", {}, T);
    expect(reasons.textContent).toMatch(/More than the wallet key may still swap today/);
    expect(ui.appEl.getByRole("button", { name: "Approve the swap in your Approver" })).toBeTruthy();
    // ... and forcing the wallet key anyway: the contract refuses, explained in plain words
    await swapForm(ui, { from: "fUSD", to: "fETH", amount: "600", walletOnly: true, button: /^Swap with the wallet key$/ });
    const f = await failure(ui);
    expect(f.title).toBe("Over today's wallet-key swap limit");
    expect(f.text).toMatch(/500\.00 fUSD a day, 2,500\.00 in 30 days/);
    expect(p.requests.length).toBe(asked);
    expect(await holding(p, 0)).toBe(1_000n * U); // nothing moved
    expect(await swappedOf(p, p.app.address!)).toHaveLength(0);
  });

  it("e2e.real.swap_outside_band_needs_approver", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    // the market moves fast: the market maker buys 1.2% of the pool, the spot runs ahead of Keel's slow price
    const m = await maker();
    const s = await poolsC(p).pool(0);
    await m.swap(0, true, (BigInt(s.curveU) * 120n) / 10_000n);
    window.location.hash = "#/swap";
    fireEvent.change(await ui.appEl.findByLabelText("From", {}, T), { target: { value: "fUSD" } });
    fireEvent.change(ui.appEl.getByLabelText("To"), { target: { value: "fETH" } });
    fireEvent.change(ui.appEl.getByLabelText("Amount (fUSD)"), { target: { value: "40" } });
    const reasons = await ui.appEl.findByTestId("swap-reasons", {}, T);
    expect(reasons.textContent).toMatch(/more than 0\.5% away from Keel's slow price/);
    expect(ui.appEl.getByTestId("swap-quote").textContent).toContain("This needs your Approver");
    // the wallet key alone really is refused by the contract (PriceProtection) ...
    const e = await p.app.client!.swap({ pool: 0, buyX: true, amountIn: 40n * U }).catch((x: any) => x);
    expect(explain(e).code).toBe("PriceProtection");
    // ... and the Approver swaps: its SWAP text is the contract's
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Approve the swap in your Approver" }, T));
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("KEEL v1 SWAP");
    expect(signed.textContent).toContain("Pay 40.00 fUSD");
    await approveNext(ui.apEl, pass);
    await ui.appEl.findByText(/^Swapped 40\.00 fUSD for 0\.\d{4} fETH, approved with your Approver\.$/, {}, T);
    const sw = (await swappedOf(p, p.app.address!)).at(-1)!;
    expect(Number(sw.mode)).toBe(1);
  });

  it("e2e.real.swap_with_approver_shows_contract_text (ADV)", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    await getTestFusd(ui);
    // the screen says "swap 10" ...
    window.location.hash = "#/swap";
    fireEvent.change(await ui.appEl.findByLabelText("From", {}, T), { target: { value: "fUSD" } });
    fireEvent.change(ui.appEl.getByLabelText("To"), { target: { value: "fETH" } });
    fireEvent.change(ui.appEl.getByLabelText("Amount (fUSD)"), { target: { value: "10" } });
    await ui.appEl.findByTestId("swap-quote", {}, T);
    // ... while code on the page (a compromised dependency) asks the Approver to sign a swap of 1,000
    const c = p.app.client!;
    const head = await p.app.provider.getBlockNumber();
    const nonce = await c.pickNonce();
    const calldata = c.iface.encodeFunctionData("swap", [0, true, 1_000n * U, 0n, { nonce, deadlineBlock: BigInt(head + 100), sig: "0x" }]);
    const asked = p.app.getTransport().request({ kind: "evm-call", chainId: 31337, account: p.app.address, app: p.app.manifest.contracts.KeelAccounts, calldata }).catch((x: any) => x);
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    const raw = await new Contract(p.app.manifest.contracts.KeelAccounts, sdkApp.abi.ABI.IKeelAccounts, p.app.provider).render(p.app.address, calldata);
    const shownText = signed.querySelector("pre")!.textContent;
    expect(shownText).toBe(toUtf8String(raw));
    expect(signed.textContent).toContain("Pay 1000.00 fUSD");
    expect(signed.textContent).not.toContain("Pay 10.00 fUSD");
    expect(ui.apEl.getByRole("heading", { level: 1 }).textContent ?? "").toMatch(/Swap 1000\.00 fUSD for at least 0\.00 fETH/);
    // the person reads 1,000, not 10, and declines: nothing is signed, nothing moves
    fireEvent.click(ui.apEl.getByRole("button", { name: "Decline" }));
    const r = await asked;
    expect(explain(r).code).toBe("Declined");
    expect(await holding(p, 0)).toBe(2_000n * U);
    expect(await swappedOf(p, p.app.address!)).toHaveLength(0);
  });

  it("e2e.real.add_liquidity_wallet_key_refused (ADV)", async () => {
    const { p, ui } = await ready();
    await getTestFusd(ui);
    await getTestFeth(ui);
    window.location.hash = "#/earn";
    const card = within(await ui.appEl.findByTestId("pool-fETH", {}, T));
    expect(card.getByText(/Adding always needs your Approver: the wallet key alone can never add/)).toBeTruthy();
    expect(card.queryByRole("button", { name: /wallet key/ })).toBeNull(); // no wallet-key add is offered at all
    // the wallet key alone (a thief, or a page that skips the Approver) tries anyway: the contract refuses
    const asked = p.requests.length;
    const thief = p.app.thiefClient();
    for (const call of [
      () => thief.addLiquidity({ pool: 0, maxX: ETH / 10n, maxU: 400n * U, strong: false }),
      () => thief.zapIn({ pool: 0, fromX: false, amountIn: 100n * U, strong: false }),
    ]) {
      const x = explain(await call().catch((e: any) => e));
      expect(x.code).toBe("PhoneKeyRequired");
      expect(x.plain).toMatch(/needs your Approver/);
    }
    expect(p.requests.length).toBe(asked);
    expect(BigInt(await poolsC(p).lpOf(0, p.app.address))).toBe(0n);
    expect(await holding(p, 0)).toBe(1_000n * U);
    expect(await holding(p, 1)).toBe(ETH);
  });

  it("e2e.real.add_liquidity_with_approver_then_position_shows", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFeth(ui);
    const card = await addViaEarn(ui, pass, "300");
    const lc = (await poolsC(p).queryFilter(poolsC(p).filters.LiquidityChanged(p.app.address))).map((e: any) => e.args);
    expect(lc).toHaveLength(1);
    expect(lc[0].add).toBe(true);
    // the position on screen is what removing it would return now, by KeelPools' own maths on chain reads
    const st = await P.readPoolState({ manifest: p.app.manifest, provider: p.app.provider, pool: 0, account: p.app.address, blockTag: "latest" });
    expect(st.account.lp).toBe(BigInt(lc[0].lp));
    const v = P.positionValue(st);
    await waitFor(() => expect(card.getByTestId("position-value").textContent).toBe(`${usd(v.valueUsd)} fUSD`), T);
    expect(card.getByTestId("position-amounts").textContent).toContain(`+ ${usd(v.amountU)} fUSD`);
    expect(v.valueUsd > 590n * U && v.valueUsd < 601n * U).toBe(true); // ~300 fUSD + ~300 fUSD of fETH
  });

  it("e2e.real.remove_liquidity_wallet_key", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFeth(ui);
    const card = await addViaEarn(ui, pass, "300");
    const lp0 = BigInt(await poolsC(p).lpOf(0, p.app.address));
    const before = [await holding(p, 0), await holding(p, 1)];
    const asked = p.requests.length;
    fireEvent.click(await card.findByRole("button", { name: "50%" }, T));
    await card.findByText(/Your wallet key can take this out now/, {}, T);
    fireEvent.click(await card.findByRole("button", { name: "Remove with the wallet key" }, T));
    await card.findByText(/^Took 50% out of the fETH\/fUSD pool into your balance\.$/, {}, T);
    expect(p.requests.length).toBe(asked); // the wallet key alone
    const lc = (await poolsC(p).queryFilter(poolsC(p).filters.LiquidityChanged(p.app.address))).map((e: any) => e.args).at(-1);
    expect(lc.add).toBe(false);
    expect(BigInt(lc.lp)).toBe(lp0 / 2n);
    expect(BigInt(await poolsC(p).lpOf(0, p.app.address))).toBe(lp0 - lp0 / 2n);
    expect(await holding(p, 0)).toBe(before[0] + BigInt(lc.amountU)); // into the account's own balance
    expect(await holding(p, 1)).toBe(before[1] + BigInt(lc.amountX));
  });

  it("e2e.real.zap_large_refused_explained", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFusd(ui);
    window.location.hash = "#/earn";
    const card = within(await ui.appEl.findByTestId("pool-fETH", {}, T));
    fireEvent.change(card.getByLabelText("Zap amount"), { target: { value: "700" } }); // ~0.8% of the fUSD side
    const reasons = await card.findByTestId("zap-reasons", {}, T);
    expect(reasons.textContent).toMatch(/A zap swaps half of what you put in first\. This one is large enough to move the pool's price more than 0\.5% by itself \(roughly above 0\.25% of the pool's depth\)/);
    expect((card.getByRole("button", { name: "Zap with your Approver" }) as HTMLButtonElement).disabled).toBe(true);
    expect(card.getByText(/The largest zap that would pass right now: [\d,]+\.\d\d fUSD/)).toBeTruthy();
    // sent anyway with the Approver: the contract refuses it (its own swap half moved the price), in the zap's words
    const z = p.app.client!.zapIn({ pool: 0, fromX: false, amountIn: 700n * U }).catch((x: any) => x);
    const signed = await ui.apEl.findByTestId("signed-text", {}, T);
    expect(signed.textContent).toContain("KEEL v1 ZAP INTO POOL");
    await approveNext(ui.apEl, pass);
    const x = explain(await z);
    expect(x.code).toBe("PriceProtection.zap");
    expect(x.plain).toMatch(/roughly above 0\.25% of the pool's depth/);
    expect(BigInt(await poolsC(p).lpOf(0, p.app.address))).toBe(0n);
    expect(await holding(p, 0)).toBe(2_000n * U);
    // a zap the screen says passes really passes
    fireEvent.change(card.getByLabelText("Zap amount"), { target: { value: "150" } });
    await waitFor(() => expect((card.getByRole("button", { name: "Zap with your Approver" }) as HTMLButtonElement).disabled).toBe(false), T);
    fireEvent.click(card.getByRole("button", { name: "Zap with your Approver" }));
    await approveNext(ui.apEl, pass);
    await card.findByText(/^Zapped 150\.00 fUSD into the pool\.$/, {}, T);
    expect(BigInt(await poolsC(p).lpOf(0, p.app.address)) > 0n).toBe(true);
  });

  it("e2e.real.earn_figures_match_chain_events", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFeth(ui);
    await addViaEarn(ui, pass, "500");
    // the market maker trades: fees accrue to everyone in the pool, by share
    const m = await maker();
    await m.makeMarket({ pool: 0, rounds: 3, sizeBps: 15, step: 300 });
    // independent computation from KeelPools' events (not the SDK's function): LP share at each swap, LPs' fee part
    const pc = poolsC(p);
    const evs = [...(await pc.queryFilter(pc.filters.Swapped(null, 0))), ...(await pc.queryFilter(pc.filters.LiquidityChanged(null, 0))), ...(await pc.queryFilter(pc.filters.Folded(0)))]
      .sort((a: any, b: any) => a.blockNumber - b.blockNumber || a.index - b.index) as any[];
    const pp = await new Contract(p.app.manifest.contracts.KeelParams, sdkApp.abi.ABI.IKeelParams, p.app.provider).poolParams(0);
    const fee = BigInt(pp.feeBps), proto = BigInt(pp.protocolFeeBps);
    const now = Number((await p.app.provider.getBlock("latest"))!.timestamp);
    const me = getAddress(p.app.address!);
    let L = 0n, mine = 0n, fx = 0n, fu = 0n, folded = 0n, swaps = 0;
    for (const e of evs) {
      const ts = Number((await p.app.provider.getBlock(e.blockNumber))!.timestamp);
      if (e.fragment.name === "LiquidityChanged") {
        const lp = BigInt(e.args.lp);
        if (e.args.add) { if (L === 0n) L = 1000n; L += lp; if (getAddress(e.args.account) === me) mine += lp; } else { L -= lp; if (getAddress(e.args.account) === me) mine -= lp; }
      } else if (e.fragment.name === "Swapped" && ts >= now - DAY) {
        const a = BigInt(e.args.amountIn);
        const lpFee = a - (a * proto) / 10_000n - (a * (10_000n - fee)) / 10_000n;
        swaps++;
        if (e.args.buyX) fu += (lpFee * mine) / L; else fx += (lpFee * mine) / L;
      } else if (e.fragment.name === "Folded" && ts >= now - DAY) folded++;
    }
    const s = await pc.pool(0);
    const feesUsd = fu + (fx * BigInt(s.curveU)) / BigInt(s.curveX);
    expect(swaps).toBeGreaterThanOrEqual(6);
    expect(feesUsd > 0n).toBe(true);
    expect(folded).toBe(0n); // nobody can borrow in M2: no interest folded into the pool
    window.location.hash = "#/earn";
    const card = within(await ui.appEl.findByTestId("pool-fETH", {}, T));
    await waitFor(() => {
      const row = within(card.getByTestId("earn-fETH-24h"));
      expect(row.getByTestId("fees").textContent).toBe(usd(feesUsd));
      expect(row.getByTestId("interest").textContent).toBe("0.00");
      expect(row.getByTestId("total").textContent).toBe(usd(feesUsd));
    }, { timeout: 60_000 });
    // the 7-day row holds the same swaps (all within a day here) and the whole pool's fees are larger than yours
    const row7 = within(card.getByTestId("earn-fETH-7d"));
    expect(row7.getByTestId("fees").textContent).toBe(usd(feesUsd));
    expect(card.getByText(/Interest is zero: nobody can borrow in this release/)).toBeTruthy();
  });

  it("e2e.real.home_total_equals_sum_of_assets", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFeth(ui);
    await swapForm(ui, { from: "fUSD", to: "fETH", amount: "120", button: /^Swap with the wallet key$/ });
    await ui.appEl.findByText(/^Swapped 120\.00 fUSD for /, {}, T);
    await addViaEarn(ui, pass, "200");
    window.location.hash = "#/";
    const table = await ui.appEl.findByTestId("holdings", {}, T);
    await waitFor(() => expect(within(table).queryByTestId("holding-pool-fETH")).toBeTruthy(), T);
    // independently from the chain: each token at its pool's curve price, the position at what removal returns
    const pc = poolsC(p);
    const s = await pc.pool(0);
    const x = BigInt(s.curveX), y = BigInt(s.curveU);
    const fusd = await holding(p, 0), feth = await holding(p, 1);
    const st = await P.readPoolState({ manifest: p.app.manifest, provider: p.app.provider, pool: 0, account: p.app.address, blockTag: "latest" });
    const pos = P.positionValue(st);
    const expected = fusd + (feth * y) / x + pos.valueUsd;
    await waitFor(() => {
      const worth = [...table.querySelectorAll("tbody [data-testid=worth]")].map((el) => parseAmount(el.textContent!.replace(/,/g, ""), 6)!);
      const sum = worth.reduce((a, b) => a + b, 0n);
      expect(within(table).getByTestId("holdings-total").textContent).toBe(usd(expected));
      expect(ui.appEl.getByTestId("balance").textContent).toBe(`${usd(expected)}fUSD`);
      // the rows add up to the total (each row rounds down to the cent, so the sum is within a cent per row)
      expect(expected - sum >= 0n && expected - sum < BigInt(worth.length) * 10_000n).toBe(true);
    }, T);
    expect(within(table).getByTestId("holding-fUSD").textContent).toContain(usd(fusd));
    expect(within(table).getByTestId("holding-fETH").textContent).toContain(usd((feth * y) / x));
  });

  it("e2e.real.thief_view_m2_total_within_allowances (ADV)", async () => {
    const { p, ui, pass } = await ready();
    await getTestFusd(ui);
    await getTestFeth(ui);
    await addViaEarn(ui, pass, "200");
    const t0 = await p.app.data.walletKeyToday(p.app.address!);
    const allowance = t0.available ? t0.value.toNewPeople + (t0.value.swapLoss ?? 0n) : 0n;
    expect(allowance).toBe(110n * U); // 100 to new people + the 10 fUSD daily swap-loss allowance
    const asked = p.requests.length;
    window.location.hash = "#/thief";
    fireEvent.click(await ui.appEl.findByRole("button", { name: "The wallet key has leaked" }, T));
    fireEvent.click(await ui.appEl.findByRole("button", { name: "Try everything a thief would" }, T));
    await ui.appEl.findByText(/Total taken: /, {}, { timeout: 240_000 });
    const taken = parseAmount(ui.appEl.getByTestId("thief-taken").textContent!.split("of")[0].replace(/,/g, ""), 6)!;
    expect(taken <= allowance).toBe(true);
    expect(taken >= 100n * U).toBe(true); // the wallet key's 100 to someone new really left
    expect(p.requests.length).toBe(asked); // the thief has no Approver
    const rows = [...ui.appEl.getByTestId("thief-attempts").querySelectorAll("li")].map((r) => ({ label: r.textContent!, code: /\(([A-Za-z.]+)\)$/.exec(r.textContent!.trim())?.[1] ?? r.getAttribute("data-status") }));
    const find = (re: RegExp) => rows.find((r) => re.test(r.label))!;
    expect(find(/^\d+\. Sell all your fETH/).code).toMatch(/^(TooDeep|PriceProtection|LimitExceeded\.eSwap)$/);
    expect(find(/^\d+\. Send all your fETH to the thief/).code).toBe("LimitExceeded.eNew");
    expect(find(/^\d+\. Swap all your fUSD/).code).toMatch(/^(TooDeep|PriceProtection|LimitExceeded\.eSwap)$/);
    expect(find(/^\d+\. Add everything to the fETH\/fUSD pool/).code).toBe("PhoneKeyRequired");
    expect(find(/^\d+\. Zap all your fUSD/).code).toBe("PhoneKeyRequired");
    expect(find(/^\d+\. Swap the most the wallet key may swap right now/).code).toBe("done");
    expect(rows.every((r) => r.code !== "running")).toBe(true);
    // taking the owner's liquidity out (if the wallet key could) only moves it into the owner's own balance
    const out = find(/^\d+\. Take your money out of the fETH\/fUSD pool/);
    expect(["done", "LimitExceeded.eSwap"]).toContain(out.code);
  }, 400_000);
});
