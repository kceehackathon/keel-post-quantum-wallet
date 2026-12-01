// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelAccounts} from "./interfaces/IKeelAccounts.sol";
import {IKeelPolicy} from "./interfaces/IKeelPolicy.sol";
import {IKeelLedger} from "./interfaces/IKeelLedger.sol";
import {IKeelRender} from "./interfaces/IKeelRender.sol";
import {IKeelParams} from "./interfaces/IKeelParams.sol";
import {IKeelPools} from "./interfaces/IKeelPools.sol";
import {IKeelCredit} from "./interfaces/IKeelCredit.sol";
import {IClaimDesk} from "./interfaces/IClaimDesk.sol";
import {
    AssetId,
    PQAuth,
    DestType,
    Authority,
    Limits,
    HeldKind,
    HeldItem,
    PoolId,
    SwapMode,
    SwapResult,
    KeelConstants as K
} from "./interfaces/KeelTypes.sol";
import {
    Unauthorized,
    NotOpen,
    AlreadyOpen,
    NoSession,
    AccountFrozen,
    PhoneKeyRequired,
    Expired,
    DeadlineTooFar,
    NonceUsed,
    BadSessionEnd,
    WrongChain,
    KnownAnswerFailed,
    BadDestination,
    OutsideNeedsPayee,
    BadAmount,
    UnknownAsset,
    Unhealthy,
    Reentrancy,
    NoLiquidity,
    SafeNotAccepted
} from "./interfaces/KeelErrors.sol";
import {QorePQC} from "../base/QorePQC.sol";
import {PQGate, PQCRefs} from "./lib/PQGate.sol";
import {AccountsStorage} from "./lib/AccountsStorage.sol";
import {KeelAccountsBase, KeelAccountsExt, Modules, IPoolsExt, IPolicyValuation, ICreditAttribution} from "./KeelAccountsExt.sol";

