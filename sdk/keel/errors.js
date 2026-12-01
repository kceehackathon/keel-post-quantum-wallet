"use strict";
// One place that turns a refusal into a short plain-English sentence and a stable code.
//
// Covered, and checked exhaustively by test/app/sdk/errors.test.js against the compiled ABIs:
//   - every custom error of contracts/app/interfaces/KeelErrors.sol,
//   - KeelAccounts' PhaseNotDeployed(bytes4), the base QorePQC errors and the library errors the merged contracts can
//     bubble up (SafeCast, SafeERC20),
//   - the chain's admission refusals, BY TEXT (LIVE_GATES W6): over EVM JSON-RPC every window refusal is -32000 plus a
//     text, and Cosmos code 27 ("window exhausted") also covers "recipient not listed", "creation in a scoped window"
//     and "value over"; so the text decides, never the number alone,
//   - the Approver's and the client's own refusals (Declined, RenderMismatch, ...).
//
// LimitExceeded(8) is raised by KeelPolicy for two different things: the daily total of all sending, and the cap of
// MAX_PENDING_OUTFLOWS (8) held sends/withdrawals at once. They are told apart by the number of pending held outflows
// (`ctx.pendingOutflows`, KeelPolicy.pendingOutflowsOf): a revert leaves state unchanged, so a count of 8 read after
// the refusal means the cap was the reason. KeelClient.explainError() reads it for you.
const { Interface } = require("ethers");

const MAX_PENDING_OUTFLOWS = 8;

/** Bucket names of LimitExceeded(which) (ARCHITECTURE 6.3). */
const BUCKETS = Object.freeze({ 1: "eNew", 2: "ePayee", 3: "eSwap", 4: "eLoss", 5: "eBorrow", 6: "qStranger", 7: "payeeRamp", 8: "total" });

const APPROVER = "This needs your Approver";
const NOTHING = "Nothing moved.";

