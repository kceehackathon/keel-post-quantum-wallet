// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, PoolId, PQAuth, DestType, Authority, CollateralRef, Limits} from "./KeelTypes.sol";
import {IPQCRefs} from "./IPQCRefs.sol";

/// @title IKeelAccounts
/// @notice The only Keel contract a user's scoped EVM window lists. Holds: pinned key hashes, sessions, freeze state,
///         the bitmap nonces, the closed flag. Checks the authority of every user action, then calls KeelPolicy
///         (limits, payees, holds), KeelLedger, KeelPools, KeelCredit and ClaimDesk.
/// @dev Authority words used below (ARCHITECTURE section 6):
///      E   = msg.sender == account, account open, not frozen, block.number <= sessionUntil,
///            and `a.sig.length == 0` where a PQAuth is taken.
///      EQ  = msg.sender == account, account open, plus a strong-key signature: deadline
///            (now <= deadline <= now + MAX_DEADLINE_AHEAD), nonce unused (consumed), pk = pqcKeyStatus(account)
///            with keccak256(pk) == pinnedKeyHash (else KeyChanged), pqcVerify(pk, sig, render(account, msg.data)).
///      QR  = the same signature checks as EQ, but msg.sender may be anyone; `account` is an argument.
///      ANY = anyone.
///      Functions that take a PQAuth run E when a.sig is empty and EQ otherwise, unless stated.
///      Every refusal reverts with an error from KeelErrors.sol.
interface IKeelAccounts is IPQCRefs {
    // ------------------------------------------------------------------ events
    /// @notice open() pinned the account's strong key.
    event AccountOpened(address indexed account, bytes32 pkHash, bytes32 sheetTip, address safeAccount);
    /// @notice A Keel session started (the wallet key may act within limits until untilBlock).
    event SessionStarted(address indexed account, uint64 untilBlock, uint256 nonce);
    /// @notice The session ended (log out, freeze, or recovery).
    event SessionEnded(address indexed account);
    /// @notice The account was frozen until `until` (type(uint64).max = until the owner unfreezes).
    event Frozen(address indexed account, Authority by, uint64 until);
    /// @notice The account was unfrozen by the owner.
    event Unfrozen(address indexed account);
    /// @notice Value moved to another Keel account, a claimable, or a pay link (not held).
    event Sent(address indexed account, address indexed to, AssetId asset, uint256 amount, DestType dest, bytes32 memoHash, Authority by);
    /// @notice Tokens left Keel to an outside address (not held).
    event Withdrawn(address indexed account, address indexed to, AssetId asset, uint256 amount, DestType dest, Authority by);
    /// @notice ML-KEM-1024-sealed memo or payee label, stored as ciphertext only.
    event MemoSealed(address indexed account, bytes32 indexed memoHash, bytes ciphertext);
    /// @notice The account invalidated nonces (word, mask).
    event NoncesInvalidated(address indexed account, uint256 word, uint256 mask);
    /// @notice pqcKeyStatus(account) no longer matches the pinned key hash.
    event KeyChangeDetected(address indexed account, bytes32 pinnedHash, bytes32 chainHash);
    /// @notice A changed chain key was adopted after its hold; the old hash is retired forever.
    event KeyAdopted(address indexed account, bytes32 oldHash, bytes32 newHash);
    /// @notice The recovery sheet moved the whole position to the safe account; the account is frozen 72 h.
    event SheetMoved(address indexed account, address indexed safeAccount, uint8 usesLeft);
    /// @notice A recovery or lost-key move executed; `from` is closed.
    event RecoveryExecuted(address indexed from, address indexed to, uint256 heldId);
    /// @notice The auto-protect agent changed (address(0) = none).
    event AgentSet(address indexed account, address agent);
    /// @notice Auto-repay of box deposits switched.
    event AutoRepaySet(address indexed account, bool on);
    /// @notice `safeAccount` (msg.sender) accepted or stopped accepting `account` as an account that may name it as
    ///         its safe account and move balances into it with the recovery sheet.
    event SafeAccepted(address indexed safeAccount, address indexed account, bool on);

