// Design fixture: the real screens with made-up data, for screenshots and worst-case checks only (scripts/stress.mjs).
// Served by the Vite dev server from scripts/, so it is never part of a build. Nothing here touches a chain.
//   ?s=normal|stress|empty|frozen|out    the data set
//   ?ap=send|long|batch|mismatch         render the Approver window instead of the app
//   #/route                              which app screen
import React from "react";
import { createRoot } from "react-dom/client";
import "../../src/shared/styles.css";
import "../../src/approver/approver.css";
import { AppView } from "../../src/app/App";
import { ApproverApp } from "../../src/approver/ApproverApp";
import manifestJson from "../../config/local.json";

const q = new URLSearchParams(location.search);
const S = q.get("s") ?? "normal";const stress = S === "stress";
const empty = S === "empty";
const U = 10n ** 6n;
const E = 10n ** 18n;
const usd = (n: number | bigint) => BigInt(Math.round(Number(n) * 100)) * 10n ** 4n;
const hex = (n: number) => "0x" + (BigInt(n) * 0x9e3779b97f4a7c15n + 0x1234567890abcdefn).toString(16).padStart(40, "a").slice(-40);
const me = "0x985087eb6aab3a29b820280c805c57ee0c1a8d13";
const nowS = Math.floor(Date.now() / 1000);
const head = 5000;
const manifest = { ...(manifestJson as any), tokens: { ...(manifestJson as any).tokens, fETH: { address: hex(7), decimals: 18 } } };

const SYMS = stress ? ["fETH", "fBTC", "fSOL", "fDOGE", "fLINK", "fAVAX", "fNEARPROTOCOL"] : ["fETH"];
const pools = SYMS.map((symbol, i) => ({
  pool: i, assetId: i + 1, symbol, decimals: 18, x: (stress ? 98_765n : 120n) * E, y: (stress ? 987_654_321n : 360_000n) * U, lpTotal: 10n ** 20n,
  spotWad: 2_999_950_000_000_000_000_000n / 10n ** 12n * 10n ** 0n, pOWad: 2_999_960_000_000_000_000_000n / 10n ** 12n, low24Wad: 0n, high24Wad: 0n, pHiWad: 3_000_160_000_000_000_000_000n / 10n ** 12n,
  feeBps: 30, protocolFeeBps: 5, bornAt: nowS - 86400 * 9, depthUsd: (stress ? 1_975_308_642n : 720_000n) * U,
}));
const assets = [
  { assetId: 0, symbol: "fUSD", decimals: 6, amount: stress ? 123_456_789_123_456n : empty ? 0n : 755n * U, valueUsd: stress ? 123_456_789_123_456n : empty ? 0n : 755n * U, pool: null },
  ...(empty ? [] : SYMS.map((symbol, i) => ({ assetId: i + 1, symbol, decimals: 18, amount: stress ? (i === 3 ? 1n : 98_765n * E + 4321n * 10n ** 14n) : E, valueUsd: stress ? (i === 3 ? 0n : 296_289_000n * U) : 2_999_950_000n, pool: i }))),
];
const positions = stress ? [{ pool: 0, assetId: 1, symbol: "fETH", decimals: 18, lp: 123_456_789n, lpTotal: 10n ** 20n, amountX: 12_345n * E, amountU: 37_035_000n * U, valueUsd: 74_070_000n * U, sharePct: 12.5 }] : [];
const total = assets.reduce((s, a) => s + (a.valueUsd ?? 0n), 0n) + positions.reduce((s, p) => s + p.valueUsd, 0n);

