// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetId} from "./interfaces/KeelTypes.sol";
import {IClaimDesk} from "./interfaces/IClaimDesk.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {IKeelAccounts} from "./interfaces/IKeelAccounts.sol";
import {Unauthorized, BadClaim, NoCommit, BadAmount, BadDestination, Reentrancy} from "./interfaces/KeelErrors.sol";

/// @title ClaimDesk
/// @notice Holds money in transit: claimables (recipient collects, sender cancels, expires back after 30 days),
///         pay links (commit-then-reveal, so a mempool watcher cannot steal the reveal) and money requests.
///         Value waits as supply shares held by this contract in KeelLedger, so it keeps earning; whoever finally
///         receives the shares (or their token value) receives the interest.
/// @dev Claim states: 0 none, 1 open, 2 claimed, 3 cancelled, 4 returned. State is written before every external call.
///      Timing: a claim is live while block.timestamp < expiresAt; expire() works from block.timestamp >= expiresAt.
///      Exactly one of {claim/reveal, expire} is possible at any instant. Sender cancel works while open.
contract ClaimDesk is IClaimDesk {
    uint64 public constant CLAIM_LIFETIME = 30 days;

    struct Claim {
        address from;
        uint64 expiresAt;
        uint8 state;
        AssetId asset;
        address to; // address(0) for links
        bytes32 secretHash; // links only
        uint256 shares;
        uint256 amount; // nominal at creation; delivered value once settled
    }

    struct Request {
        address requester;
        address payer;
        AssetId asset;
        bool paid;
        uint256 amount;
    }

    /// @notice The ledger that holds the shares.
    IKeelLedger public immutable ledger;
    /// @notice KeelAccounts, the only module that creates, cancels and settles.
    address public immutable accounts;

    uint256 public claimCount;
    uint256 public requestCount;
    mapping(uint256 => Claim) private _claims;
    mapping(uint256 => Request) private _requests;
    /// @notice commitment => block number of its first recording (0 = none).
    mapping(bytes32 => uint64) public commitBlock;

    /// @param ledger_ KeelLedger.
    /// @param accounts_ KeelAccounts (its address must be known at deployment).
    constructor(address ledger_, address accounts_) {
        ledger = IKeelLedger(ledger_);
        accounts = accounts_;
    }

    modifier onlyAccounts() {
        if (msg.sender != accounts) revert Unauthorized();
        _;
    }

    modifier noReentry() {
        if (ledger.inTokenCall()) revert Reentrancy();
        _;
    }

    // ------------------------------------------------------------------ KeelAccounts only

    /// @inheritdoc IClaimDesk
    /// @custom:authority KeelAccounts only
    function createClaimable(address from, address to, AssetId asset, uint256 shares, uint256 amount)
        external
        onlyAccounts
        noReentry
        returns (uint256 id)
    {
        if (to == address(0)) revert BadDestination();
        id = _create(from, to, asset, shares, amount, bytes32(0));
        emit ClaimableCreated(id, from, to, asset, amount, _claims[id].expiresAt);
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority KeelAccounts only
    function createLink(address from, AssetId asset, uint256 shares, uint256 amount, bytes32 secretHash)
        external
        onlyAccounts
        noReentry
        returns (uint256 id)
    {
        if (secretHash == bytes32(0)) revert BadClaim();
        id = _create(from, address(0), asset, shares, amount, secretHash);
        emit LinkCreated(id, from, asset, amount, secretHash, _claims[id].expiresAt);
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority KeelAccounts only (msg.sender of KeelAccounts.cancelClaimable == from)
    function cancelBySender(address from, uint256 id) external onlyAccounts noReentry {
        Claim storage c = _claims[id];
        if (c.state != 1 || c.from != from) revert BadClaim();
        c.state = 3;
        uint256 shares = c.shares;
        c.amount = ledger.toAmount(c.asset, shares);
        ledger.moveShares(c.asset, address(this), from, shares);
        emit ClaimCancelled(id);
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority KeelAccounts only
    function createRequest(address requester, address payer, AssetId asset, uint256 amount, bytes32 memoHash)
        external
        onlyAccounts
        returns (uint256 id)
    {
        if (amount == 0) revert BadAmount();
        if (payer == address(0) || requester == address(0)) revert BadDestination();
        id = ++requestCount;
        _requests[id] = Request(requester, payer, asset, false, amount);
        emit RequestCreated(id, requester, payer, asset, amount, memoHash);
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority KeelAccounts only
    function settleRequest(address payer, uint256 id, uint256 heldId)
        external
        onlyAccounts
        returns (address requester, AssetId asset, uint256 amount)
    {
        Request storage r = _requests[id];
        if (r.requester == address(0) || r.paid || r.payer != payer) revert BadClaim();
        r.paid = true;
        emit RequestPaid(id, heldId);
        return (r.requester, r.asset, r.amount);
    }

    // ------------------------------------------------------------------ recipients and anyone

    /// @inheritdoc IClaimDesk
    /// @custom:authority msg.sender == recipient
    function claim(uint256 id) external noReentry {
        Claim storage c = _claims[id];
        if (c.state != 1 || c.to == address(0) || c.to != msg.sender || block.timestamp >= c.expiresAt) revert BadClaim();
        _deliver(id, c, msg.sender);
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority ANY
    function commit(bytes32 commitment) external {
        // The first recording wins, so nobody can refresh a commitment to make an honest reveal "too young".
        if (commitBlock[commitment] == 0) {
            commitBlock[commitment] = uint64(block.number);
            emit LinkCommitted(commitment, uint64(block.number));
        }
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority ANY (delivery is fixed to `claimer` by the commitment)
    function reveal(uint256 id, bytes32 secret, address claimer) external noReentry {
        uint64 cb = commitBlock[keccak256(abi.encode(id, secret, claimer))];
        if (cb == 0 || cb >= block.number) revert NoCommit();
        Claim storage c = _claims[id];
        if (c.state != 1 || c.to != address(0) || claimer == address(0) || block.timestamp >= c.expiresAt) revert BadClaim();
        if (keccak256(abi.encodePacked(secret)) != c.secretHash) revert BadClaim();
        _deliver(id, c, claimer);
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority ANY (after 30 days)
    function expire(uint256 id) external noReentry {
        Claim storage c = _claims[id];
        if (c.state != 1 || block.timestamp < c.expiresAt) revert BadClaim();
        c.state = 4;
        uint256 shares = c.shares;
        c.amount = ledger.toAmount(c.asset, shares);
        ledger.moveShares(c.asset, address(this), c.from, shares);
        emit ClaimReturned(id);
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IClaimDesk
    /// @custom:authority ANY (view)
    function claimOf(uint256 id)
        external
        view
        returns (address from, address to, AssetId asset, uint256 amount, uint64 expiresAt, uint8 state)
    {
        Claim storage c = _claims[id];
        amount = c.state == 1 ? ledger.toAmount(c.asset, c.shares) : c.amount;
        return (c.from, c.to, c.asset, amount, c.expiresAt, c.state);
    }

    /// @inheritdoc IClaimDesk
    /// @custom:authority ANY (view)
    function requestOf(uint256 id)
        external
        view
        returns (address requester, address payer, AssetId asset, uint256 amount, bool paid)
    {
        Request storage r = _requests[id];
        return (r.requester, r.payer, r.asset, r.amount, r.paid);
    }

    // ------------------------------------------------------------------ internals

    function _create(address from, address to, AssetId asset, uint256 shares, uint256 amount, bytes32 secretHash)
        private
        returns (uint256 id)
    {
        if (shares == 0 || amount == 0) revert BadAmount();
        // Minimum 1 fUSD-equivalent (D46). Only fUSD (asset 0) can be valued here; other assets are valued by
        // KeelAccounts before it calls us.
        if (AssetId.unwrap(asset) == 0) {
            (, , uint8 dec) = ledger.assetInfo(asset);
            if (amount < 10 ** uint256(dec)) revert BadAmount();
        }
        id = ++claimCount;
        _claims[id] = Claim(from, uint64(block.timestamp) + CLAIM_LIFETIME, 1, asset, to, secretHash, shares, amount);
    }

    function _deliver(uint256 id, Claim storage c, address to) private {
        c.state = 2;
        AssetId asset = c.asset;
        uint256 shares = c.shares;
        bool asShares = IKeelAccounts(accounts).isOpen(to);
        uint256 out;
        if (asShares) {
            out = ledger.toAmount(asset, shares);
            ledger.moveShares(asset, address(this), to, shares);
        } else {
            out = ledger.withdrawSharesTo(asset, address(this), to, shares);
        }
        c.amount = out;
        emit Claimed(id, to, asShares, out);
    }
}
