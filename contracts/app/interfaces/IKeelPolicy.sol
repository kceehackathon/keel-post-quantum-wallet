// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId, DestType, Authority, Limits, Allowances, HeldKind, HeldItem, PayeeInfo} from "./KeelTypes.sol";

/// @title IKeelPolicy
/// @notice Per-account policy store: limits and rolling buckets, saved payees and their ramp, the held queue, the
///         recovery-sheet tip and safe account, the wallet-key cancel quota, and the account flags (liquidator mode,
///         auto-repay, agent). Holds no tokens. Its ledger "holder" address (address(this)) owns escrowed shares of
///         held outflows. Every mutator is callable only by KeelAccounts unless stated; Guardians may queue and
///         cancel recovery-type items.
/// @dev Buckets (ARCHITECTURE section 6.3): ids 1 eNew, 2 ePayee, 3 eSwap, 4 eLoss, 5 eBorrow (a stock, not a
///      bucket), 6 qStranger, 7 payeeRamp (per payee), 8 total. A "day" limit is enforced over 25 hourly buckets and
///      a "30 days" limit over 31 daily buckets, so no sliding 24 h (30 d) window ever exceeds the limit.
interface IKeelPolicy {
    /// @notice An item was queued. `content` is the exact byte string execute() must be given.
    event Held(uint256 indexed heldId, address indexed account, HeldKind kind, uint64 readyAt, uint64 expiresAt, bytes content);
    /// @notice A held item was executed.
    event HeldExecuted(uint256 indexed heldId, address indexed account, HeldKind kind);
    /// @notice A held item was cancelled.
    event HeldCancelled(uint256 indexed heldId, address indexed account, Authority by);
    /// @notice A payee became saved (pending until activeAt).
    event PayeeSaved(address indexed account, address indexed payee, uint64 activeAt, bytes32 sealedLabelRef);
    /// @notice A payee was removed.
    event PayeeRemoved(address indexed account, address indexed payee);
    /// @notice Limits changed (applied now).
    event LimitsChanged(address indexed account, Limits limits);
    /// @notice Safe account and sheet tip changed (applied now).
    event SafeAccountSet(address indexed account, address safeAccount, bytes32 sheetTip);

    // ------------------------------------------------------------------ accounting of value leaving an account
    /// @notice Check and record an outflow. Reverts LimitExceeded(which) if it does not fit.
    /// @dev E: SAVED_PAYEE -> ePayee + total; NEW -> eNew + total. EQ: SAVED_PAYEE -> payee ramp (if in ramp) +
    ///      total; NEW -> qStranger + total if `allowHold` is false, else returns hold = true when qStranger would be
    ///      exceeded (total is still checked and recorded). Withdrawals to unsaved destinations by E are refused
    ///      before this call (OutsideNeedsPayee).
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param to destination (used for the payee check and the ramp).
    /// @param valueUsd value in fUSD base units (rounded up by the caller).
    /// @param dest asserted destination class (verified here against the payee list).
    /// @param by E or EQ.
    /// @param allowHold true for sends/withdrawals that may be held instead of refused.
    /// @return hold true if the outflow must be queued (then the qStranger bucket is not charged).
    function recordOutflow(address account, address to, uint256 valueUsd, DestType dest, Authority by, bool allowHold)
        external
        returns (bool hold);

    /// @notice Record wallet-key swap or liquidity notional and anchor loss (E), or strong-key anchor loss (EQ, into
    ///         qStranger). Reverts LimitExceeded if it does not fit.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param notionalUsd notional in fUSD (E only; ignored for EQ).
    /// @param anchorLossUsd anchor-measured loss in fUSD.
    /// @param by E or EQ.
    function recordSwap(address account, uint256 notionalUsd, uint256 anchorLossUsd, Authority by) external;

    /// @notice Change the stock of wallet-key-originated debt (fUSD value at borrow time). Increases revert
    ///         LimitExceeded(5) above eBorrowMax; decreases floor at zero (repays reduce it first).
    /// @custom:authority KeelAccounts and KeelCredit only
    /// @param account the account.
    /// @param increaseUsd amount to add (E borrow).
    /// @param decreaseUsd amount to remove (repay, liquidation).
    function adjustEDebt(address account, uint256 increaseUsd, uint256 decreaseUsd) external;

    /// @notice Use one of the wallet key's 3 cancels per rolling 30 days (CancelQuotaUsed otherwise).
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    function useECancel(address account) external;

    // ------------------------------------------------------------------ payees
    /// @notice Record a pending payee (activeAt = now + 24 h) and queue its activation item.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param payee payee address.
    /// @param sealedLabelRef label hash.
    /// @return heldId the activation item.
    function queuePayee(address account, address payee, bytes32 sealedLabelRef) external returns (uint256 heldId);

    /// @notice Remove a payee (pending or active); a pending activation item is cancelled.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param payee payee address.
    function removePayee(address account, address payee) external;

    // ------------------------------------------------------------------ limits
    /// @notice Lower limits now (every field <= current) or queue a raise (48 h).
    /// @custom:authority KeelAccounts only (KeelAccounts decides E vs EQ)
    /// @param account the account.
    /// @param l new limits; every field <= its hard maximum.
    /// @param raise true if any field increases (caller verified EQ).
    /// @return heldId 0 if applied now.
    function setLimits(address account, Limits calldata l, bool raise) external returns (uint256 heldId);