const longWhat = "Raise limits: to new people 500.00, to payees 2,500.00, all sending 250,000.00 a day, borrowing limit 1,000,000.00";
const held = empty ? [] : Array.from({ length: stress ? 12 : 1 }, (_, i) => {
  const kind = i % 4;
  const what = kind === 0 ? { kind: "send" as const, to: hex(100 + i), amount: stress ? 123_456_789n * U : 1200n * U, dest: 0 }
    : kind === 1 ? { kind: "payee" as const, payee: hex(200 + i) }
    : kind === 2 ? { kind: "limits" as const, limits: { eNewPerDayUsd: 500n * U, ePayeePerDayUsd: 2500n * U, eSwapPerDayUsd: 5000n * U, eBorrowMaxUsd: 1_000_000n * U, dailyTotalUsd: 250_000n * U } }
    : { kind: "withdraw" as const, to: hex(300 + i), amount: 1n, dest: 0 };
  return { id: BigInt(i + 1), kind: kind === 0 ? 1 : kind === 1 ? 3 : kind === 2 ? 5 : 2, state: 1, queuedAt: BigInt(nowS - 3600), readyAt: BigInt(i % 3 === 0 ? nowS - 60 : nowS + 3600 * (5 + i)), expiresAt: BigInt(nowS + 86400 * 7), content: "0x", what };
});
void longWhat;
const ACT = ["Made a pay link for 5.00 fUSD", "Withdrew 40.00 fUSD to 0x26Cc…19e7", "Send to someone new: 1,200.00 fUSD to 0x79A0…8950 is waiting 24 hours", "Added 1.0000 fETH (deposit credited)", "Added 1,000.00 fUSD (deposit credited)", "Logged in from this browser", "Account opened", "Limits set", "Recovery sheet and safe account 0x763D…A747 set"];
const activity = empty ? [] : Array.from({ length: stress ? 64 : ACT.length }, (_, i) => ({
  block: 120 - i + (stress ? 123_456_000 : 0), index: 0, tx: "0x" + i.toString(16).padStart(64, "0"),
  what: stress && i % 5 === 0 ? "Swapped 123,456,789.12 fUSD for 41,152.2630 fNEARPROTOCOL in the fNEARPROTOCOL/fUSD pool with a memo that is very long indeed" : ACT[i % ACT.length],
  by: (i % 3 === 0 ? "Approver" : i % 3 === 1 ? "wallet key" : "") as any,
}));
const big = stress;
const today = { toNewPeople: big ? 123_456_789n * U : 95n * U, toPayees: big ? 987_654_321n * U : 500n * U, swaps: 500n * U, swapLoss: 10n * U, swapMonth: 2500n * U, borrow: 0n, newMonth: 495n * U, payeeMonth: 2500n * U, totalDay: 23_755n * U };
const account = { opened: true, sessionUntilBlock: BigInt(S === "out" ? head - 10 : head + 14_900), frozen: S === "frozen", frozenUntil: 0n, pinnedKeyHash: "0x", head, chainNow: nowS };
const limits = { eNewPerDayUsd: 100n * U, ePayeePerDayUsd: 500n * U, eSwapPerDayUsd: 500n * U, eBorrowMaxUsd: 0n, dailyTotalUsd: 25_000n * U };
const allowances = { eNewDay: 95n * U, eNewMonth: 495n * U, ePayeeDay: 500n * U, ePayeeMonth: 2500n * U, eSwapDay: 500n * U, eSwapMonth: 2500n * U, eLossDay: 10n * U, eLossMonth: 50n * U, eBorrowLeft: 0n, qStrangerDay: 1000n * U, totalDay: 23_755n * U };
const A = <T,>(value: T) => ({ available: true as const, source: "fixture", value });