/// @title KeelAccounts
/// @notice The only contract a Keel user's scoped EVM window lists, and the place every action's authority is decided
///         (ARCHITECTURE 6). It owns pinned strong-key hashes, Keel sessions, freezes and the bitmap nonces; it checks
///         who may do what, then forwards to KeelPolicy (limits, payees, holds, sheet), KeelLedger (value), ClaimDesk
///         (claimables, links) and, from later milestones, KeelPools, KeelCredit and Guardians.
/// @dev Phase A1 (M1). Authority words (A6.1): M msg.sender == account, O open and not closed,
///      F not frozen, S block.number <= sessionUntil, Q the strong-key check in the exact order deadline (Expired) ->
///      horizon (DeadlineTooFar) -> nonce (NonceUsed) -> pqcKeyStatus == pinned (KeyChanged, fail-closed) ->
///      render(this, account, msg.data) -> pqcVerify (BadSignature). E = T M O F S + empty sig. EQ = T M O (F) Q.
///      QR = T O Q with the account from the arguments.
///      Security properties this contract relies on and keeps:
///      - It never performs an arbitrary external call or delegatecall: every call target is an immutable module
///        or a fixed precompile (the window checks only the transaction recipient, LIVE_GATES W4). Its one
///        delegatecall goes to the immutable EXT, which this constructor created, for exactly the four A2 selectors
///        and (with KeelCredit) the five A3 selectors.
///      - Every value movement starts from msg.sender's own position (E/EQ), from the escrow record of a held item
///        that KeelPolicy validated (execute), or from a recovery-sheet proof (sheetMove), so no caller
///        can move another holder's shares (the ledger trusts this contract completely).
///      - Every wallet-key (E) path checks the contract-level session; a transaction signed earlier that lands in a
///        later chain window (W5) is still bounded by it.
///      - Entry points are non-reentrant (transient lock; W14 measured TSTORE in transactions).
///      Interface conformance: the A1 functions have exactly the IKeelAccounts signatures and the contract declares
///      exactly the IKeelAccounts events. The A2 functions (swap, addLiquidity, removeLiquidity, zapIn) are reached
///      through the fallback, which runs the code of the immutable KeelAccountsExt in this contract's context
///      (ARCHITECTURE 11's split, needed for EIP-170). Every other later-phase selector reverts
///      PhaseNotDeployed(selector). The test accounts.interface_conformance checks every selector and event against
///      IKeelAccounts. Other contracts reach this one through IKeelAccounts unchanged. Each milestone is a fresh
///      deployment (D52).
contract KeelAccounts is KeelAccountsBase {
    bytes4 internal constant SEL_SWAP = IKeelAccounts.swap.selector;
    bytes4 internal constant SEL_ADD = IKeelAccounts.addLiquidity.selector;
    bytes4 internal constant SEL_REMOVE = IKeelAccounts.removeLiquidity.selector;
    bytes4 internal constant SEL_ZAP = IKeelAccounts.zapIn.selector;
    bytes4 internal constant SEL_BORROW = IKeelAccounts.borrow.selector;
    bytes4 internal constant SEL_COLLATERAL = IKeelAccounts.setCollateral.selector;
    bytes4 internal constant SEL_REPAY = IKeelAccounts.repay.selector;
    bytes4 internal constant SEL_AUTO_REPAY = IKeelAccounts.setAutoRepay.selector;
    bytes4 internal constant SEL_LIQUIDATE = IKeelAccounts.liquidate.selector;

    /// @notice KeelAccountsExt created by this contract (address(0) when deployed without KeelPools).
    address public immutable EXT;

    /// @notice Deploy KeelAccounts. Checks the chain id (9800 or 31337, D6) and the core modules, runs the
    ///         known-answer test of pqcVerify (D40: the valid vector must verify and the same vector with the lowest bit
    ///         of its first message byte flipped must not, so an accept-all or inactive verifier can never be deployed
    ///         against), and, when KeelPools is given (M2+), creates its own KeelAccountsExt with the same modules.
    /// @dev ClaimDesk takes this contract's address in its constructor, so the deployer precomputes it (CREATE nonce)
    ///      and deploys ClaimDesk first; the constructor checks ClaimDesk.accounts() == this. The constructor arguments
    ///      are unchanged from M1; the extension needs no deployment step of its own (it is created here, so its
    ///      modules cannot differ from this contract's; its address is the first CREATE of this contract).
    /// @param _ledger KeelLedger.
    /// @param _policy KeelPolicy.
    /// @param _render KeelRender.
    /// @param _pools KeelPools (address(0) in M1: no extension, the A2 selectors revert PhaseNotDeployed).
    /// @param _credit KeelCredit (address(0) before M3).
    /// @param _claimDesk ClaimDesk.
    /// @param _guardians Guardians (address(0) before M4).
    /// @param _params KeelParams.
    /// @param katPk known-answer public key (2,592 bytes).
    /// @param katSig known-answer signature (4,627 bytes).
    /// @param katMsg known-answer message (non-empty).
    constructor(
        address _ledger,
        address _policy,
        address _render,
        address _pools,
        address _credit,
        address _claimDesk,
        address _guardians,
        address _params,
        bytes memory katPk,
        bytes memory katSig,
        bytes memory katMsg
    ) KeelAccountsBase(Modules(_ledger, _policy, _render, _pools, _credit, _claimDesk, _guardians, _params)) {
        uint256 id = _chainId();
        if (id != K.CHAIN_DIANA && id != K.CHAIN_LOCAL) revert WrongChain();
        if (_ledger == address(0) || _policy == address(0) || _render == address(0) || _claimDesk == address(0) || _params == address(0)) {
            revert Unauthorized();
        }
        if (katMsg.length == 0 || !QorePQC.verifyMemory(katPk, katSig, katMsg)) revert KnownAnswerFailed();
        katMsg[0] ^= 0x01;
        if (QorePQC.verifyMemory(katPk, katSig, katMsg)) revert KnownAnswerFailed();

        (bool ok, bytes memory ret) = _claimDesk.staticcall(abi.encodeWithSignature("accounts()"));
        if (!ok || ret.length != 32 || abi.decode(ret, (address)) != address(this)) revert Unauthorized();
        EXT = _pools == address(0)
            ? address(0)
            : address(new KeelAccountsExt(Modules(_ledger, _policy, _render, _pools, _credit, _claimDesk, _guardians, _params)));
    }

    // ================================================================== onboarding and sessions

    /// @notice Open a Keel account for msg.sender: pin keccak256 of its registered ML-DSA-87 key, optionally commit the recovery sheet tip and safe account. (IKeelAccounts.open)
    /// @dev T -> not yet opened (AlreadyOpen) -> signature present (PhoneKeyRequired) -> Q with the key being pinned
    ///      (pqcKeyStatus must be ML-DSA-87 with possession, NoPqKey otherwise) -> safe account checks -> pin. The
    ///      sheet tip and safe account are given together or not at all (BadDestination / BadSheet). Limits are
    ///      pinned to the current defaults (KeelPolicy.setLimits with the same values).
    /// @custom:authority EQ (msg.sender, signature by the key being pinned)
    function open(bytes32 sheetTip, address safeAccount, PQAuth calldata a) external nonReentrant {
        address account = msg.sender;
        AccountsStorage.Account storage s = _acct(account);
        if (s.opened) revert AlreadyOpen(); // a closed account was opened before: never reopened
        if (a.sig.length == 0) revert PhoneKeyRequired();
        bytes32 pkHash = _strong(account, bytes32(0), a, true);
        bool withSafe = safeAccount != address(0) || sheetTip != bytes32(0);
        if (withSafe) _checkSafe(account, safeAccount);
        s.pinnedKeyHash = pkHash;
        s.opened = true;
        // Order fixed by KeelPolicy: setSafe is instant only as the account's very first mutating policy call, and
        // the setLimits that always follows ends that open-time path (any later set or change is a held SET_SAFE).
        if (withSafe) POLICY.setSafe(account, safeAccount, sheetTip);
        POLICY.setLimits(account, POLICY.limitsOf(account), false);
        emit AccountOpened(account, pkHash, sheetTip, safeAccount);
    }

    /// @notice Start a Keel session: the wallet key may act (E) until untilBlock. (IKeelAccounts.startSession)
    /// @dev T O F, strong key only, Q, then block.number < untilBlock <= block.number + MAX_SESSION_BLOCKS.
    /// @custom:authority EQ (START SESSION)
    function startSession(uint64 untilBlock, PQAuth calldata a) external nonReentrant {
        address account = msg.sender;
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        if (untilBlock <= block.number || untilBlock > block.number + K.MAX_SESSION_BLOCKS) revert BadSessionEnd();
        _acct(account).sessionUntil = untilBlock;
        emit SessionStarted(account, untilBlock, a.nonce);
    }

    /// @notice End the caller's session now (log out). (IKeelAccounts.endSession)
    /// @dev O (NotOpen for an address that never opened). Works while frozen.
    /// @custom:authority msg.sender == account (no session needed)
    function endSession() external nonReentrant {
        AccountsStorage.Account storage s = _acct(msg.sender);
        _requireOpen(s);
        s.sessionUntil = 0;
        emit SessionEnded(msg.sender);
    }

    /// @notice Freeze the caller's account until the owner unfreezes; ends the session. Always available. (IKeelAccounts.freeze)
    /// @custom:authority msg.sender == account (no session needed)
    function freeze() external nonReentrant {
        _requireOpen(_acct(msg.sender));
        _freeze(msg.sender, Authority.E);
    }

    /// @notice Freeze account with a relayed strong-key signature (FREEZE text); ends its session. (IKeelAccounts.freezeFor)
    /// @custom:authority QR
    function freezeFor(address account, PQAuth calldata a) external nonReentrant {
        AccountsStorage.Account storage s = _acct(account);
        _requireOpen(s);
        if (a.sig.length == 0) revert PhoneKeyRequired();
        _strong(account, s.pinnedKeyHash, a, false);
        _freeze(account, Authority.QR);
    }

    /// @notice Lift every freeze of the caller's account. (IKeelAccounts.unfreeze)
    /// @dev Clears owner, guardian and sheet freezes (A6.5).
    /// @custom:authority EQ (UNFREEZE)
    function unfreeze(PQAuth calldata a) external nonReentrant {
        address account = msg.sender;
        _authorize(account, a, STRONG_ONLY);
        _acct(account).frozenUntil = 0;
        emit Unfrozen(account);
    }

    // ================================================================== money

    /// @notice Send value to another Keel account (supply shares), or as a claimable to any other address; held 24 h when an EQ send to a new destination exceeds qStranger. (IKeelAccounts.send)
    /// @dev E/EQ(F) -> destination (BadDestination: zero, self, any Keel contract) -> amount (BadAmount: zero, or a
    ///      claimable below 1 fUSD-equivalent) -> KeelPolicy.recordOutflow (limits; hold for EQ above qStranger) ->
    ///      effects (A6.6) -> health rule (M3+), on the held path too, after the escrow (the escrowed shares no longer
    ///      count as collateral), and again when the held item executes.
    /// @custom:authority E or EQ
    function send(address to, AssetId asset, uint256 amount, DestType dest, bytes32 memoHash, PQAuth calldata a)
        external
        nonReentrant
        returns (uint256 heldId)
    {
        address account = msg.sender;
        Authority by = _authorize(account, a, CHECK_FREEZE);
        _checkDest(account, to);
        if (amount == 0) revert BadAmount();
        uint256 value = _valueUsd(asset, amount);
        bool toOpen = isOpen(to);
        if (!toOpen && value < UNIT) revert BadAmount(); // claimables are >= 1 fUSD-equivalent (D46)
        if (POLICY.recordOutflow(account, to, value, dest, by, by == Authority.EQ)) {
            heldId = _hold(account, HeldKind.SEND, asset, amount, abi.encode(to, asset, amount, dest, memoHash));
            _health(account, by); // the escrowed shares are no longer the account's collateral
            return heldId;
        }
        _deliver(account, to, asset, amount, toOpen);
        _health(account, by);
        emit Sent(account, to, asset, amount, dest, memoHash, by);
    }

    /// @notice Withdraw tokens out of Keel to an outside address. (IKeelAccounts.withdraw)
    /// @dev E with dest NEW reverts OutsideNeedsPayee (after the session check). Otherwise as send; the non-held
    ///      path ends with KeelLedger.withdrawTo (the token transfer).
    /// @custom:authority E (saved payee only) or EQ
    function withdraw(address to, AssetId asset, uint256 amount, DestType dest, PQAuth calldata a)
        external
        nonReentrant
        returns (uint256 heldId)
    {
        address account = msg.sender;
        Authority by = _authorize(account, a, CHECK_FREEZE);
        if (by == Authority.E && dest == DestType.NEW) revert OutsideNeedsPayee();
        _checkDest(account, to);
        if (amount == 0) revert BadAmount();
        uint256 value = _valueUsd(asset, amount);
        if (POLICY.recordOutflow(account, to, value, dest, by, by == Authority.EQ)) {
            heldId = _hold(account, HeldKind.WITHDRAW, asset, amount, abi.encode(to, asset, amount, dest));
            _health(account, by);
            return heldId;
        }
        LEDGER.withdrawTo(asset, account, to, amount);
        _health(account, by);
        emit Withdrawn(account, to, asset, amount, dest, by);
    }

    /// @notice Create a pay link (commit-reveal claim in ClaimDesk); counts as a NEW destination. (IKeelAccounts.createLink)
    /// @dev Counts as NEW (eNew for E, qStranger for EQ, never held: above qStranger it reverts LimitExceeded(6)).
    ///      The policy is told the destination is ClaimDesk; Sent names ClaimDesk as `to`.
    /// @custom:authority E or EQ
    function createLink(AssetId asset, uint256 amount, bytes32 secretHash, PQAuth calldata a)
        external
        nonReentrant
        returns (uint256 linkId)
    {
        address account = msg.sender;
        Authority by = _authorize(account, a, CHECK_FREEZE);
        if (amount == 0) revert BadAmount();
        uint256 value = _valueUsd(asset, amount);
        if (value < UNIT) revert BadAmount();
        POLICY.recordOutflow(account, address(DESK), value, DestType.NEW, by, false);
        linkId = DESK.createLink(account, asset, _toDesk(account, asset, amount), amount, secretHash);
        _health(account, by);
        emit Sent(account, address(DESK), asset, amount, DestType.NEW, bytes32(0), by);
    }

    /// @notice Cancel one of the caller's own unclaimed claimables or links; the value returns to the caller. (IKeelAccounts.cancelClaimable)
    /// @dev ClaimDesk checks that msg.sender created the claim (BadClaim otherwise). Never paused.
    /// @custom:authority msg.sender == the claimable's sender (no session needed; works while frozen)
    function cancelClaimable(uint256 claimId) external nonReentrant {
        DESK.cancelBySender(msg.sender, claimId);
    }

    /// @notice Post a sealed memo or payee label as ciphertext (event only). (IKeelAccounts.postMemo)
    /// @dev Event only. The memo hash is not checked against the ciphertext (the app checks it on display).
    /// @custom:authority E
    function postMemo(bytes32 memoHash, bytes calldata ciphertext) external nonReentrant {
        _walletKey(msg.sender);
        emit MemoSealed(msg.sender, memoHash, ciphertext);
    }

    // ================================================================== payees, limits, holds

    /// @notice Save a payee; usable 24 h after inclusion, then a 7-day ramp for EQ sends. (IKeelAccounts.savePayee)
    /// @dev EQ(F) -> payee is not zero, self or a Keel contract (BadDestination) -> KeelPolicy.queuePayee.
    /// @custom:authority EQ (SAVE PAYEE)
    function savePayee(address payee, bytes32 sealedLabelRef, PQAuth calldata a)
        external
        nonReentrant
        returns (uint256 heldId)
    {
        address account = msg.sender;
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        _checkDest(account, payee);
        heldId = POLICY.queuePayee(account, payee, sealedLabelRef);
    }

    /// @notice Remove a saved or pending payee (shrinks authority, instant). (IKeelAccounts.removePayee)
    /// @custom:authority msg.sender == account (shrink-only: no session needed; works while frozen)
    function removePayee(address payee) external nonReentrant {
        _requireOpen(_acct(msg.sender));
        POLICY.removePayee(msg.sender, payee);
    }

    /// @notice Change limits: lowering is instant (no signature), any raise is EQ and held 48 h. (IKeelAccounts.setLimits)
    /// @dev Empty signature: O only, and KeelPolicy refuses any increase (BadLimits); works while frozen.
    ///      With a signature: EQ(F), and a raise is queued for 48 h.
    /// @custom:authority msg.sender == account (lower only) or EQ (raise)
    function setLimits(Limits calldata l, PQAuth calldata a) external nonReentrant returns (uint256 heldId) {
        address account = msg.sender;
        if (a.sig.length == 0) {
            _requireOpen(_acct(account));
            return POLICY.setLimits(account, l, false);
        }
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        heldId = POLICY.setLimits(account, l, true);
    }

    /// @notice Cancel a held item of the caller's account. (IKeelAccounts.cancel)
    /// @dev Works while frozen (I10). E: O F S (an owner freeze also ends the session), then
    ///      one of the 3 wallet-key cancels per 30 days. EQ: O Q. The item must belong to msg.sender (Unauthorized).
    /// @custom:authority E (quota) or EQ
    function cancel(uint256 heldId, PQAuth calldata a) external nonReentrant {
        address account = msg.sender;
        Authority by = _authorize(account, a, 0);
        _ownItem(account, heldId);
        if (by == Authority.E) POLICY.useECancel(account);
        POLICY.cancel(heldId, by);
    }

    /// @notice Cancel a held item of account with a relayed strong-key signature (CANCEL text). (IKeelAccounts.cancelFor)
    /// @dev O Q (account from the arguments); works while frozen. KeelRender renders the same
    ///      CANCEL text for cancel and cancelFor; both draw on the same nonce, so one signature acts at most once.
    /// @custom:authority QR
    function cancelFor(address account, uint256 heldId, PQAuth calldata a) external nonReentrant {
        AccountsStorage.Account storage s = _acct(account);
        _requireOpen(s);
        if (a.sig.length == 0) revert PhoneKeyRequired();
        _strong(account, s.pinnedKeyHash, a, false);
        _ownItem(account, heldId);
        POLICY.cancel(heldId, Authority.QR);
    }

    /// @notice Execute a matured held item; its content is checked against the hash fixed at queue time. (IKeelAccounts.execute)
    /// @dev KeelPolicy.consume checks state, readiness, expiry and the content hash (HeldNotExecutable). Outflows
    ///      and authority raises then need the account open and not frozen
    ///      (AccountFrozen); a refusal reverts the consume, so the item stays pending and cancellable. SEND delivers
    ///      the escrowed shares (to an open account, else as a claimable); WITHDRAW pays `amount` in tokens and
    ///      returns any excess escrow to the owner; SAVE_PAYEE, RAISE_LIMITS and SET_SAFE are applied by KeelPolicy.
    ///      After a SEND or WITHDRAW the health rule runs on the owner (EQ: H_CF >= 1.00, M3+, with debt).
    ///      Guardian, recovery and adoption kinds belong to A4 (PhaseNotDeployed; none can be queued in A1).
    /// @custom:authority ANY
    function execute(uint256 heldId, bytes calldata content) external nonReentrant {
        HeldItem memory item = POLICY.consume(heldId, content);
        HeldKind kind = item.kind;
        if (kind > HeldKind.SET_SAFE || kind == HeldKind.SET_GUARDIANS) revert PhaseNotDeployed(msg.sig);
        address account = item.account;
        AccountsStorage.Account storage s = _acct(account);
        _requireOpen(s);
        if (block.timestamp < s.frozenUntil) revert AccountFrozen();
        if (kind == HeldKind.SEND) {
            (address to, AssetId asset, uint256 amount, DestType dest, bytes32 memo) =
                abi.decode(content, (address, AssetId, uint256, DestType, bytes32));
            (, uint256 shares) = POLICY.escrowOf(heldId);
            address holder = POLICY.escrowHolder();
            if (isOpen(to)) {
                LEDGER.moveShares(asset, holder, to, shares);
            } else {
                LEDGER.moveShares(asset, holder, address(DESK), shares);
                DESK.createClaimable(account, to, asset, shares, amount);
            }
            emit Sent(account, to, asset, amount, dest, memo, Authority.EQ);
        } else if (kind == HeldKind.WITHDRAW) {
            (address to, AssetId asset, uint256 amount, DestType dest) =
                abi.decode(content, (address, AssetId, uint256, DestType));
            (, uint256 shares) = POLICY.escrowOf(heldId);
            address holder = POLICY.escrowHolder();
            uint256 need = LEDGER.toShares(asset, amount, true);
            if (shares > need) {
                LEDGER.moveShares(asset, holder, account, shares - need);
                LEDGER.withdrawTo(asset, holder, to, amount);
            } else {
                amount = LEDGER.withdrawSharesTo(asset, holder, to, shares);
            }
            emit Withdrawn(account, to, asset, amount, dest, Authority.EQ);
        } else {
            return; // SAVE_PAYEE (no effect), RAISE_LIMITS and SET_SAFE (applied inside KeelPolicy.consume)
        }
        // Health rule again at execution (prices, interest and the rest of the position may have changed since the
        // item was queued): a refusal reverts the consume, so the item stays pending and cancellable.
        _health(account, Authority.EQ);
    }

    /// @notice Burn nonces (word, mask) so pending signed actions using them can never land. (IKeelAccounts.invalidateNonces)
    /// @custom:authority msg.sender == account (shrink-only: no session needed; works while frozen)
    function invalidateNonces(uint256 word, uint256 mask) external nonReentrant {
        _requireOpen(_acct(msg.sender));
        AccountsStorage.layout().nonceWords[msg.sender][word] |= mask;
        emit NoncesInvalidated(msg.sender, word, mask);
    }

    // ================================================================== guardians, safe account, sheet, key change

    /// @notice Set or replace the safe account and sheet tip (KeelPolicy holds the change for its delay). (IKeelAccounts.setSafeAccount)
    /// @dev EQ(F) -> the safe account is not zero, self or a Keel contract (BadDestination) and has a registered
    ///      ML-DSA-87 key with possession proven (NoPqKey) -> KeelPolicy.setSafe, which decides instant or held.
    /// @custom:authority EQ (SET SAFE ACCOUNT)
    function setSafeAccount(address safeAccount, bytes32 sheetTip, PQAuth calldata a)
        external
        nonReentrant
        returns (uint256 heldId)
    {
        address account = msg.sender;
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        _checkSafe(account, safeAccount);
        heldId = POLICY.setSafe(account, safeAccount, sheetTip);
    }

    /// @notice Called by a would-be safe account itself: accept or stop accepting `account` naming it as its safe account. (IKeelAccounts.acceptAsSafe)
    /// @dev Why msg.sender alone is enough, even if that key is stolen: a sheet move into the safe account only ever
    ///      ADDS supply shares and pool units to it (KeelLedger.movePosition refuses a source with debt and never
    ///      touches collateral bits; KeelPools.moveLP moves units only; KeelPolicy.clearOnMove touches only the
    ///      source). So an acceptance can never lower anything the safe account holds or change what it may do; it
    ///      only decides who may name it. Revoking stops later sheet moves into it.
    /// @custom:authority msg.sender (the safe account); no session, no signature, works for any address
    function acceptAsSafe(address account, bool on) external nonReentrant {
        AccountsStorage.layout().safeAccepts[msg.sender][account] = on;
        emit SafeAccepted(msg.sender, account, on);
    }

    /// @notice Whether safeAccount accepts account. (IKeelAccounts.acceptsAsSafe)
    /// @custom:authority ANY (view)
    function acceptsAsSafe(address safeAccount, address account) external view returns (bool accepted) {
        return AccountsStorage.layout().safeAccepts[safeAccount][account];
    }

    /// @dev A safe account must not be zero, the account or a Keel contract (BadDestination), must have a registered
    ///      ML-DSA-87 key with possession proven (D27, NoPqKey), and must have accepted the account (SafeNotAccepted).
    function _checkSafe(address account, address safeAccount) internal view {
        _checkDest(account, safeAccount);
        QorePQC.registeredKey(safeAccount);
        if (!AccountsStorage.layout().safeAccepts[safeAccount][account]) revert SafeNotAccepted();
    }

    /// @notice Recovery sheet: move the account's balances and pool units to the committed safe account; anyone may submit. (IKeelAccounts.sheetMove)
    /// @dev KeelPolicy.consumeSheet (BadSheet / NoSafeAccount) -> the safe account still accepts the account
    ///      (SafeNotAccepted) -> clearOnMove (pending outflows cancelled, escrow returned first; source only) ->
    ///      KeelLedger.movePosition (refuses while the account has debt: Unhealthy; supply shares only) ->
    ///      KeelPools.moveLP (M2+, pool units only) -> session cleared -> frozen at least 72 h. The safe account's
    ///      debt, collateral mask, limits, payees, held items and flags are never written. Never paused.
    /// @custom:authority W (ANY submitter)
    function sheetMove(address account, bytes32 preimage) external nonReentrant {
        address safe = POLICY.consumeSheet(account, preimage);
        if (!AccountsStorage.layout().safeAccepts[safe][account]) revert SafeNotAccepted();
        POLICY.clearOnMove(account);
        LEDGER.movePosition(account, safe);
        if (address(POOLS) != address(0)) POOLS.moveLP(account, safe);
        _sheetFreeze(account);
        (,, uint8 usesLeft) = POLICY.sheetOf(account);
        emit SheetMoved(account, safe, usesLeft);
    }

    /// @notice Emit KeyChangeDetected if pqcKeyStatus(account) no longer matches the pinned hash. (IKeelAccounts.noteKeyChange)
    /// @dev Reads pqcKeyStatus fail-closed (PrecompileUnavailable on a malformed or missing answer). A key that is
    ///      missing, not ML-DSA-87, unproven or of the wrong length counts as changed (chain hash 0). Returns false for
    ///      an account that is not open.
    /// @custom:authority ANY
    function noteKeyChange(address account) external returns (bool changed) {
        bytes32 pinned = _acct(account).pinnedKeyHash;
        if (pinned == bytes32(0)) return false;
        (bool ok, bytes memory ret) =
            QorePQC.KEY_STATUS.staticcall(abi.encodeWithSelector(QorePQC.KEY_STATUS_SELECTOR, account));
        if (!ok || ret.length < 160) revert QorePQC.PrecompileUnavailable();
        (bool registered, uint8 alg, bytes memory k, bool proven) = abi.decode(ret, (bool, uint8, bytes, bool));
        bytes32 chainHash = registered && alg == QorePQC.ALG_ML_DSA_87 && proven && k.length == QorePQC.PK_LEN
            ? keccak256(k)
            : bytes32(0);
        changed = chainHash != pinned;
        if (changed) emit KeyChangeDetected(account, pinned, chainHash);
    }

    // ================================================================== later phases

    /// @notice The A2 functions of IKeelAccounts (swap, addLiquidity, removeLiquidity, zapIn) and, in a deployment with
    ///         KeelCredit (M3+), the A3 functions (borrow, setCollateral, repay, setAutoRepay, liquidate) run the code of the immutable extension EXT in this contract's context (delegatecall: same
    ///         storage, msg.sender and msg.data, so the rendered text names this contract). Every other later-phase
    ///         selector (A4 guardians, key adoption and requests, A5 agent), any unknown selector, the A2 selectors
    ///         when there is no extension (M1) and the A3 selectors when there is no KeelCredit (M1, M2) revert
    ///         PhaseNotDeployed(selector). The delegatecall target is the immutable EXT and nothing else; plain value
    ///         transfers are refused (not payable).
    /// @custom:authority as each A2/A3 function (checked by the shared gate in the extension); nobody otherwise
    fallback() external {
        bytes4 s = msg.sig;
        address ext = EXT;
        bool a2 = s == SEL_SWAP || s == SEL_ADD || s == SEL_REMOVE || s == SEL_ZAP;
        bool a3 = address(CREDIT) != address(0)
            && (s == SEL_BORROW || s == SEL_COLLATERAL || s == SEL_REPAY || s == SEL_AUTO_REPAY || s == SEL_LIQUIDATE);
        if (ext == address(0) || !(a2 || a3)) revert PhaseNotDeployed(s);
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), ext, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }

    // ================================================================== views

    /// @notice The exact text a strong-key signature must cover for call (KeelRender with App = this contract). (IKeelAccounts.render)
    /// @custom:authority ANY (view)
    function render(address account, bytes calldata call) external view returns (bytes memory text) {
        return RENDER.render(address(this), account, call);
    }

    /// @notice Whether open() was called and the account is not closed. (IKeelAccounts.isOpen)
    /// @custom:authority ANY (view)
    function isOpen(address account) public view returns (bool opened) {
        AccountsStorage.Account storage s = _acct(account);
        return s.opened && !s.closed;
    }

    /// @notice The pinned strong-key hash (0 if not open). (IKeelAccounts.pinnedKeyHash)
    /// @custom:authority ANY (view)
    function pinnedKeyHash(address account) external view returns (bytes32 pkHash) {
        return _acct(account).pinnedKeyHash;
    }

    /// @notice Last block of the current session (0 = none). (IKeelAccounts.sessionUntil)
    /// @custom:authority ANY (view)
    function sessionUntil(address account) external view returns (uint64 untilBlock) {
        return _acct(account).sessionUntil;
    }

    /// @notice Frozen until this time (0 = not frozen; type(uint64).max = until unfrozen). (IKeelAccounts.frozenUntil)
    /// @custom:authority ANY (view)
    function frozenUntil(address account) external view returns (uint64 until) {
        return _acct(account).frozenUntil;
    }

    /// @notice Whether a nonce was used or invalidated. (IKeelAccounts.nonceUsed)
    /// @custom:authority ANY (view)
    function nonceUsed(address account, uint256 nonce) external view returns (bool used) {
        return AccountsStorage.layout().nonceWords[account][nonce >> 8] & (uint256(1) << (nonce & 0xff)) != 0;
    }

    /// @notice The auto-protect agent of an account (address(0) = none; kept by KeelPolicy). (IKeelAccounts.agentOf)
    /// @custom:authority ANY (view)
    function agentOf(address account) external view returns (address agent) {
        (, agent) = POLICY.flagsOf(account);
    }


    /// @dev A held item may be cancelled through this account only if it belongs to it.
    function _ownItem(address account, uint256 heldId) internal view {
        if (POLICY.heldItem(heldId).account != account) revert Unauthorized();
    }

    // ================================================================== internals: effects

    /// @dev Value for limits (A6.3, D10 as tightened for M2): fUSD at face value; other assets at amount x pHi rounded
    ///      up (KeelPolicy.outflowValueUsd with pHi in every price slot). Without KeelPools (M1, D69) other assets
    ///      are UnknownAsset, as before.
    function _valueUsd(AssetId asset, uint256 amount) internal view returns (uint256) {
        if (AssetId.unwrap(asset) == K.FUSD) return amount;
        if (address(POOLS) == address(0)) revert UnknownAsset();
        // pHi = max(spot, pO, high24, high7d, all-time peak of pO): a price held down for days still counts the
        // tokens at what they were worth before (coordinator's M2 rule 5). A pool without a priced curve gives 0:
        // refused, never valued at nothing.
        uint256 pHi = IPoolsExt(address(POOLS)).oracleExt(POOLS.poolOf(asset)).pHiWad;
        if (pHi == 0) revert NoLiquidity();
        return IPolicyValuation(address(POLICY)).outflowValueUsd(amount, pHi, pHi, pHi);
    }

    /// @dev Instant send effects (A6.6 steps 5-6): shares to an open account, else a claimable.
    function _deliver(address account, address to, AssetId asset, uint256 amount, bool toOpen) internal {
        if (toOpen) LEDGER.transferValue(asset, account, to, amount);
        else DESK.createClaimable(account, to, asset, _toDesk(account, asset, amount), amount);
    }

    /// @dev Move ceil(amount / v) shares of the account to ClaimDesk BEFORE ClaimDesk records the claim.
    function _toDesk(address account, AssetId asset, uint256 amount) internal returns (uint256 shares) {
        shares = LEDGER.toShares(asset, amount, true);
        LEDGER.moveShares(asset, account, address(DESK), shares);
    }

    /// @dev Held outflow (A6.6 step 4): escrow ceil(amount / v) shares at KeelPolicy's holder, queue, record escrow.
    function _hold(address account, HeldKind kind, AssetId asset, uint256 amount, bytes memory content)
        internal
        returns (uint256 heldId)
    {
        uint256 shares = LEDGER.toShares(asset, amount, true);
        LEDGER.moveShares(asset, account, POLICY.escrowHolder(), shares);
        heldId = POLICY.queue(account, kind, content, K.HOLD_OUTFLOW);
        POLICY.setEscrow(heldId, asset, shares);
    }

    function _freeze(address account, Authority by) internal {
        AccountsStorage.Account storage s = _acct(account);
        s.frozenUntil = type(uint64).max;
        s.sessionUntil = 0;
        emit SessionEnded(account);
        emit Frozen(account, by, type(uint64).max);
    }

    /// @dev After a sheet move or exit: session cleared, frozen for at least 72 h (never shortened).
    function _sheetFreeze(address account) internal {
        AccountsStorage.Account storage s = _acct(account);
        s.sessionUntil = 0;
        uint64 until = uint64(block.timestamp) + K.SHEET_FREEZE;
        if (s.frozenUntil > until) until = s.frozenUntil;
        s.frozenUntil = until;
        emit SessionEnded(account);
        emit Frozen(account, Authority.W, until);
    }
}