    // ------------------------------------------------------------------ onboarding and sessions
    /// @notice Open a Keel account for msg.sender: pin keccak256(pqcKeyStatus(msg.sender).pubkey) and commit the
    ///         recovery sheet tip and safe account (either may be zero and set later, instantly while unset).
    /// @dev Requires pqcKeyStatus registered, algorithmId 1, possessionProven, 2,592-byte key; the OPEN ACCOUNT text
    ///      is signed by that key (so the pinned key's holder consents). If safeAccount != 0 it must have a
    ///      registered key with possession proven (closes the classical first-registration race for the safe
    ///      account). Refuses an address that is already open or was closed by a recovery. An existing ledger
    ///      position is kept: it can only have arrived by a sheet move or a recovery into this address (sends go
    ///      only to open accounts; everything else becomes a claimable), and opening is how that owner takes it up.
    /// @custom:authority EQ (msg.sender, signature by the key being pinned)
    /// @param sheetTip keccak hash-chain tip of the recovery sheet (bytes32(0) = none yet).
    /// @param safeAccount pre-committed safe account (address(0) = none yet).
    /// @param a strong-key authorisation over the OPEN ACCOUNT text.
    function open(bytes32 sheetTip, address safeAccount, PQAuth calldata a) external;

    /// @notice Start a Keel session: the wallet key may then act (E) until untilBlock.
    /// @dev Refused when frozen, when the chain key changed, when untilBlock <= block.number or
    ///      untilBlock > block.number + MAX_SESSION_BLOCKS. The contract cannot see the chain window's end; the SDK
    ///      sets untilBlock no later than it. A new session replaces the old one.
    /// @custom:authority EQ (START SESSION)
    /// @param untilBlock last block of the session.
    /// @param a strong-key authorisation (must be non-empty).
    function startSession(uint64 untilBlock, PQAuth calldata a) external;

    /// @notice End the caller's session now (log out). Works without a session and while frozen.
    /// @custom:authority msg.sender == account (no session needed)
    function endSession() external;

    /// @notice Freeze the caller's account until the owner unfreezes; ends the session. Always available.
    /// @dev Freeze stops: sessions, sends, withdrawals, swaps, liquidity, borrows, collateral off, payee saves,
    ///      limit raises, settings, and execution of held outflows. Never stops: repay, deposits, cancels,
    ///      recovery, the sheet, liquidation.
    /// @custom:authority msg.sender == account (no session needed)
    function freeze() external;

    /// @notice Freeze `account` with a relayed strong-key signature (FREEZE text).
    /// @custom:authority QR
    /// @param account the account to freeze.
    /// @param a strong-key authorisation (must be non-empty).
    function freezeFor(address account, PQAuth calldata a) external;

    /// @notice Lift a freeze (owner or guardian freeze).
    /// @custom:authority EQ (UNFREEZE)
    /// @param a strong-key authorisation (must be non-empty).
    function unfreeze(PQAuth calldata a) external;

    // ------------------------------------------------------------------ money (M1)
    /// @notice Send value to another Keel account (moves supply shares), or as a claimable to any other address.
    /// @dev E: SAVED_PAYEE within ePayee buckets, NEW within eNew buckets. EQ: SAVED_PAYEE within the daily total
    ///      (and the 7-day payee ramp); NEW within qStranger instantly, otherwise the whole send is held 24 h with the
    ///      shares escrowed. Every send also counts against dailyTotal. Value of non-fUSD assets for limits =
    ///      amount x max(spot, pO, high24). If the account has debt and the asset is enabled collateral, health
    ///      after must be >= 2.00 (E) or >= 1.00 (EQ).
    /// @custom:authority E or EQ
    /// @param to destination (a Keel account receives shares; any other address receives a claimable).
    /// @param asset asset to send.
    /// @param amount amount in token base units.
    /// @param dest asserted destination class.
    /// @param memoHash keccak256 of a sealed memo posted with postMemo (bytes32(0) = none).
    /// @param a authorisation.
    /// @return heldId 0 if executed now, else the held item id.
    function send(address to, AssetId asset, uint256 amount, DestType dest, bytes32 memoHash, PQAuth calldata a)
        external
        returns (uint256 heldId);

