// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QorePQC} from "./QorePQC.sol";
import {Tickets} from "./Tickets.sol";

/// @notice One call executed by an approved proposal.
struct QCall {
    address target;
    uint256 value;
    bytes data;
}

/// @title Quorum
/// @notice k-of-n treasury quorum without threshold ML-DSA.
/// @dev Each approval = one ML-DSA-87 signature over (quorum, proposal id, content hash)  [content binding, view-independent]
///      + the member's hash ticket for that proposal id                                    [second family, index binding].
///      Forging an approval needs a break of ML-DSA (or pqcVerify) AND a keccak preimage, or theft of both member secrets.
///      Signed messages (abi.encodePacked, as in the prototype; these differ from {PqMessage}):
///        propose: "QDAY/QPROP/v1" || chainid || quorum || u64 p || contentHash
///        approve: "QDAY/QAPP/v1"  || chainid || quorum || u64 p || contentHash
///        cancel:  "QDAY/QCAN/v1"  || chainid || quorum || u64 p || contentHash
///      Proposal states: 1 pending, 2 executed, 3 cancelled.
contract Quorum {
    /// @notice A quorum member: hash of its ML-DSA-87 key and its ticket tree.
    struct Member {
        bytes32 pkHash;
        bytes32 ticketRoot;
        bytes16 treeId;
    }

    /// @notice Proposal record. approvals and cancels are bitmaps over member indices.
    struct Prop {
        bytes32 contentHash;
        uint64 eta;
        uint32 approvals;
        uint32 cancels;
        uint8 state;
        uint8 postponed;
    }

    /// @notice Input of {approve}.
    struct ApprovalIn {
        uint64 p;
        uint8 m;
        bytes pk;
        bytes sig;
        bytes32 x;
        bytes path;
    }

    /// @notice Delay between a proposal (or its single postponement) and the earliest execution.
    uint256 public constant DELAY = 24 hours;
    /// @notice Members by index.
    Member[] public members;
    /// @notice Approvals required to execute.
    uint8 public immutable k;
    /// @notice Number of proposals created so far (next proposal id).
    uint64 public propCount;
    /// @notice Proposals by id.
    mapping(uint256 => Prop) public props;
    bool private _entered;

    /// @notice A proposal was created.
    event Proposed(uint64 indexed p, bytes32 contentHash, uint64 eta);
    /// @notice A member approved a proposal.
    event Approved(uint64 indexed p, uint8 member);
    /// @notice A proposal was executed.
    event Executed(uint64 indexed p);
    /// @notice A proposal was cancelled by a blocking minority.
    event Cancelled(uint64 indexed p);

    /// @notice Member index out of range.
    error BadMember();
    /// @notice Supplied key does not hash to the member's pkHash.
    error BadKey();
    /// @notice ML-DSA signature did not verify.
    error BadSig();
    /// @notice Ticket does not open to the member's ticket root at this proposal's index.
    error BadTicket();
    /// @notice Proposal is not in the pending state.
    error NotPending();
    /// @notice This member already approved / cancelled.
    error Already();
    /// @notice Delay not over, content mismatch, or fewer than k approvals.
    error NotReady();
    /// @notice A call inside the executed proposal failed or targeted the quorum itself.
    error CallFailed(uint256 i);
    /// @notice Reentrant execute.
    error Reentrant();
    /// @notice Threshold k must satisfy 1 <= k <= number of members.
    error InvalidThreshold();
    /// @notice At most 32 members (bitmaps are uint32).
    error TooManyMembers();
    /// @notice Two members share a key hash, or a key hash is zero.
    error DuplicateMember();

    /// @param ms members; key hashes must be non-zero and pairwise distinct.
    /// @param k_ approvals required, 1 <= k_ <= ms.length <= 32.
    constructor(Member[] memory ms, uint8 k_) {
        if (ms.length > 32) revert TooManyMembers();
        if (k_ == 0 || k_ > ms.length) revert InvalidThreshold();
        for (uint256 i; i < ms.length; ++i) {
            if (ms[i].pkHash == bytes32(0)) revert DuplicateMember();
            for (uint256 j; j < i; ++j) {
                if (ms[j].pkHash == ms[i].pkHash) revert DuplicateMember();
            }
            members.push(ms[i]);
        }
        k = k_;
    }

    /// @notice Accept native currency.
    receive() external payable {}

    function _verify(uint8 m, bytes calldata pk, bytes calldata sig, bytes memory msg_) private view {
        if (m >= members.length) revert BadMember();
        if (keccak256(pk) != members[m].pkHash) revert BadKey();
        if (!QorePQC.verify(pk, sig, msg_)) revert BadSig();
    }

    /// @notice Create a proposal. Any member may propose; the content is fixed by the member's signature.
    /// @param content abi.encode(QCall[]) to be executed.
    /// @param m proposing member index.
    /// @param pk the member's 2,592-byte ML-DSA-87 public key.
    /// @param sig ML-DSA-87 signature over the propose message for id p = propCount.
    /// @return p the new proposal id.
    function propose(bytes calldata content, uint8 m, bytes calldata pk, bytes calldata sig) external returns (uint64 p) {
        p = propCount;
        bytes32 ch = keccak256(content);
        _verify(m, pk, sig, abi.encodePacked("QDAY/QPROP/v1", block.chainid, address(this), p, ch));
        props[p] = Prop(ch, uint64(block.timestamp + DELAY), 0, 0, 1, 0);
        propCount = p + 1;
        emit Proposed(p, ch, uint64(block.timestamp + DELAY));
    }

    /// @notice Approve a pending proposal with an ML-DSA signature plus the member's ticket for index 2p.
    /// @param a approval data: proposal id, member index, key, signature, ticket x and its Merkle path.
    function approve(ApprovalIn calldata a) external {
        Prop storage pr = props[a.p];
        if (pr.state != 1) revert NotPending();
        if (pr.approvals & (uint32(1) << a.m) != 0) revert Already();
        _verify(a.m, a.pk, a.sig, _appMsg(a.p, pr.contentHash));
        _ticket(a.m, a.p, a.x, a.path);
        pr.approvals |= uint32(1) << a.m;
        emit Approved(a.p, a.m);
    }

    function _appMsg(uint64 p, bytes32 ch) private view returns (bytes memory) {
        return abi.encodePacked("QDAY/QAPP/v1", block.chainid, address(this), p, ch);
    }

    function _ticket(uint8 m, uint64 p, bytes32 x, bytes calldata path) private view {
        Member storage mem = members[m];
        if (Tickets.rootOf(mem.treeId, 2 * p, x, path) != mem.ticketRoot) revert BadTicket();
    }

    /// @notice One member's cancel postpones the proposal once by DELAY; n - k + 1 cancels (a blocking minority) kill it.
    /// @param p proposal id.
    /// @param m cancelling member index.
    /// @param pk the member's ML-DSA-87 public key.
    /// @param sig signature over the cancel message.
    function cancel(uint64 p, uint8 m, bytes calldata pk, bytes calldata sig) external {
        Prop storage pr = props[p];
        if (pr.state != 1) revert NotPending();
        if (pr.cancels & (uint32(1) << m) != 0) revert Already();
        _verify(m, pk, sig, abi.encodePacked("QDAY/QCAN/v1", block.chainid, address(this), p, pr.contentHash));
        pr.cancels |= uint32(1) << m;
        if (_popcount(pr.cancels) >= members.length - k + 1) {
            pr.state = 3;
            emit Cancelled(p);
        } else if (pr.postponed == 0) {
            pr.postponed = 1;
            pr.eta = uint64(block.timestamp + DELAY);
        }
    }

    /// @notice Execute an approved proposal after its delay. Anyone may call.
    /// @param p proposal id.
    /// @param content the exact content committed at proposal time.
    function execute(uint64 p, bytes calldata content) external {
        if (_entered) revert Reentrant();
        _entered = true;
        Prop storage pr = props[p];
        if (pr.state != 1 || block.timestamp < pr.eta || keccak256(content) != pr.contentHash) revert NotReady();
        if (_popcount(pr.approvals) < k) revert NotReady();
        pr.state = 2;
        QCall[] memory calls = abi.decode(content, (QCall[]));
        for (uint256 i; i < calls.length; ++i) {
            if (calls[i].target == address(this)) revert CallFailed(i);
            (bool ok,) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i);
        }
        emit Executed(p);
        _entered = false;
    }

    /// @notice Number of members.
    /// @return the member count.
    function memberCount() external view returns (uint256) {
        return members.length;
    }

    function _popcount(uint32 v) private pure returns (uint256 c) {
        while (v != 0) {
            v &= v - 1;
            ++c;
        }
    }
}
