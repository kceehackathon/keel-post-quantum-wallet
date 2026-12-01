// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// Keel custom errors, shared by every Keel contract. FROZEN at M0. Precompile-level errors come from
// contracts/base/QorePQC.sol and are re-thrown unchanged: PrecompileUnavailable, BadLength, LowGas, NoPqKey.
// Every refusal in the authority matrix (test L1) names exactly one of these.

// ---- Authority and sessions (KeelAccounts) ----
/// @notice The caller is not allowed to call this function (wrong module, wrong account, not the agent, ...).
error Unauthorized();
/// @notice The account has not called open(), or was closed by a recovery.
error NotOpen();
/// @notice open() was already called for this address, or the address already holds a position.
error AlreadyOpen();
/// @notice A wallet-key (E) action outside a Keel session.
error NoSession();
/// @notice The account is frozen for this kind of action.
error AccountFrozen();
/// @notice The action needs the strong key (EQ or QR) and no signature was supplied.
error PhoneKeyRequired();
/// @notice The account's chain key (pqcKeyStatus) no longer matches the pinned key hash; adopt it first (row 27).
error KeyChanged();
/// @notice The signed deadline block has passed.
error Expired();
/// @notice The signed deadline block is further ahead than allowed.
error DeadlineTooFar();
/// @notice The bitmap nonce was already used.
error NonceUsed();
/// @notice The ML-DSA-87 signature did not verify over the rendered text.
error BadSignature();
/// @notice A session end that is not in the future or exceeds MAX_SESSION_BLOCKS.
error BadSessionEnd();
/// @notice The deployment chain id is not Diana (9800) or the local test chain (31337).
error WrongChain();
/// @notice The constructor's known-answer test of pqcVerify failed (valid vector not accepted, or invalid accepted).
error KnownAnswerFailed();

// ---- Destinations and limits (KeelPolicy) ----
/// @notice DestType SAVED_PAYEE was asserted but the destination is not an active saved payee.
error NotSavedPayee();
/// @notice The destination is refused outright (zero, the account itself, a Keel system contract).
error BadDestination();
/// @notice Wallet-key withdrawals to an outside address that is not a saved payee are not allowed.
error OutsideNeedsPayee();
/// @notice A rolling limit would be exceeded. `which` names the bucket (ARCHITECTURE section 6.3).
/// @param which bucket id: 1 eNew, 2 ePayee, 3 eSwap, 4 eLoss, 5 eBorrow, 6 qStranger, 7 payeeRamp, 8 total.
error LimitExceeded(uint8 which);
/// @notice setLimits without a signature tried to raise a field, or a value exceeds the hard maximum.
error BadLimits();
/// @notice The wallet key has used its 3 cancels in the last 30 days.
error CancelQuotaUsed();
/// @notice The held item is not pending, not ready, expired, or the content does not match its hash.
error HeldNotExecutable();
/// @notice The held item cannot be cancelled by this authority.
error CannotCancel();
/// @notice The payee is already saved or pending.
error PayeeExists();

// ---- Ledger ----
/// @notice The asset is not listed.
error UnknownAsset();
/// @notice Not enough supply shares for the operation.
error InsufficientBalance();
/// @notice Not enough cash in the market for this withdrawal (withdrawals take whatever cash there is, never more).
error InsufficientCash();
/// @notice Amount is zero, or a resulting position is below the minimum size.
error BadAmount();
/// @notice A state-changing ledger call happened while a token transfer was in flight (reentrancy).
error Reentrancy();
/// @notice The ledger was already wired, or wiring was attempted by someone other than the deployer.
error AlreadyWired();
/// @notice The account has no deposit box or the box holds nothing.
error NothingToFlush();

// ---- Pools and pricing ----
/// @notice The pool is not listed, or has no liquidity.
error NoLiquidity();
/// @notice Output below the signed or computed minimum.
error InsufficientOutput();
/// @notice Pre-trade spot is outside the allowed band around pO, or the fill is worse than 99% of the anchor output.
error PriceProtection();
/// @notice The swap is larger than the allowed share of the pool's depth.
error TooDeep();
/// @notice Borrowing or collateral use is not enabled for this market (fixed at deployment in KeelParams).
error Paused();
/// @notice Pre-trade spot is not within 2% of pO for a pool used by this borrow.
error MarketNotCalm();

// ---- Credit ----
/// @notice The action would leave health below the required minimum (1.00, or 2.00 for the wallet key).
error Unhealthy();
/// @notice The borrow would exceed a collateral ceiling or a volatile-debt ceiling.
error CeilingReached();
/// @notice The borrow would push utilisation above the cap, or cash below the buffer.
error UtilisationCap();
/// @notice The account is not eligible for liquidation (healthy, or not flagged 30 minutes ago).
error NotLiquidatable();
/// @notice The account still has collateral; bad debt can only be socialised once collateral is gone.
error StillCollateralised();

// ---- Recovery, guardians, sheet ----
/// @notice Guardian set out of bounds (2 <= k <= n <= 7), duplicate, unregistered, or no possession proof.
error BadGuardians();
/// @notice The signer is not a current guardian of the account, or the guardian key does not match.
error NotGuardian();
/// @notice The guardian's freeze cooldown (once per 30 days) is not over.
error GuardianCooldown();
/// @notice The recovery target is not fresh (opened, holds a position, unregistered, no possession proof).
error NotFresh();
/// @notice The key was retired by an earlier adoption (no A->B->A).
error KeyRetired();
/// @notice The preimage does not hash to the current sheet tip, or all sheet uses are spent.
error BadSheet();
/// @notice No safe account / sheet is set.
error NoSafeAccount();
/// @notice The safe account has not accepted this account (KeelAccounts.acceptAsSafe, called by the safe account).
error SafeNotAccepted();

// ---- Claims ----
/// @notice The claimable or link does not exist, is settled, or the caller is not its recipient.
error BadClaim();
/// @notice A reveal without a matching commit from an earlier block.
error NoCommit();

// ---- Params and deployment ----
/// @notice A value outside its bound (a constructor argument, a listing beyond the launch ids, a limit above its maximum).
error OutOfBounds();
/// @notice The deployment is sealed (KeelLedger.seal): nobody can list a market or a pool or wire anything, ever.
error Sealed();
/// @notice KeelLedger.seal was called before every module was wired.
error NotWired();

// ---- Rendering (added after M0; additive, nothing above changed). ClearText and KeelRender still declare their own
// scoped copies with the same signatures; use these in new code. ----
/// @notice The rendered text would be longer than MAX_TEXT_BYTES.
error TextTooLong();
/// @notice The selector is not a signed function of a Keel verifying contract (or not rendered in this phase).
error UnknownSelector(bytes4 selector);
/// @notice The calldata is shorter than its ABI head, or a head word is not a clean value of its type.
error BadCalldata();
/// @notice An asset symbol is empty, longer than 16 bytes, contains a byte outside 0x21-0x7E, or is already listed.
error BadSymbol();