    /// @notice Withdraw tokens out of Keel to an outside address.
    /// @dev E: only to an active saved payee (ePayee buckets). EQ: saved payee within the daily total and ramp;
    ///      unsaved within qStranger instantly, otherwise held 24 h. Refuses zero, the account itself and Keel contracts
    ///      (a deposit box is allowed: it is a deposit for its owner). Limited only by cash (never by U cap or buffer).
    /// @custom:authority E (saved payee only) or EQ
    /// @param to outside address.
    /// @param asset asset.
    /// @param amount amount in token base units.
    /// @param dest asserted destination class.
    /// @param a authorisation.
    /// @return heldId 0 if executed now, else the held item id.
    function withdraw(address to, AssetId asset, uint256 amount, DestType dest, PQAuth calldata a) external returns (uint256 heldId);

    /// @notice Create a pay link (commit-reveal claim in ClaimDesk) for `amount`; counts as a NEW destination.
    /// @custom:authority E or EQ
    /// @param asset asset.
    /// @param amount amount in token base units (>= 1 fUSD equivalent).
    /// @param secretHash keccak256 of the link secret (the secret travels in the link only).
    /// @param a authorisation.
    /// @return linkId the ClaimDesk link id.
    function createLink(AssetId asset, uint256 amount, bytes32 secretHash, PQAuth calldata a) external returns (uint256 linkId);

    /// @notice Cancel one of the caller's own unclaimed claimables or links; the value returns to the caller.
    /// @custom:authority msg.sender == the claimable's sender (no session needed; works while frozen)
    /// @param claimId ClaimDesk id.
    function cancelClaimable(uint256 claimId) external;

    /// @notice Repay the caller's own debt from the caller's own balance. Never paused, works while frozen.
    /// @custom:authority msg.sender == account (no session, no signature)
    /// @param asset debt asset.
    /// @param amount amount (type(uint256).max = all, charging the rounded-up debt).
    /// @return repaid amount actually repaid.
    function repay(AssetId asset, uint256 amount) external returns (uint256 repaid);

    /// @notice Switch auto-repay: deposits flushed from the box repay debt in that asset first.
    /// @custom:authority E
    /// @param on new setting.
    function setAutoRepay(bool on) external;

    /// @notice Post an ML-KEM-1024-sealed memo or payee label as ciphertext (event only).
    /// @custom:authority E
    /// @param memoHash keccak256(ciphertext).
    /// @param ciphertext the sealed bytes (QoreSeal format).
    function postMemo(bytes32 memoHash, bytes calldata ciphertext) external;

    // ------------------------------------------------------------------ swap and earn (M2)
    /// @notice Swap inside Keel (moves supply shares between the account and the pool; no token moves).
    /// @dev E: pre-trade spot within 0.5% of pO; amountIn <= 2% of the input-side curve reserve; fill >= 99% of the
    ///      anchor output (buy X: low24, sell X: high24) net of the fee; notional within eSwap buckets; anchor loss
    ///      within eLoss buckets. EQ: signed minOut; amountIn <= 10% of depth; anchor loss
    ///      counts against qStranger. Health rule as in send.
    /// @custom:authority E or EQ
    /// @param p pool.
    /// @param buyX true = pay fUSD, receive X; false = pay X, receive fUSD.
    /// @param amountIn input amount.
    /// @param minOut minimum output (also signed in the EQ text).
    /// @param a authorisation.
    /// @return amountOut output credited.
    function swap(PoolId p, bool buyX, uint256 amountIn, uint256 minOut, PQAuth calldata a) external returns (uint256 amountOut);

    /// @notice Add liquidity pro rata to everything the pool owns.
    /// @dev E and EQ: spot within 0.5% of pO and within [low24, high24] widened by 1%. E: X-leg value counts as swap
    ///      notional.
    /// @custom:authority E or EQ
    /// @param p pool.
    /// @param maxX most X to add.
    /// @param maxU most fUSD to add.
    /// @param minLP minimum LP units.
    /// @param a authorisation.
    /// @return lp LP units minted.
    function addLiquidity(PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, PQAuth calldata a) external returns (uint256 lp);