    // ------------------------------------------------------------------ held queue
    /// @notice Queue an item with fixed content. Emits Held with the content.
    /// @custom:authority KeelAccounts or Guardians only
    /// @param account the account.
    /// @param kind item kind (fixes the delay and who may cancel).
    /// @param content abi-encoded arguments; the hash is stored.
    /// @param delay seconds until ready.
    /// @return heldId the new id (sequential, starting at 1).
    function queue(address account, HeldKind kind, bytes calldata content, uint64 delay) external returns (uint256 heldId);

    /// @notice Record the escrow of a held outflow (KeelAccounts has moved `shares` of `asset` from the account to
    ///         escrowHolder() in KeelLedger in the same transaction). Cancel returns them; execute delivers them.
    /// @custom:authority KeelAccounts only
    /// @param heldId the item (kind SEND or WITHDRAW).
    /// @param asset the asset.
    /// @param shares supply shares escrowed.
    function setEscrow(uint256 heldId, AssetId asset, uint256 shares) external;

    /// @notice Mark an item executed after checking state, readiness, expiry and content hash; returns the item.
    ///         The caller (KeelAccounts.execute) performs the effects in the same transaction.
    /// @custom:authority KeelAccounts only
    /// @param heldId the item.
    /// @param content the content bytes.
    /// @return item the item before execution.
    function consume(uint256 heldId, bytes calldata content) external returns (HeldItem memory item);

    /// @notice Cancel a pending item. The caller has already checked that `by` may cancel this kind. Escrowed shares
    ///         of a held outflow are moved back to the account here (KeelPolicy is a KeelLedger module for that).
    /// @custom:authority KeelAccounts or Guardians only
    /// @param heldId the item.
    /// @param by who cancelled (for the event).
    /// @return item the item before cancellation.
    function cancel(uint256 heldId, Authority by) external returns (HeldItem memory item);

    // ------------------------------------------------------------------ recovery sheet and safe account
    /// @notice Set or queue a new safe account and sheet tip: instant when none is set, else a SET_SAFE item (14 d).
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param safeAccount new safe account.
    /// @param sheetTip new tip.
    /// @return heldId 0 if applied now.
    function setSafe(address account, address safeAccount, bytes32 sheetTip) external returns (uint256 heldId);

    /// @notice Consume one sheet preimage: checks the hash against the tip and the uses left, then advances the tip.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param preimage the preimage.
    /// @return safeAccount the committed safe account.
    function consumeSheet(address account, bytes32 preimage) external returns (address safeAccount);

    /// @notice On a sheet move: clear the old account's payees and agent and void its pending raises (its limits are
    ///         kept, never reset). Pending outflow items of `from` are cancelled and their escrow returned to `from`
    ///         before the balances move. Nothing of the destination is written.
    /// @custom:authority KeelAccounts only
    /// @param from old account.
    function clearOnMove(address from) external;

    // ------------------------------------------------------------------ flags
    /// @notice Set auto-repay of box deposits.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param on setting.
    function setAutoRepay(address account, bool on) external;

    /// @notice Set the auto-protect agent.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param agent agent (address(0) = none).
    function setAgent(address account, address agent) external;

    // ------------------------------------------------------------------ views
    /// @notice Current limits (defaults until changed).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return l the limits.
    function limitsOf(address account) external view returns (Limits memory l);

    /// @notice Remaining allowances right now.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return al the allowances.
    function allowancesOf(address account) external view returns (Allowances memory al);

    /// @notice Payee record.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param payee payee address.
    /// @return info the record (activeAt 0 = not saved).
    function payeeOf(address account, address payee) external view returns (PayeeInfo memory info);

    /// @notice Whether `payee` is an active saved payee right now.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param payee payee address.
    /// @return active true if usable.
    function isActivePayee(address account, address payee) external view returns (bool active);

    /// @notice A held item.
    /// @custom:authority ANY (view)
    /// @param heldId the id.
    /// @return item the record.
    function heldItem(uint256 heldId) external view returns (HeldItem memory item);

    /// @notice Safe account, sheet tip and uses left.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return safeAccount safe account.
    /// @return sheetTip current tip.
    /// @return usesLeft uses left (0..8).
    function sheetOf(address account) external view returns (address safeAccount, bytes32 sheetTip, uint8 usesLeft);

    /// @notice Account flags.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return autoRepay auto-repay.
    /// @return agent agent address.
    function flagsOf(address account) external view returns (bool autoRepay, address agent);

    /// @notice Wallet-key-originated debt stock (fUSD at borrow time).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return eDebtUsd the stock.
    function eDebtOf(address account) external view returns (uint256 eDebtUsd);

    /// @notice Escrow holder address in KeelLedger (address(this)).
    /// @custom:authority ANY (view)
    /// @return holder the escrow holder.
    function escrowHolder() external view returns (address holder);

    /// @notice Asset and shares escrowed for a held outflow (0 if none).
    /// @custom:authority ANY (view)
    /// @param heldId the item.
    /// @return asset the asset.
    /// @return shares supply shares in escrow.
    function escrowOf(uint256 heldId) external view returns (AssetId asset, uint256 shares);
}