/** signature -> [stable code, title, plain sentence]. Titles are what a person sees first; `plain` says what to do. */
const CONTRACT = Object.freeze({
  // ---- authority and sessions
  "Unauthorized()": ["Unauthorized", "Not allowed", "This account may not do that. " + NOTHING],
  "NotOpen()": ["NotOpen", "The account isn't open", "Finish setting up the account first (or it was closed by a recovery)."],
  "AlreadyOpen()": ["AlreadyOpen", "This account is already open", "There is nothing to do."],
  "NoSession()": ["NoSession", "You're logged out", "The wallet key only works while you're logged in from this browser. Log in with your Approver, then try again."],
  "AccountFrozen()": ["AccountFrozen", "Your account is frozen", "Nothing can leave the account while it is frozen. Unfreezing needs your Approver."],
  "PhoneKeyRequired()": ["PhoneKeyRequired", APPROVER, "The wallet key alone can never do this. It always needs your Approver."],
  "KeyChanged()": ["KeyChanged", "Your Approver key changed on the chain", "The key registered on the chain is not the one this account was opened with, so nothing can be approved until that is resolved."],
  "Expired()": ["Expired", "The approval ran out of time", "It was not sent in time. Start again; nothing moved."],
  "DeadlineTooFar()": ["DeadlineTooFar", "The approval was set too far ahead", "Start again; nothing moved."],
  "NonceUsed()": ["NonceUsed", "This approval was already used", "Each approval works once. Start again; nothing moved."],
  "BadSignature()": ["BadSignature", "The Approver's signature was refused", "The chain did not accept the signature. " + NOTHING],
  "BadSessionEnd()": ["BadSessionEnd", "The login time was not accepted", "Try logging in again."],
  "WrongChain()": ["WrongChain", "Wrong network", "These contracts only run on QoreChain's testnet or a local test chain."],
  "KnownAnswerFailed()": ["KnownAnswerFailed", "The chain's signature check failed its self-test", "Keel refused to start on this chain. " + NOTHING],
  // ---- destinations and limits
  "NotSavedPayee()": ["NotSavedPayee", "That address isn't a saved payee (yet)", "A newly saved payee becomes usable 24 hours after it was saved."],
  "BadDestination()": ["BadDestination", "You can't send there", "That address is empty, your own account, or one of Keel's contracts."],
  "OutsideNeedsPayee()": ["OutsideNeedsPayee", APPROVER, "With the wallet key alone, money can leave Keel only to a saved payee. Approve it in your Approver, or save the address as a payee first (usable 24 hours later)."],
  "LimitExceeded(uint8)": ["LimitExceeded", "Over a limit", "This is more than is allowed right now. " + NOTHING], // refined by bucket below
  "BadLimits()": ["BadLimits", "Those limits aren't allowed", "Raising a limit needs your Approver (and waits 48 hours), and no limit can go above Keel's hard maximum."],
  "CancelQuotaUsed()": ["CancelQuotaUsed", "No wallet-key cancels left", "The wallet key may cancel 3 times in 30 days. Cancel with your Approver instead."],
  "HeldNotExecutable()": ["HeldNotExecutable", "That waiting item can't run now", "It is not ready yet, has already run or been cancelled, or it expired."],
  "CannotCancel()": ["CannotCancel", "That waiting item can't be cancelled this way", "Cancel it with your Approver."],
  "PayeeExists()": ["PayeeExists", "Already a saved payee", "That address is already saved (or waiting to become usable)."],
  // ---- ledger
  "UnknownAsset()": ["UnknownAsset", "That token isn't available here", "This deployment doesn't list that token."],
  "InsufficientBalance()": ["InsufficientBalance", "Not enough money", "Your balance is lower than this amount."],
  "InsufficientCash()": ["InsufficientCash", "Not enough cash in Keel right now", "Too much of this token is lent out at the moment. Try a smaller amount or later."],
  "BadAmount()": ["BadAmount", "That amount isn't allowed", "Amounts must be above zero, and a claim or pay link needs at least 1.00 fUSD."],
  "Reentrancy()": ["Reentrancy", "Refused for safety", "Another step of this transaction was still running. " + NOTHING],
  "AlreadyWired()": ["AlreadyWired", "Already set up", "This Keel contract is already connected."],
  "NothingToFlush()": ["NothingToFlush", "Nothing to credit", "Your deposit address holds nothing new yet."],
  // ---- pools and pricing (M2+)
  "NoLiquidity()": ["NoLiquidity", "No market for that", "This pool has no liquidity (or no pool exists for that token). Nothing moved."],
  "InsufficientOutput()": ["InsufficientOutput", "The price moved", "You would get less than the minimum you accepted. Nothing moved."],
  "PriceProtection()": ["PriceProtection", "The price is unusual right now", "The wallet key swaps only near Keel's slow price (within 0.5%) and must get at least 99% of the 24-hour reference price; a new pool waits 30 minutes. Use your Approver, swap less, or try later."],
  "TooDeep()": ["TooDeep", "Too large for this pool", "The wallet key may swap at most 2% of the pool's depth at once, the Approver at most 10%. Swap less or split it. Nothing moved."],
  "Paused()": ["Paused", "Not enabled for this market", "Borrowing or collateral use is not enabled for this market (fixed when Keel was deployed). " + NOTHING],
  "LnWadUndefined()": ["MathRange.ln", "Outside the allowed range", "The pool's numbers went outside what Keel supports. " + NOTHING],
  "ExpOverflow()": ["MathRange.exp", "Outside the allowed range", "The pool's numbers went outside what Keel supports. " + NOTHING],
  "MarketNotCalm()": ["MarketNotCalm", "The market is moving fast", "New borrowing waits until prices settle."],
  // ---- credit (M3+)
  "Unhealthy()": ["Unhealthy", "That would make your loan unsafe", "Repay some of it or add collateral first."],
  "CeilingReached()": ["CeilingReached", "Borrowing limit reached", "This collateral can't back more borrowing right now."],
  "UtilisationCap()": ["UtilisationCap", "Not enough to lend right now", "Too much of this token is already borrowed."],
  "NotLiquidatable()": ["NotLiquidatable", "That loan is healthy", "It can't be liquidated."],
  "StillCollateralised()": ["StillCollateralised", "Still has collateral", "Bad debt can only be shared once the collateral is gone."],
  // ---- recovery, guardians, sheet
  "BadGuardians()": ["BadGuardians", "Those guardians aren't allowed", "Pick 2 to 7 different guardians, each with a registered quantum-safe key."],
  "NotGuardian()": ["NotGuardian", "Not a guardian", "That key is not one of this account's guardians."],
  "GuardianCooldown()": ["GuardianCooldown", "Too soon", "A guardian may freeze an account once every 30 days."],
  "NotFresh()": ["NotFresh", "That new account can't receive a recovery", "It must be a fresh address with its own registered key."],
  "KeyRetired()": ["KeyRetired", "That key was retired", "A key that was replaced can't come back."],
  "BadSheet()": ["BadSheet", "The recovery sheet didn't match", "The words do not belong to this account, its 8 uses are spent, or the sheet tip is empty."],
  "NoSafeAccount()": ["NoSafeAccount", "No safe account is set", "Set your recovery sheet and safe account first."],
  "SafeNotAccepted()": ["SafeNotAccepted", "The safe account has not accepted this account", "The safe account itself must first accept your account (one transaction sent from the safe account)."],
  // ---- claims
  "BadClaim()": ["BadClaim", "This claim can't be used", "It was already claimed, cancelled or returned, it expired, or it is not addressed to you."],
  "NoCommit()": ["NoCommit", "Claim not prepared yet", "The claim has two steps a block apart. Wait a moment and try again."],
  // ---- params and deployment
  "OutOfBounds()": ["OutOfBounds", "Outside the allowed range", NOTHING],
  "Sealed()": ["Sealed", "Keel is sealed", "This deployment is sealed: nobody can list, wire or change anything. " + NOTHING],
  "NotWired()": ["NotWired", "Not set up yet", "The deployment cannot be sealed before every module is connected. " + NOTHING],
  // ---- rendering
  "TextTooLong()": ["TextTooLong", "Too much to show", "The text to approve would be longer than Keel allows. Nothing was signed."],
  "UnknownSelector(bytes4)": ["UnknownSelector", "Keel can't show this action", "This action has no approval text, so nothing was signed."],
  "BadCalldata()": ["BadCalldata", "Malformed request", "The request was not built correctly. Nothing was signed."],
  "BadSymbol()": ["BadSymbol", "Token name refused", "It is empty, too long, uses characters Keel does not show, or another listed token already has it."],
  // ---- KeelAccounts (phase gate)
  "PhaseNotDeployed(bytes4)": ["PhaseNotDeployed", "Not in this version yet", "This feature arrives in a later Keel release; this deployment doesn't have it. " + NOTHING],
  // ---- base QorePQC (precompile access, re-thrown unchanged)
  "PrecompileUnavailable()": ["PrecompileUnavailable", "The chain's quantum-safe check didn't answer", "QoreChain's signature service did not respond as expected, so Keel refused (it never guesses). Try again later."],
  "BadLength()": ["BadLength", "Wrong key or signature size", "The Approver key or its signature has the wrong length. Nothing was signed."],
  "LowGas()": ["LowGas", "Not enough gas for the signature check", "Try again; the app sets the gas itself."],
  "InvalidSignature()": ["InvalidSignature", "The Approver's signature was refused", "The chain did not accept the signature. " + NOTHING],
  "NoPqKey()": ["NoPqKey", "No quantum-safe key registered", "That address has no registered ML-DSA-87 key with proof of possession. A safe account must register its own key first."],
  // ---- libraries the merged contracts link
  "SafeCastOverflowedUintDowncast(uint8,uint256)": ["Overflow", "That number is too large", NOTHING],
  "SafeERC20FailedOperation(address)": ["TokenTransferFailed", "The token refused the transfer", NOTHING],
});