    /// @notice Remove liquidity pro rata.
    /// @dev E: spot within [low24, high24] widened by 1%; X-leg value counts as swap notional. EQ: no price rule.
    ///      Health rule as in send if the LP units are enabled collateral.
    /// @custom:authority E or EQ
    /// @param p pool.
    /// @param lp LP units to burn.
    /// @param minX minimum X out.
    /// @param minU minimum fUSD out.
    /// @param a authorisation.
    /// @return amountX X credited.
    /// @return amountU fUSD credited.
    function removeLiquidity(PoolId p, uint256 lp, uint256 minX, uint256 minU, PQAuth calldata a)
        external
        returns (uint256 amountX, uint256 amountU);

    /// @notice Zap: swap about half of one asset at the guarded price, then add liquidity.
    /// @custom:authority E or EQ (the swap half follows the swap rules of that authority)
    /// @param p pool.
    /// @param fromX true = start from X, false = start from fUSD.
    /// @param amountIn total input.
    /// @param minLP minimum LP units.
    /// @param a authorisation.
    /// @return lp LP units minted.
    function zapIn(PoolId p, bool fromX, uint256 amountIn, uint256 minLP, PQAuth calldata a) external returns (uint256 lp);

    // ------------------------------------------------------------------ borrow (M3)
    /// @notice Borrow; the borrowed amount lands in the account's balance as supply shares.
    /// @dev E: wallet-key-originated debt after <= eBorrowMax, H_CF after >= 2.00. EQ: H_CF after >= 1.00. Both:
    ///      ceilings, utilisation cap and buffer (on projected cash = cash - amount), calm market,
    ///      debt after 0 or >= 50 fUSD equivalent.
    /// @custom:authority E or EQ
    /// @param asset asset to borrow.
    /// @param amount amount.
    /// @param a authorisation.
    function borrow(AssetId asset, uint256 amount, PQAuth calldata a) external;

    /// @notice Enable or disable a collateral. On: E or EQ. Off: E if H_CF after >= 2.00, EQ if >= 1.00.
    /// @custom:authority E or EQ
    /// @param c asset or pool LP.
    /// @param on true = use as collateral.
    /// @param a authorisation.
    function setCollateral(CollateralRef calldata c, bool on, PQAuth calldata a) external;

    /// @notice Liquidate an unhealthy account by a pool sale of its collateral (forwards to KeelCredit with msg.sender
    ///         as the liquidator, who is paid the keeper fee).
    /// @dev Anyone; the fee goes to the caller's Keel account if open, else as tokens. Nothing of the caller's own
    ///      balance is used (liquidator mode and the repay-and-take mode were deleted: FORMAL_SAFETY C2).
    /// @custom:authority ANY
    /// @param account the borrower.
    /// @param debt debt asset to repay.
    /// @param c collateral to seize or sell.
    /// @param maxRepay upper bound on the repaid amount.
    /// @return repaid amount of debt repaid.
    function liquidate(address account, AssetId debt, CollateralRef calldata c, uint256 maxRepay)
        external
        returns (uint256 repaid);

    // ------------------------------------------------------------------ payees, limits, holds (M1, ramp M4)
    /// @notice Save a payee; usable 24 h after inclusion, then 2,000 fUSD a day per payee for 7 days (EQ sends).
    /// @custom:authority EQ (SAVE PAYEE)
    /// @param payee address (full 40 hex digits in the signed text).
    /// @param sealedLabelRef keccak256 of the sealed label ciphertext (bytes32(0) = none).
    /// @param a strong-key authorisation.
    /// @return heldId the held activation item.
    function savePayee(address payee, bytes32 sealedLabelRef, PQAuth calldata a) external returns (uint256 heldId);

    /// @notice Remove a saved or pending payee (shrinks authority, instant).
    /// @custom:authority msg.sender == account (shrink-only: no session needed; works while frozen)
    /// @param payee address.
    function removePayee(address payee) external;

