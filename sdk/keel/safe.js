"use strict";
// Safe-account acceptance (FORMAL_SAFETY C1). An account can name a safe account in `open` / `setSafeAccount` only after
// that safe address has itself sent KeelAccounts.acceptAsSafe(account, true). These helpers need no session, no Approver
// and no Keel account: whoever controls the safe address uses them.
const { Interface, getAddress, isAddress } = require("ethers");
const { ABI } = require("./abi");

const IFACE = new Interface(ABI.IKeelAccounts);
const accountsOf = (m) => getAddress(typeof m === "string" ? m : m.contracts.KeelAccounts);

/**
 * Whether `safe` currently accepts `account` (KeelAccounts.acceptsAsSafe).
 * @param {{call: Function}} provider ethers provider
 * @param {string|{contracts: {KeelAccounts: string}}} manifest parsed manifest, or the KeelAccounts address
 */
async function hasAcceptedSafe(provider, manifest, safe, account) {
  const data = IFACE.encodeFunctionData("acceptsAsSafe", [getAddress(safe), getAddress(account)]);
  const r = await provider.call({ to: accountsOf(manifest), data });
  return Boolean(IFACE.decodeFunctionResult("acceptsAsSafe", r)[0]);
}

/**
 * Send acceptAsSafe(account, on) FROM the signer's address (msg.sender is the safe account). Accepting can only ever add
 * funds to the safe address, never debt or settings; `on: false` withdraws the acceptance.
 * @param {{signer: {sendTransaction: Function, getAddress?: Function, address?: string}, manifest: object|string, account: string, on?: boolean, gasLimit?: bigint}} o
 * @returns {Promise<{hash: string, safe: string}>} after the transaction is included
 */
async function acceptAsSafe({ signer, manifest, account, on = true, gasLimit, nonce }) {
  const data = IFACE.encodeFunctionData("acceptAsSafe", [getAddress(account), !!on]);
  const tx = { to: accountsOf(manifest), data, value: 0n };
  if (gasLimit !== undefined) tx.gasLimit = gasLimit;
  if (nonce !== undefined) tx.nonce = Number(nonce);
  const sent = await signer.sendTransaction(tx);
  const rc = await sent.wait();
  if (rc && rc.status === 0) throw Object.assign(new Error("AcceptFailed: the transaction was included but failed"), { code: "AcceptFailed" });
  const safe = signer.address ?? (await signer.getAddress());
  return { hash: sent.hash, safe: getAddress(safe) };
}

/**
 * What the safe address needs in uqor to register its key AND accept an account (each tx is billed gasLimit x 0.15 uqor
 * on the Cosmos lane; the EVM call is billed max(gasUsed, gasLimit/2) at the network's gas price, LIVE_GATES W6):
 *   register 600,000 gas = 90,000 · open window 400,000 gas = 60,000 · acceptAsSafe <= 100,000 gas ~ 21,250 at 212.5 gwei
 *   · close window 300,000 gas = 45,000  =>  216,250; the Approver asks for 250,000 (0.25 QOR) so a small price move is fine.
 */
const SAFE_SETUP_UQOR = 250_000n;
const ACCEPT_GAS = 100_000n; // acceptAsSafe is one SSTORE plus the reentrancy guard: about 55,000 gas used
const ACCEPT_MAX_FEE_WEI = 212_500_000_000n; // the window is charged gasLimit x maxFeePerGas (measured on Diana)
const WEI_PER_UQOR = 1_000_000_000_000n;

/**
 * For the recovery sheet's safe account, while the Approver still holds both of its keys (right after the sheet is
 * made). In the order the chain requires (LIVE_GATES W1, W3, W4, W5):
 *   1. already accepted -> nothing is sent;
 *   2. register the safe's ML-DSA key (must be the address's FIRST transaction; skipped when already registered);
 *   3. open a short window that lists only KeelAccounts (an EVM tx without a window is refused);
 *   4. send acceptAsSafe(account, true) FROM the safe address, with the nonce re-read after each Cosmos tx;
 *   5. close the window (best effort; the window ends by itself anyway).
 * @param {object} o
 * @param {object} o.provider ethers provider of the EVM RPC
 * @param {object} o.session a session provider (inpage on Diana, the model in tests): registerKey/openWindow/closeWindow
 * @param {object} o.manifest parsed manifest
 * @param {string} o.account the account being opened (its address is known before `open`: it is the wallet key's address)
 * @param {{privateKey: string, mldsaSeed: Uint8Array}} o.safe the safe account's keys (derived from the sheet; not stored here)
 * @param {(step: string) => void} [o.onStep] "registering" | "window" | "accepting" | "closing"
 * @param {{pollMs?: number, tries?: number}} [o.noncePoll]
 * @returns {Promise<{safe: string, skipped: boolean, hash?: string, closeError?: string}>}
 */