/** LimitExceeded(which): bucket -> [code, title, plain]. */
const LIMITS = Object.freeze({
  1: ["LimitExceeded.eNew", "Over today's wallet-key limit for new people", "The wallet key alone may send only a small amount a day to anyone who isn't a saved payee. Use your Approver for more."],
  2: ["LimitExceeded.ePayee", "Over today's wallet-key limit for saved payees", "The wallet key alone may send only so much a day to saved payees. Use your Approver for more."],
  3: ["LimitExceeded.eSwap", "Over today's wallet-key swap limit", "The wallet key alone may swap only so much a day (500.00 fUSD a day, 2,500.00 in 30 days by default). Use your Approver for larger swaps. Nothing moved."],
  4: ["LimitExceeded.eLoss", "Over today's swap price-loss limit", "The wallet key's swaps may lose only a little a day against Keel's 24-hour reference price, fees included. Use your Approver, or swap less. Nothing moved."],
  5: ["LimitExceeded.eBorrow", "Over your borrowing limit", "Your account's total debt may not go above its borrowing limit, which starts at 0. Raise it with your Approver: the raise takes effect only after 48 hours, and you can cancel it until then."],
  6: ["LimitExceeded.qStranger", "Over today's instant limit to new people", "Even with your Approver, at most 1,000.00 fUSD a day goes to new people at once. A larger send waits 24 hours; a pay link can't be larger."],
  7: ["LimitExceeded.payeeRamp", "Over a new payee's daily limit", "For its first 7 days a saved payee can receive at most 2,000.00 fUSD a day."],
  8: ["LimitExceeded.total", "Over today's limit for all sending", "Everything sent today, by any key, counts against this daily total. Wait, or raise it with your Approver (48 hours)."],
});
const PENDING_CAP = Object.freeze(["LimitExceeded.pendingCap", "Too many waiting items", `At most ${MAX_PENDING_OUTFLOWS} sends or withdrawals can wait at once. Cancel one or wait for one to run.`]);