    /// @notice Change limits. Lowering every field (empty sig): msg.sender == account, no session needed, instant.
    ///         Any raise: EQ, held 48 h.
    /// @dev Each field must be <= its hard maximum (KeelConstants.MAX_*).
    /// @custom:authority msg.sender == account (lower only) or EQ (raise)
    /// @param l new limits.
    /// @param a authorisation.
    /// @return heldId 0 if applied now, else the held item id.
    function setLimits(Limits calldata l, PQAuth calldata a) external returns (uint256 heldId);

    /// @notice Cancel a held item of the caller's account.
    /// @dev E (empty sig): at most 3 per rolling 30 days, any cancellable kind. EQ: any cancellable kind. Recovery
    ///      items RECOVERY_GUARDIANS / RECOVERY_LOST_KEY are cancellable by EQ; ADOPT_KEY_OLD by EQ (old key).
    /// @custom:authority E (quota) or EQ
    /// @param heldId the item.
    /// @param a authorisation.
    function cancel(uint256 heldId, PQAuth calldata a) external;

    /// @notice Cancel a held item with a relayed strong-key signature (CANCEL text).
    /// @custom:authority QR
    /// @param account the account that owns the item.
    /// @param heldId the item.
    /// @param a strong-key authorisation (must be non-empty).
    function cancelFor(address account, uint256 heldId, PQAuth calldata a) external;

    /// @notice Execute a matured held item. Content is fixed at queue time and checked against its hash.
    /// @dev Refused (HeldNotExecutable) if not pending, not ready or expired. Outflow and authority-raising items
    ///      (SEND, WITHDRAW, SAVE_PAYEE, RAISE_LIMITS, SET_GUARDIANS, SET_SAFE) are refused while the account is frozen
    ///      (AccountFrozen); they stay pending and cancellable. Recovery and adoption items execute regardless of
    ///      freeze state (I10).
    /// @custom:authority ANY
    /// @param heldId the item.
    /// @param content the exact bytes emitted in IKeelPolicy.Held.
    function execute(uint256 heldId, bytes calldata content) external;

    /// @notice Burn nonces (word, mask) so pending signed actions using them can never land. Shrink-only.
    /// @custom:authority msg.sender == account (shrink-only: no session needed; works while frozen)
    /// @param word nonce >> 8.
    /// @param mask bits to set.
    function invalidateNonces(uint256 word, uint256 mask) external;

    // ------------------------------------------------------------------ guardians, safe account, key change (M4)
    /// @notice Queue a new guardian set (72 h, cancellable by E (quota), EQ, QR, or k of the existing guardians).
    /// @dev 2 <= k <= n <= 7; every guardian must have a registered key with possession proven; their key hashes are
    ///      pinned at execution. An empty list with k == 0 removes all guardians (same hold).
    /// @custom:authority EQ (SET GUARDIANS)
    /// @param guardians guardian addresses, no duplicates, not the account itself.
    /// @param k approvals needed.
    /// @param a strong-key authorisation.
    /// @return heldId the held item.
    function setGuardians(address[] calldata guardians, uint8 k, PQAuth calldata a) external returns (uint256 heldId);

    /// @notice Set the safe account and sheet tip. Instant if none is set; replacing waits 14 days (cancellable by
    ///         E (quota), EQ, QR, any guardian).
    /// @dev The safe account must have a registered key with possession proven and must not be the account itself.
    /// @custom:authority EQ (SET SAFE ACCOUNT)
    /// @param safeAccount new safe account.
    /// @param sheetTip new hash-chain tip (resets the 8 uses).
    /// @param a strong-key authorisation.
    /// @return heldId 0 if applied now, else the held item.
    function setSafeAccount(address safeAccount, bytes32 sheetTip, PQAuth calldata a) external returns (uint256 heldId);

    /// @notice Called by a would-be safe account itself: accept (on) or stop accepting (off) `account` as an account
    ///         that may name msg.sender as its safe account. `open` and `setSafeAccount` refuse a safe account that has
    ///         not accepted the account (SafeNotAccepted), and `sheetMove` refuses one that has stopped accepting it.
    /// @dev No session, no signature: msg.sender decides only about itself. Even a stolen key of the safe account
    ///      gains nothing by accepting: a sheet move only ever adds balances and pool units to the safe account (no
    ///      debt, no collateral switch, no limit or setting of the safe account changes).
    /// @custom:authority msg.sender (the safe account), any address
    /// @param account the account that may name msg.sender as its safe account.
    /// @param on accept (true) or stop accepting (false).
    function acceptAsSafe(address account, bool on) external;