const snap: any = {
  ready: true,
  error: stress ? "Could not be read right now: could not coalesce error (error={ \"code\": -32603, \"message\": \"Internal JSON-RPC error: execution reverted: KeelPolicy: LimitExceeded.eSwap(remaining=0x0000000000000000000000000000000000000000000000000000000000000000)\" }, payload={ \"id\": 42, \"jsonrpc\": \"2.0\", \"method\": \"eth_call\" }, code=UNKNOWN_ERROR, version=6.17.0)" : null,
  address: me, head, account,
  window: S === "out" ? null : { untilBlock: BigInt(head + 14_900), txsLeft: 115, valueLeftUqor: 11_310_000n, targets: [] },
  keyRegistered: true, keyMatches: true, funded: true,
  overview: A({ balanceUsd: total, supplyFusd: assets[0].amount, allowances, limits, safeAccount: hex(999), sheetTip: "0x01", sheetUsesLeft: 8 }),
  today: A(today), held: A(held),
  payees: A(empty ? [] : Array.from({ length: stress ? 9 : 2 }, (_, i) => ({ address: hex(400 + i), activeAt: BigInt(i % 2 ? nowS + 7200 : nowS - 10), rampEndsAt: 0n }))),
  claims: A({ forMe: stress ? [{ id: 77n, from: hex(5), to: me, amount: 123_456_789n * U, expiresAt: BigInt(nowS + 86400 * 20), state: 1, link: false }] : [], mine: empty ? [] : Array.from({ length: stress ? 14 : 2 }, (_, i) => ({ id: BigInt(i + 1), from: me, to: hex(600 + i), amount: stress && i === 0 ? 999_999_999n * U : 5n * U, expiresAt: BigInt(nowS + 86400 * 29), state: (i % 4) + 1, link: i % 2 === 0 })) }),
  deposit: A({ box: "0xFCD4f16d26e2a99dFE5acA0627975655068ffaeB", waiting: stress ? 1_234_567_890n * U : 0n, deployed: true }),
  activity, pools, balances: A({ assets, positions, totalUsd: total, unpriced: stress ? ["fDOGE", "fNEARPROTOCOL"] : [] }),
};

const reasons = (n: number) => [
  { plain: "More than the wallet key may still swap today (500.00 fUSD a day, 2,500.00 in 30 days)." },
  { plain: "The pool's price is more than 0.5% away from Keel's slow price, so the wallet key can't swap in it right now. This usually passes within an hour as the slow price follows." },
  { plain: "At most 2% of the pool at once with the wallet key." },
].slice(0, n);
const quote = (amountIn: bigint) => {
  const out = (amountIn * 10n ** 12n * 10_000n) / 30_106_400n;
  const ok = !stress && amountIn <= 500n * U;
  return {
    amountOut: out, minReceived: (out * 995n) / 1000n, execWad: 3_010_640_000_000_000_000_000n / 10n ** 12n, spotWad: pools[0].spotWad, slowPriceWad: pools[0].pOWad, feeBps: 30, fee: (amountIn * 3n) / 1000n,
    walletKey: { ok, reasons: ok ? [] : reasons(stress ? 3 : 1) }, approver: { ok: !stress, reasons: stress ? [{ plain: "Over your Approver's 1,000.00 fUSD a day of counted loss against the token's lowest and highest prices since listing. Split it across days." }] : [] },
    counted: { walletKey: { notionalUsd: amountIn, anchorLossUsd: 170_000n } }, maxWalletKeyIn: stress ? 0n : 500n * U,
  };
};