/**
 * Refusals worded by the call that hit them (ctx.fn, KeelClient attaches it): the same revert means something else
 * for a swap, a liquidity add or a zap.
 *  - LimitExceeded(6) on an Approver swap, add or zap: the counted loss is measured against the token's record prices
 *    (lowest and highest since listing), so a big trade far from those records uses up the daily 1,000.00.
 *  - PriceProtection on a zap: the zap's own swap half moved the price more than 0.5% from Keel's slow price.
 *  - PriceProtection on an add or remove: the pool's price is outside its 24-hour range (or, for an add, 0.5% from pO).
 */
const BY_CALL = Object.freeze({
  "LimitExceeded.6": {
    swap: ["LimitExceeded.priceRecord", "Too large for today at this price", "This is large relative to how far the price is from its record; split it across days. (Even with your Approver, a swap or a liquidity add may lose at most 1,000.00 fUSD a day measured against the token's lowest and highest prices since listing.) Nothing moved."],
    addLiquidity: ["LimitExceeded.priceRecord", "Too large for today at this price", "This is large relative to how far the price is from its record; split it across days. (A liquidity add counts what it would lose if the price went back to the token's lowest or highest price since listing, at most 1,000.00 fUSD a day.) Nothing moved."],
    zapIn: ["LimitExceeded.priceRecord", "Too large for today at this price", "This is large relative to how far the price is from its record; split it across days. (A zap counts both its swap and its liquidity add against 1,000.00 fUSD a day, measured against the token's record prices.) Nothing moved."],
  },
  PriceProtection: {
    zapIn: ["PriceProtection.zap", "This zap moves the price too much", "A zap first swaps half of what you put in. This one is large enough to move the pool's price more than 0.5% by itself (roughly above 0.25% of the pool's depth), so it was refused. Zap less, or split it into several smaller zaps. Nothing moved."],
    addLiquidity: ["PriceProtection.liquidity", "The pool's price is unusual right now", "Adding liquidity waits until the pool's price is within 0.5% of Keel's slow price and inside its 24-hour range (widened by 1%). Try later. Nothing moved."],
    removeLiquidity: ["PriceProtection.liquidity", "The pool's price is unusual right now", "With the wallet key, removing waits until the pool's price is inside its 24-hour range (widened by 1%) and the pool is at least 30 minutes old. Your Approver can remove now. Nothing moved."],
  },
  PhoneKeyRequired: {
    addLiquidity: ["PhoneKeyRequired", "This needs your Approver", "Adding liquidity always needs your Approver: the wallet key alone can never add (a stolen wallet key could otherwise lose your money to price moves). Removing works with the wallet key. Nothing moved."],
    zapIn: ["PhoneKeyRequired", "This needs your Approver", "A zap adds liquidity, which always needs your Approver. Nothing moved."],
  },
});

/**
 * The chain's admission refusals, matched on the TEXT (LIVE_GATES W6; RPC wording quoted there). Order matters: the
 * specific reasons that come before "EVM authorisation window exhausted" are tried first.
 */