    /// @notice Whether `safeAccount` currently accepts `account` (see acceptAsSafe).
    /// @custom:authority ANY (view)
    /// @param safeAccount the safe account.
    /// @param account the account.
    /// @return accepted whether it accepts.
    function acceptsAsSafe(address safeAccount, address account) external view returns (bool accepted);

    /// @notice Recovery sheet: move the account's balances and pool units (never debt, never collateral switches)
    ///         to the committed safe account; anyone may submit; the account is frozen 72 h afterwards. Refused while
    ///         the account has any debt (Unhealthy: repay first; repay always works) and when the safe account no
    ///         longer accepts the account (SafeNotAccepted).
    /// @dev Requires keccak256(abi.encodePacked("KEEL/SHEET/v1", account, preimage)) == sheetTip and uses left > 0;
    ///      the tip becomes `preimage`. The safe account need not be open; it opens later with its own key. Nothing
    ///      of the safe account other than its balances and pool units changes (its debt, collateral mask, limits,
    ///      payees, held items and flags are untouched).
    /// @custom:authority W (ANY submitter)
    /// @param account the account.
    /// @param preimage next preimage of the hash chain.
    function sheetMove(address account, bytes32 preimage) external;


    /// @notice Propose adopting a changed chain key: signed by the OLD pinned key (supplied, hash-checked) over the
    ///         ADOPT KEY text, plus a possession signature by the NEW key (pqcKeyStatus) over the NEW KEY text.
    ///         Held 72 h; cancellable with the old key (cancelWithPinnedKey) or by any guardian.
    /// @dev Refused if the new key hash is retired for this account (A->B->A). Never adopted on a timer alone: the
    ///      item exists only if the old key signed it, and execution re-checks pqcKeyStatus == the new key.
    /// @custom:authority QR (old key) + new-key possession
    /// @param account the account.
    /// @param oldPk the old (pinned) 2,592-byte public key.
    /// @param a authorisation by the old key.
    /// @param newKeySig signature by the new key over the NEW KEY POSSESSION text (same nonce and deadline as `a`).
    /// @return heldId the held item.
    function proposeKeyAdoption(address account, bytes calldata oldPk, PQAuth calldata a, bytes calldata newKeySig)
        external
        returns (uint256 heldId);

    /// @notice Cancel any cancellable held item with the PINNED key supplied in calldata (hash-checked), relayed by
    ///         anyone. This is the owner's cancel path while the chain key differs from the pinned one (EQ and QR
    ///         then revert KeyChanged), e.g. to stop a hostile key adoption or a recovery.
    /// @custom:authority QR with the pinned key supplied (CANCEL text)
    /// @param account the account.
    /// @param heldId the item.
    /// @param pinnedPk the 2,592-byte key whose keccak256 equals pinnedKeyHash(account).
    /// @param a authorisation by that key.
    function cancelWithPinnedKey(address account, uint256 heldId, bytes calldata pinnedPk, PQAuth calldata a) external;

    /// @notice Emit KeyChangeDetected if pqcKeyStatus(account) no longer matches the pinned hash. Never reverts on a
    ///         mismatch (a reverting call could not record anything).
    /// @custom:authority ANY
    /// @param account the account.
    /// @return changed true if the keys differ.
    function noteKeyChange(address account) external returns (bool changed);

    /// @notice Freeze set by a guardian through Guardians (72 h; ends the session). Never shortens a longer freeze.
    /// @custom:authority Guardians only (after a G signature and the cooldown check)
    /// @param account the account.
    /// @param until end of the guardian freeze.
    function guardianFreeze(address account, uint64 until) external;

