// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId} from "./KeelTypes.sol";

/// @title IClaimDesk
/// @notice Claimable sends to addresses that have no Keel account, pay links (commit-reveal), and money requests.
///         Owns: claim records; value waits as supply shares held by address(this) in KeelLedger (it keeps
///         earning; interest goes to whoever finally receives it).
/// @dev Creation and sender-cancel only through KeelAccounts (which applied the destination rules). Claim only by
///      the named recipient (msg.sender == to), so the sender can cancel a mistaken claimable (P9). Returns after
///      30 days by anyone. A link is claimed by commit(keccak256(linkId, secret, claimer)) in an earlier block,
///      then reveal(linkId, secret, claimer): first valid reveal wins; a watcher who learns the secret from a
///      reveal is always one block too late to commit.
interface IClaimDesk {
    /// @notice A claimable was created.
    event ClaimableCreated(uint256 indexed id, address indexed from, address indexed to, AssetId asset, uint256 amount, uint64 expiresAt);
    /// @notice A pay link was created.
    event LinkCreated(uint256 indexed id, address indexed from, AssetId asset, uint256 amount, bytes32 secretHash, uint64 expiresAt);
    /// @notice A link commit was recorded.
    event LinkCommitted(bytes32 indexed commitment, uint64 blockNumber);
    /// @notice A claimable or link was delivered (as shares to a Keel account, or as tokens).
    event Claimed(uint256 indexed id, address indexed to, bool asShares, uint256 amount);
    /// @notice The sender cancelled.
    event ClaimCancelled(uint256 indexed id);
    /// @notice The claim expired and returned to the sender.
    event ClaimReturned(uint256 indexed id);
    /// @notice A money request was created.
    event RequestCreated(uint256 indexed id, address indexed requester, address indexed payer, AssetId asset, uint256 amount, bytes32 memoHash);
    /// @notice A money request was paid (or the held payment queued).
    event RequestPaid(uint256 indexed id, uint256 heldId);

    // ------------------------------------------------------------------ KeelAccounts only
    /// @notice Create a claimable; KeelAccounts moved the value to this desk's holder in KeelLedger first.
    /// @custom:authority KeelAccounts only
    /// @param from sender account.
    /// @param to recipient address.
    /// @param asset asset.
    /// @param shares supply shares now held for it.
    /// @param amount nominal amount (for display).
    /// @return id claim id.
    function createClaimable(address from, address to, AssetId asset, uint256 shares, uint256 amount) external returns (uint256 id);

    /// @notice Create a pay link; value moved first as above.
    /// @custom:authority KeelAccounts only
    /// @param from sender account.
    /// @param asset asset.
    /// @param shares shares.
    /// @param amount nominal amount.
    /// @param secretHash keccak256(secret).
    /// @return id link id (same id space as claimables).
    function createLink(address from, AssetId asset, uint256 shares, uint256 amount, bytes32 secretHash) external returns (uint256 id);

    /// @notice Sender cancels an unclaimed claimable or link; shares return to the sender.
    /// @custom:authority KeelAccounts only (msg.sender of KeelAccounts.cancelClaimable == from)
    /// @param from the sender.
    /// @param id claim id.
    function cancelBySender(address from, uint256 id) external;

    /// @notice Store a money request.
    /// @custom:authority KeelAccounts only
    /// @param requester the account asking.
    /// @param payer the address asked.
    /// @param asset asset.
    /// @param amount amount.
    /// @param memoHash sealed memo hash.
    /// @return id request id.
    function createRequest(address requester, address payer, AssetId asset, uint256 amount, bytes32 memoHash) external returns (uint256 id);

    /// @notice Mark a request paid; returns what KeelAccounts must send.
    /// @custom:authority KeelAccounts only
    /// @param payer msg.sender of payRequest (must equal the request's payer).
    /// @param id request id.
    /// @param heldId the held id if the payment was queued (0 otherwise).
    /// @return requester the destination.
    /// @return asset asset.
    /// @return amount amount.
    function settleRequest(address payer, uint256 id, uint256 heldId) external returns (address requester, AssetId asset, uint256 amount);

    // ------------------------------------------------------------------ recipients and anyone
    /// @notice Recipient claims: shares to its Keel account if open, else tokens to its address.
    /// @custom:authority msg.sender == recipient
    /// @param id claim id.
    function claim(uint256 id) external;

    /// @notice Record a link commitment keccak256(abi.encode(linkId, secret, claimer)).
    /// @custom:authority ANY
    /// @param commitment the commitment.
    function commit(bytes32 commitment) external;

    /// @notice Reveal a link secret for `claimer`; needs a commitment from an earlier block; delivers to `claimer`.
    /// @custom:authority ANY (delivery is fixed to `claimer` by the commitment)
    /// @param id link id.
    /// @param secret the secret.
    /// @param claimer recipient.
    function reveal(uint256 id, bytes32 secret, address claimer) external;

    /// @notice Return an expired claimable or link to its sender.
    /// @custom:authority ANY (after 30 days)
    /// @param id claim id.
    function expire(uint256 id) external;

    // ------------------------------------------------------------------ views
    /// @notice A claim record.
    /// @custom:authority ANY (view)
    /// @param id claim id.
    /// @return from sender.
    /// @return to recipient (address(0) for links).
    /// @return asset asset.
    /// @return amount current value of the held shares.
    /// @return expiresAt expiry.
    /// @return state 0 none, 1 open, 2 claimed, 3 cancelled, 4 returned.
    function claimOf(uint256 id)
        external
        view
        returns (address from, address to, AssetId asset, uint256 amount, uint64 expiresAt, uint8 state);

    /// @notice A request record.
    /// @custom:authority ANY (view)
    /// @param id request id.
    /// @return requester requester.
    /// @return payer payer.
    /// @return asset asset.
    /// @return amount amount.
    /// @return paid whether paid.
    function requestOf(uint256 id) external view returns (address requester, address payer, AssetId asset, uint256 amount, bool paid);
}