const app: any = {
  manifest, isModel: true, bridge: {}, lastSend: null, approverBusy: q.get("busy") === "1", factsError: null, loaded: true,
  walletKey: { address: me }, get address() { return me; }, provider: {}, hasBrowserWallet: false,
  approverInfo: { safeAccount: hex(999), sheetTip: "0x01", publicKey: "0x" },
  on: () => () => {},
  acceptLink: (safe: string, acct: string) => `${location.origin}/#/accept-safe?account=${acct}&safe=${safe}`,
  hasAcceptedSafe: async () => false, windowNow: async () => snap.window,
  data: {
    fusdDecimals: 6,
    isActivePayee: async () => false, payeeOf: async () => ({ activeAt: BigInt(nowS + 86400) }),
    earnings: async (_a: string, pool: any, s: number) => ({ pool: pool.pool, periodSeconds: s, fromTs: 0, toTs: 0, swaps: stress ? 123_456 : 3, mine: { feesX: 0n, feesU: 0n, feesUsd: stress ? 98_765_432n * U : 120_000n, interestX: 0n, interestU: 0n, interestUsd: 0n }, pool_: { feesX: 0n, feesU: 0n, feesUsd: stress ? 987_654_321n * U : 1_530_000n, interestUsd: 0n, volumeUsd: 0n } }),
  },
  client: {
    quoteSwap: async ({ amountIn }: any) => quote(amountIn),
    quoteRemove: async ({ lp }: any) => ({ ok: !stress, amountX: lp * 10n ** 8n, amountU: 3000n * U, notionalUsd: 3000n * U, reasons: reasons(2) }),
    quoteAdd: async ({ maxU }: any) => ({ ok: true, amountX: maxU * 10n ** 12n / 3000n, amountU: maxU, lp: 12_345n, anchorLossUsd: 1_230_000n, reasons: [] }),
    quoteZap: async ({ amountIn }: any) => ({ ok: amountIn < 200n * U, maxIn: 180n * U, lp: 6789n, anchorLossUsd: 450_000n, reasons: reasons(2) }),
  },
};

// ---- the Approver ----
const SEND_TEXT = (memo: string, amount = "1200.00") => [
  "KEEL v1 SEND", "Chain 31337 (Local test chain)", `App ${manifest.contracts.KeelAccounts}`, `Account 0x985087Eb6aAb3A29b820280C805C57EE0C1A8d13`,
  `Amount ${amount} fUSD`, `Token ${manifest.tokens.fUSD.address}`, "To 0x79A08b781A1A79Cc6c343306d561e9B200cB8950",
  "Destination type NEW (over 1000.00 fUSD a day to new people waits 24 hours, cancellable)", `Memo ${memo}`, "Nonce 2", "Valid until block 412",
].join("\n");
const facts = [
  { label: "Recipient's post-quantum key", value: "none, so not a Keel account (outside addresses often have none)", tone: "warn" },
  { label: "This address", value: "first time in this Approver" },
  { label: "Instant to new people today", value: "1,000.00 fUSD left; above that it waits 24 hours and can be cancelled" },
  { label: "All sending today", value: "25,000.00 fUSD left" },
];
const apKind = q.get("ap");
const longMemo = "Rent for the flat at 14 Harbour Row, December, split three ways as agreed in the group chat; the rest goes to the shared electricity bill and the broadband, which went up again this month. ".repeat(3).trim();
const items = apKind === "batch"
  ? [SEND_TEXT("none", "5.00"), SEND_TEXT("none", "123456789.12"), SEND_TEXT("none", "0.01")].map((text) => ({ kind: "evm-call", text }))
  : [{ kind: "evm-call", text: SEND_TEXT(apKind === "long" ? longMemo : "none", apKind === "long" ? "123456789.12" : "1200.00") }];
const ctl: any = {
  state: q.get("locked") ? "locked" : "unlocked", manifest, rpcUrls: ["http://127.0.0.1:8545"], account: me, pkHash: "0xabc", lastApproved: null, sheet: null,
  on: () => () => {}, emit() {}, lock() {}, approve: async () => {}, decline() {},
  pending: apKind === "mismatch" ? null : { origin: "http://localhost:5199", screen: { account: me, items }, context: { head: 300, items: items.map(() => ({ facts, block: null, warnings: apKind === "long" ? ["Look-alike address: 0x79A0…8950 starts and ends like 0x79A0…8950, which you used before, but it is a DIFFERENT address. Compare every character."] : [] })) } },
  refusal: apKind === "mismatch" ? { code: "RenderMismatch", message: "Keel and this Approver disagree about what you are signing. Nothing was signed." } : null,
};

createRoot(document.getElementById("root")!).render(
  apKind ? <ApproverApp c={ctl} postSetup={() => {}} /> : <AppView app={app} snap={snap} refresh={async () => {}} />,
);