    // ------------------------------------------------------------------ requests (M4)
    /// @notice Ask `payer` for money (no value moves; ClaimDesk stores the request).
    /// @custom:authority E
    /// @param payer who is asked.
    /// @param asset asset.
    /// @param amount amount.
    /// @param memoHash sealed memo hash (bytes32(0) = none).
    /// @return requestId the request id.
    function requestMoney(address payer, AssetId asset, uint256 amount, bytes32 memoHash) external returns (uint256 requestId);

    /// @notice Pay a request addressed to the caller: exactly a send to the requester under the same rules.
    /// @custom:authority E or EQ
    /// @param requestId the request.
    /// @param dest asserted destination class of the requester.
    /// @param a authorisation.
    /// @return heldId 0 if executed now, else the held item.
    function payRequest(uint256 requestId, DestType dest, PQAuth calldata a) external returns (uint256 heldId);

    // ------------------------------------------------------------------ auto-protect agent (M5)
    /// @notice Set the auto-protect agent (an account with its own scoped window). It may only repay from the
    ///         account's own balance, or sell collateral to repay inside the everyday price band. It can never send.
    /// @custom:authority EQ (SET AGENT)
    /// @param agent agent address (address(0) = none).
    /// @param a strong-key authorisation.
    function setAgent(address agent, PQAuth calldata a) external;

    /// @notice Remove the agent (shrinks authority).
    /// @custom:authority msg.sender == account (shrink-only: no session needed; works while frozen)
    function removeAgent() external;

    /// @notice Agent: repay `account`'s debt from `account`'s own balance.
    /// @custom:authority AGENT (msg.sender == agentOf(account)); works while frozen
    /// @param account the protected account.
    /// @param asset debt asset.
    /// @param amount amount.
    /// @return repaid amount repaid.
    function agentRepay(address account, AssetId asset, uint256 amount) external returns (uint256 repaid);

    /// @notice Agent: sell collateral of pool p's X (or buy X with fUSD) inside the everyday band, and repay with the
    ///         proceeds in the same call. Output is never free to leave.
    /// @custom:authority AGENT; everyday price rules; not counted against the owner's swap limits
    /// @param account the protected account.
    /// @param p pool.
    /// @param sellX true = sell X for fUSD and repay fUSD debt; false = sell fUSD for X and repay X debt.
    /// @param amountIn input.
    /// @param minOut minimum output.
    /// @return repaid amount repaid.
    function agentSwapToRepay(address account, PoolId p, bool sellX, uint256 amountIn, uint256 minOut) external returns (uint256 repaid);

    // ------------------------------------------------------------------ views
    /// @notice The exact ASCII text a strong-key signature must cover for this call (KeelRender, App = this).
    /// @dev `call` is the full calldata (selector + arguments) that will be sent; the signature bytes inside its
    ///      PQAuth are ignored by the renderer, so the text is identical before and after signing. The contract
    ///      verifies signatures over render(account, msg.data): text and verified bytes are one function's output.
    ///      Reverts for selectors that take no signature.
    /// @custom:authority ANY (view)
    /// @param account the account the action is for (msg.sender for EQ calls).
    /// @param call full calldata.
    /// @return text the bytes to sign.
    function render(address account, bytes calldata call) external view returns (bytes memory text);

    /// @notice Whether open() was called and the account is not closed.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return opened true if usable.
    function isOpen(address account) external view returns (bool opened);

    /// @notice The pinned strong-key hash (bytes32(0) if not open).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return pkHash keccak256 of the pinned public key.
    function pinnedKeyHash(address account) external view returns (bytes32 pkHash);

    /// @notice Last block of the current session (0 = none).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return untilBlock session end.
    function sessionUntil(address account) external view returns (uint64 untilBlock);

    /// @notice Frozen until this time (0 = not frozen; type(uint64).max = until unfrozen).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return until freeze end.
    function frozenUntil(address account) external view returns (uint64 until);

    /// @notice Whether a nonce was used or invalidated.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param nonce the nonce.
    /// @return used true if consumed.
    function nonceUsed(address account, uint256 nonce) external view returns (bool used);

    /// @notice The auto-protect agent of an account (address(0) = none).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return agent the agent.
    function agentOf(address account) external view returns (address agent);
}