async function acceptAsOwnSafe(o) {
  const { Wallet } = require("ethers");
  const pqkey = require("./pqkey");
  const { provider, session, manifest, account } = o;
  const step = o.onStep ?? (() => {});
  const poll = { pollMs: 1500, tries: 80, ...(o.noncePoll ?? {}) };
  const wallet = new Wallet(o.safe.privateKey, provider);
  const safe = wallet.address;
  if (await hasAcceptedSafe(provider, manifest, safe, account)) return { safe, skipped: true };
  const nonce = async () => BigInt(await provider.getTransactionCount(safe, "pending"));
  // a Cosmos tx advances the EVM nonce (the Cosmos sequence is the EVM nonce): never send with a stale one
  const windowTx = async (fn) => {
    const before = await nonce();
    const r = await fn();
    if (session.advancesEvmNonce !== false && r && r.txHash) {
      for (let i = 0; ; i++) {
        if ((await nonce()) > before) break;
        if (i >= poll.tries) throw Object.assign(new Error("NonceStuck: the chain did not move on after the safe account's transaction"), { code: "NonceStuck" });
        await new Promise((s) => setTimeout(s, poll.pollMs));
      }
    }
    return r;
  };
  const coSign = async (signBytes) => pqkey.signWithSeed(o.safe.mldsaSeed, signBytes).sig;
  step("registering");
  await windowTx(() => session.registerKey({ address: safe, pqPublicKey: pqkey.publicKeyOf(o.safe.mldsaSeed), proveOwnership: async (pop) => pqkey.signWithSeed(o.safe.mldsaSeed, pop).sig }));
  step("window");
  const target = getAddress(manifest.contracts.KeelAccounts).toLowerCase();
  const maxValueUqor = ((ACCEPT_GAS * ACCEPT_MAX_FEE_WEI) / WEI_PER_UQOR) * 2n + 1_000n;
  await windowTx(() => session.openWindow({ address: safe, blocks: 200, maxTxs: 1, maxValueUqor, allowedTargets: [target], coSign }));
  step("accepting");
  const signer = session.wrapSigner ? session.wrapSigner(wallet, { maxFeePerGas: ACCEPT_MAX_FEE_WEI }) : wallet;
  const r = await acceptAsSafe({ signer, manifest, account, on: true, gasLimit: ACCEPT_GAS, nonce: await nonce() });
  let closeError;
  step("closing");
  try { await windowTx(() => session.closeWindow({ address: safe, coSign })); } catch (e) { closeError = String(e?.message ?? e); }
  return { safe, skipped: false, hash: r.hash, ...(closeError ? { closeError } : {}) };
}

/** The page a safe address's controller opens: `<origin>/#/accept-safe?account=0x..&safe=0x..` (safe is optional). */
function acceptLink(origin, { account, safe }) {
  const q = new URLSearchParams({ account: getAddress(account) });
  if (safe) q.set("safe", getAddress(safe));
  return `${String(origin).replace(/\/+$/, "")}/#/accept-safe?${q.toString()}`;
}

/** Read `account` / `safe` out of a query (already split) and check they are addresses; null for anything else. */
function parseAcceptQuery(q) {
  if (!q || !isAddress(q.account ?? "")) return null;
  if (q.safe && !isAddress(q.safe)) return null;
  return { account: getAddress(q.account), safe: q.safe ? getAddress(q.safe) : null };
}

module.exports = { hasAcceptedSafe, acceptAsSafe, acceptAsOwnSafe, acceptLink, parseAcceptQuery, SAFE_SETUP_UQOR };
