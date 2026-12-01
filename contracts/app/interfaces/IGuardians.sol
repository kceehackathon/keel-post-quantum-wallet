// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PQAuth} from "./KeelTypes.sol";
import {IPQCRefs} from "./IPQCRefs.sol";

/// @title IGuardians
/// @notice Guardian sets and every guardian-signed path: freeze (72 h, once per 30 days each), cancel held items,
///         k-of-n recovery to a fresh account (7 days), the lost-wallet-key path (owner strong key + 1 guardian,
///         72 h; owner alone with no guardians, 14 days), k-of-n adoption of a changed chain key (7 days).
///         Guardians can never veto or delay an owner's transfer and never move funds themselves (findings K11,
///         H3): every recovery is a held item the owner can cancel.
/// @dev Owns: guardian sets per account (addresses + pinned key hashes + k), approval bitmaps per (account, round),
///      per-guardian bitmap nonces, freeze cooldowns. A guardian signature is checked like QR: deadline
///      (<= now + MAX_DEADLINE_AHEAD_SLOW), the guardian's nonce, pk = pqcKeyStatus(guardian) with keccak256(pk) ==
///      the hash pinned when the set was applied, pqcVerify over KeelRender.render(address(this), account,
///      msg.data). Text tags: GUARDIAN FREEZE, GUARDIAN CANCEL, GUARDIAN RECOVERY, GUARDIAN LOST KEY,
///      GUARDIAN ADOPT KEY, LOST KEY RECOVERY (owner). Rounds: each account has a recovery round counter that
///      increments when a recovery-type item executes or is cancelled, so stale approvals never count.
interface IGuardians is IPQCRefs {
    /// @notice A guardian set was applied (after its 72 h hold).
    event GuardianSetChanged(address indexed account, address[] guardians, uint8 k);
    /// @notice A guardian froze the account.
    event GuardianFroze(address indexed account, address indexed guardian, uint64 until);
    /// @notice A recovery-type approval was recorded.
    event RecoveryApproved(address indexed account, uint8 kind, uint64 round, address indexed guardian, uint8 approvals);
    /// @notice A recovery-type item was queued in KeelPolicy.
    event RecoveryStarted(address indexed account, uint8 kind, uint64 round, address newAccount, bytes32 newKeyHash, uint256 heldId);

    // ------------------------------------------------------------------ KeelAccounts only
    /// @notice Apply a guardian set whose SET_GUARDIANS item matured; pins each guardian's current key hash.
    /// @custom:authority KeelAccounts only (from execute)
    /// @param account the account.
    /// @param guardians the set (empty with k = 0 removes all).
    /// @param k threshold.
    function applySet(address account, address[] calldata guardians, uint8 k) external;

    /// @notice Validate a proposed set without applying it (bounds, duplicates, registered keys with possession).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param guardians the set.
    /// @param k threshold.
    function validateSet(address account, address[] calldata guardians, uint8 k) external view;

    /// @notice Increment the recovery round after a recovery-type item executed or was cancelled.
    /// @custom:authority KeelAccounts or KeelPolicy only
    /// @param account the account.
    function bumpRound(address account) external;

    // ------------------------------------------------------------------ guardian-signed (relayable by anyone)
    /// @notice Guardian freeze: 72 h, once per 30 days per guardian. Calls KeelAccounts.guardianFreeze.
    /// @custom:authority G
    /// @param account the protected account.
    /// @param guardian the signing guardian.
    /// @param a the guardian's authorisation (GUARDIAN FREEZE).
    function guardianFreeze(address account, address guardian, PQAuth calldata a) external;

    /// @notice Guardian cancel of a held item. Any single guardian cancels every kind except SET_GUARDIANS, which
    ///         needs k of the existing guardians (approvals accumulate per item).
    /// @custom:authority G
    /// @param account the account.
    /// @param heldId the item.
    /// @param guardian the signing guardian.
    /// @param a the guardian's authorisation (GUARDIAN CANCEL).
    function guardianCancel(address account, uint256 heldId, address guardian, PQAuth calldata a) external;

    /// @notice Approve moving the whole position of `account` to fresh `newAccount` (k-of-n, then 7 days).
    /// @dev newAccount: registered key with possession proven, not open, no position, key not retired.
    /// @custom:authority G
    /// @param account the account.
    /// @param newAccount recovery target.
    /// @param round the account's current recovery round (in the signed text).
    /// @param guardian the signing guardian.
    /// @param a the guardian's authorisation (GUARDIAN RECOVERY).
    function approveRecovery(address account, address newAccount, uint64 round, address guardian, PQAuth calldata a) external;

    /// @notice Owner, who lost the wallet key, asks to move to fresh `newAccount` with the strong key (relayed).
    ///         With guardians set it waits for one approveLostKey (then 72 h); with none it is queued now (14 days).
    /// @custom:authority QR (owner's pinned strong key via pqcKeyStatus; LOST KEY RECOVERY)
    /// @param account the account.
    /// @param newAccount target.
    /// @param round the current recovery round.
    /// @param a owner's authorisation.
    function startLostKey(address account, address newAccount, uint64 round, PQAuth calldata a) external;

    /// @notice One guardian confirms the owner's lost-key request (queues the 72 h item).
    /// @custom:authority G
    /// @param account the account.
    /// @param newAccount target (must equal the owner's request).
    /// @param round the current recovery round.
    /// @param guardian the signing guardian.
    /// @param a the guardian's authorisation (GUARDIAN LOST KEY).
    function approveLostKey(address account, address newAccount, uint64 round, address guardian, PQAuth calldata a) external;

    /// @notice Approve adopting the account's changed chain key (k-of-n, then 7 days). The new key is
    ///         pqcKeyStatus(account) at approval and at execution; refused if retired.
    /// @custom:authority G
    /// @param account the account.
    /// @param newKeyHash keccak256 of the new chain key (in the signed text).
    /// @param round the current recovery round.
    /// @param guardian the signing guardian.
    /// @param a the guardian's authorisation (GUARDIAN ADOPT KEY).
    function approveKeyAdoption(address account, bytes32 newKeyHash, uint64 round, address guardian, PQAuth calldata a) external;

    // ------------------------------------------------------------------ views
    /// @notice The guardian set.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return guardians addresses.
    /// @return k threshold.
    function guardiansOf(address account) external view returns (address[] memory guardians, uint8 k);

    /// @notice Whether `guardian` is a current guardian of `account`.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param guardian candidate.
    /// @return yes true if so.
    function isGuardian(address account, address guardian) external view returns (bool yes);

    /// @notice Current recovery round.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return round the round.
    function roundOf(address account) external view returns (uint64 round);

    /// @notice Whether a guardian nonce was used.
    /// @custom:authority ANY (view)
    /// @param guardian guardian.
    /// @param nonce nonce.
    /// @return used true if consumed.
    function guardianNonceUsed(address guardian, uint256 nonce) external view returns (bool used);

    /// @notice The guardian text for a call (KeelRender with App = this contract).
    /// @custom:authority ANY (view)
    /// @param account the protected account.
    /// @param call full calldata.
    /// @return text the bytes to sign.
    function render(address account, bytes calldata call) external view returns (bytes memory text);
}