const CHAIN = Object.freeze([
  [/does not list .* as an allowed recipient|is not an allowed target/i, "Chain.NotInLogin", "Your login doesn't cover that address", "This browser's login only allows transactions to Keel's own contracts. Nothing was sent."],
  [/admits listed recipients only, not contract creation/i, "Chain.CreationRefused", "Your login doesn't cover that", "Creating contracts isn't possible while logged in to Keel. Nothing was sent."],
  [/this transaction needs \d+ uqor|window value exhausted/i, "Chain.BudgetUsed", "Your session's fee budget is used up", "This login can't pay for more fees. Log in again with your Approver to start a fresh session."],
  [/\b0 transactions\b|no transactions left/i, "Chain.TxsUsed", "Your session has no actions left", "This login allowed a fixed number of transactions and they are used up. Log in again with your Approver."],
  [/window ended at block|remaining: 0 blocks/i, "Chain.LoginEnded", "Your session has ended", "Log in again with your Approver."],
  [/EVM authorisation window exhausted/i, "Chain.LoginExhausted", "Your chain login is used up", "Log in again with your Approver."],
  [/no open EVM authorisation window|no window is open|OutsideWindow/i, "Chain.LoggedOut", "You're logged out on the chain", "QoreChain refuses everything from this account until you log in with your Approver. Nothing was sent and nothing was charged."],
  [/no usable registered post-quantum key|no PQC key and classical fallback is disabled/i, "Chain.NoKey", "This account has no Approver key on the chain yet", "Register the Approver key first (it must be the account's first transaction)."],
  [/must include the hybrid signature extension/i, "Chain.NeedsApprover", APPROVER, "QoreChain only accepts this with your Approver's signature too. " + NOTHING],
  [/hybrid PQC signature verification failed|PQC signature verification failed/i, "Chain.BadApproverSig", "The chain refused the Approver's signature", "It doesn't match the key registered for this account. " + NOTHING],
  [/register and migrate need its hybrid signature/i, "Chain.AlreadyRegistered", "A key is already registered", "This account already has an Approver key on the chain; it can't be replaced with the wallet key alone."],
  [/no post-quantum consent for this EIP-7702|has not consented to delegating/i, "Chain.No7702Consent", "Refused: no consent", "This account never agreed to that delegation. " + NOTHING],
  [/insufficient funds/i, "Chain.NoFees", "Not enough QOR for fees", "This account needs a little QOR to pay network fees."],
  [/nonce too low|nonce has already been used|nonce too high/i, "Chain.NonceOutOfStep", "Out of step with the chain", "Please try again; nothing moved."],
]);

/** Refusals by the Approver, the protocol and the client (their `code` field). */
const LOCAL = Object.freeze({
  Declined: ["declined", "You didn't approve it", "Nothing was signed and nothing moved."],
  RenderMismatch: ["refused", "Stopped: the texts disagree", "Keel and the Approver disagree about what you would be signing, so nothing was signed."],
  SheetNotOwn: ["refused", "Stopped: not your recovery sheet", "This would commit a recovery sheet or safe account that your Approver didn't make. Whoever holds that sheet could move your whole account, so nothing was signed."],
  PopupBlocked: ["error", "The Approver window was blocked", "Allow pop-ups for this site, then try again."],
  Timeout: ["error", "No answer from the Approver", "The Approver window was closed or didn't answer. Nothing moved."],
  NoApprover: ["refused", APPROVER, "This needs your Approver, and none is connected here. Nothing was signed."],
  Locked: ["error", "The Approver is locked", "Type your passphrase in the Approver, then try again."],
  NonceStuck: ["error", "Out of step with the chain", "The login step did not finish in time. Try again; nothing moved."],
  WindowOverBounds: ["refused", "The login asked for too much", "Your Approver refuses logins longer than about 7 hours, over 200 transactions or over 20 QOR in fees. Nothing was signed."],
  TargetsNotManifest: ["refused", "The login named the wrong contracts", "Your Approver only allows logins to Keel's own contracts. Nothing was signed."],
  AppNotInManifest: ["refused", "Not a Keel contract", "The request names a contract that isn't Keel's. Nothing was signed."],
  WrongAccount: ["refused", "Another account", "The request is for an account this Approver doesn't hold. Nothing was signed."],
  WrongChain: ["refused", "Wrong network", "The request is for another chain. Nothing was signed."],
  BadRequest: ["refused", "Malformed request", "The request was malformed or carried fields that aren't allowed. Nothing was signed."],
  BadApproverSignature: ["refused", "The Approver's answer didn't check out", "Its signature doesn't match the text, so nothing was sent."],
  Reverted: ["refused", "The chain refused this", "The transaction was included but failed; nothing moved."],
  AcceptFailed: ["refused", "The acceptance did not go through", "The transaction was included but failed, so the safe address has not accepted."],
  NoChange: ["refused", "Nothing to change", "That is already the current setting."],
  BadArgument: ["refused", "That value isn't allowed", "Check the number and try again."],
});

const errIface = new Interface(Object.keys(CONTRACT).map((s) => `error ${s}`));

/** Every text a thrown value carries (ethers nests them). */
function textOf(e) {
  const parts = [e?.shortMessage, e?.info?.error?.message, e?.error?.message, e?.reason, e?.message].filter((x) => typeof x === "string");
  return [...new Set(parts)].join(" | ") || String(e);
}

/** Revert data (0x + selector ...) from an ethers error, a JSON-RPC error or a message, if any. */
function revertData(e) {
  for (const d of [e?.data, e?.info?.error?.data, e?.error?.data, e?.revert?.data, e?.error?.error?.data]) {
    if (typeof d === "string" && /^0x[0-9a-fA-F]{8}/.test(d)) return d;
    if (d && typeof d.data === "string" && /^0x[0-9a-fA-F]{8}/.test(d.data)) return d.data;
  }
  const m = /data="(0x[0-9a-fA-F]{8,})"/.exec(textOf(e)) ?? /return data: (0x[0-9a-fA-F]{8,})/.exec(textOf(e)) ?? /reverted with custom error.*?(0x[0-9a-fA-F]{8,})/.exec(textOf(e));
  return m ? m[1] : null;
}

/** Decode a Keel revert. @returns {null | {signature: string, name: string, args: any[]}} */
function decodeRevert(data) {
  if (typeof data !== "string") return null;
  try {
    const p = errIface.parseError(data);
    return p ? { signature: p.signature, name: p.name, args: [...p.args] } : null;
  } catch { return null; }
}

/**
 * Explain any thrown value: a contract revert, a chain admission refusal, an Approver refusal or a network failure.
 * @param {any} e the error
 * @param {{pendingOutflows?: number}} [ctx] pendingOutflows: KeelPolicy.pendingOutflowsOf(account).length after the
 *   refusal, to tell the two LimitExceeded(8) cases apart (unknown = the daily-total reading, the common case)
 * @returns {{code: string, title: string, plain: string, detail: string, kind: "refused"|"declined"|"network"|"error", revert?: object}}
 */
function explainError(e, ctx = {}) {
  const detail = textOf(e);
  const code = typeof e?.code === "string" ? e.code : "";
  for (const [k, [kind, title, plain]] of Object.entries(LOCAL)) {
    if (code === k || (k === "Declined" && /did not approve/.test(detail)) || (k === "RenderMismatch" && /RenderMismatch/.test(detail))) return { code: k, title, plain, detail, kind };
  }
  const rev = decodeRevert(revertData(e));
  if (rev) {
    const fn = ctx.fn ?? e?.keelCall?.fn;
    const byCall = fn && BY_CALL[rev.name === "LimitExceeded" ? `LimitExceeded.${Number(rev.args[0])}` : rev.name]?.[fn];
    if (byCall) {
      const [c, title, plain] = byCall;
      return { code: c, title, plain, detail, kind: "refused", revert: rev.name === "LimitExceeded" ? { ...rev, bucket: BUCKETS[Number(rev.args[0])] } : rev };
    }
    if (rev.name === "LimitExceeded") {
      const which = Number(rev.args[0]);
      const capHit = which === 8 && Number(ctx.pendingOutflows ?? -1) >= MAX_PENDING_OUTFLOWS;
      const [c, title, plain] = capHit ? PENDING_CAP : LIMITS[which] ?? [`LimitExceeded.${which}`, "Over a limit", NOTHING];
      return { code: c, title, plain, detail, kind: "refused", revert: { ...rev, bucket: BUCKETS[which] } };
    }
    const [c, title, plain] = CONTRACT[rev.signature];
    return { code: c, title, plain, detail, kind: "refused", revert: rev };
  }
  for (const [re, c, title, plain] of CHAIN) if (re.test(detail)) return { code: c, title, plain, detail, kind: "refused" };
  if (/failed to fetch|ECONNREFUSED|could not detect network|NETWORK_ERROR|fetch failed/i.test(detail)) return { code: "Network", title: "Can't reach the network", plain: "Check your connection and try again. " + NOTHING, detail, kind: "network" };
  if (/execution reverted|CALL_EXCEPTION|revert/i.test(detail)) return { code: "Reverted", title: "The chain refused this", plain: "The contract refused the action and nothing moved. The chain's reason is under Details.", detail, kind: "refused" };
  return { code: "Unknown", title: "Something went wrong", plain: "Nothing is known to have moved. The technical reason is under Details.", detail, kind: "error" };
}

/** Plain name of a LimitExceeded bucket. */
const limitName = (which) => ({ 1: "to new people per day", 2: "to saved payees per day", 3: "swaps per day", 4: "swap price loss per day", 5: "borrowing limit", 6: "Approver sends to new people per day", 7: "new payee ramp", 8: "all sending per day" })[which] ?? `#${which}`;

module.exports = { explainError, decodeRevert, revertData, textOf, limitName, CONTRACT, LIMITS, PENDING_CAP, BY_CALL, CHAIN, LOCAL, BUCKETS, MAX_PENDING_OUTFLOWS };
