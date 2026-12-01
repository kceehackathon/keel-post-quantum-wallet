// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// File contracts/app/interfaces/KeelTypes.sol

// Keel shared types and constants. FROZEN at M0 (see docs/ARCHITECTURE.md section 4 and docs/BUILD_PLAN.md, change
// control). Units used everywhere unless a name says otherwise:
//   - "amount"       : base units of the asset's ERC-20 token.
//   - "usd" / "Usd"  : base units of fUSD (the unit of account). fUSD decimals are read once at deployment.
//   - "Wad" price    : fUSD base units per ONE base unit of X, scaled by 1e18.
//   - "Bps"          : basis points, 10_000 = 100%.
//   - "Ray"          : 1e27 fixed point (indices, loss factor).
//   - "block"        : EVM block number (signed deadlines and session ends).
//   - "time"/"at"    : block.timestamp seconds (holds, delays, buckets, oracle).

/// @notice Market id. 0 fUSD, 1 fETH, 2 fBTC, 3 WQOR at launch. Markets are listed only by the deployer during
///         deployment; KeelLedger.seal ends listing for ever.
type AssetId is uint8;

/// @notice Pool id. 0 fETH/fUSD, 1 fBTC/fUSD, 2 WQOR/fUSD at launch; every pool is (X, fUSD).
type PoolId is uint8;

/// @notice A phone-key ("strong key", ML-DSA-87) authorisation attached to a call.
/// @dev sig.length == 0 means "wallet key only" (authority E). Otherwise sig is a 4,627-byte ML-DSA-87 signature over
///      the ClearText the contract renders from this very call (see IKeelRender), with `nonce` (bitmap nonce of the
///      account) and `deadlineBlock` (valid while block.number <= deadlineBlock) copied into the text.
struct PQAuth {
    uint256 nonce;
    uint64 deadlineBlock;
    bytes sig;
}

/// @notice Destination class asserted by the signer and checked by the contract.
/// @dev SAVED_PAYEE requires an active saved payee; NEW applies the new-destination rules.
enum DestType {
    SAVED_PAYEE,
    NEW
}

/// @notice Who authorised an action (ARCHITECTURE section 6).
/// @dev E: own address, inside a Keel session. EQ: own address plus a strong-key signature. QR: strong-key signature
///      relayed by anyone. G: a guardian signature. W: recovery-sheet preimage. A, R: retired (the
///      admin quorum and the price reporters were deleted; no address holds them; the values stay so that ANY and
///      AGENT keep their numbers in events). ANY: anyone. AGENT: the account's auto-protect agent (M5).
enum Authority {
    NONE,
    E,
    EQ,
    QR,
    G,
    W,
    A,
    R,
    ANY,
    AGENT
}

/// @notice How a swap is guarded inside KeelPools.
/// @dev EVERYDAY: authority E rules (band, anchor fill, depth 2%). STRONG: authority EQ rules (signed
///      minOut, depth 10%, anchor loss counted). LIQUIDATION: pool sale by KeelCredit. AGENT: everyday price band,
///      only to repay (M5).
enum SwapMode {
    EVERYDAY,
    STRONG,
    LIQUIDATION,
    AGENT
}

/// @notice Kind of a held (delayed, cancellable) item in KeelPolicy.
enum HeldKind {
    NONE,
    SEND, // EQ send to a non-payee above the instant allowance: 24 h
    WITHDRAW, // EQ withdrawal to an unsaved outside address above the instant allowance: 24 h
    SAVE_PAYEE, // activation of a saved payee: 24 h
    RAISE_LIMITS, // any raise of a limit: 48 h
    SET_GUARDIANS, // add or replace the guardian set: 72 h
    SET_SAFE, // replace the safe account and/or the sheet tip: 14 days
    RECOVERY_GUARDIANS, // k-of-n guardian recovery to a new account: 7 days
    RECOVERY_LOST_KEY, // owner strong key + 1 guardian (72 h), or owner strong key alone if no guardians (14 days)
    ADOPT_KEY_OLD, // adopt a changed chain key, signed by the old pinned key + possession by the new key: 72 h
    ADOPT_KEY_GUARDIANS // adopt a changed chain key by k-of-n guardians: 7 days
}

/// @notice State of a held item.
enum HeldState {
    NONE,
    PENDING,
    EXECUTED,
    CANCELLED
}

/// @notice Reference to a collateral: an asset (id = AssetId) or a pool's LP units (id = PoolId).
struct CollateralRef {
    uint8 id;
    bool isPool;
}

/// @notice An account's everyday limits, all in fUSD base units per rolling day (see ARCHITECTURE section 6.3).
/// @dev 30-day limits are derived: 5 x the daily figure. The everyday swap price-loss limit is derived: 2% of
///      eSwapPerDayUsd per day, 5 x that per 30 days. Defaults (whole fUSD): 100 / 500 / 500 / 0 / 25,000.
///      Hard maxima (whole fUSD): 500 / 2,500 / 5,000 / 1,000,000 / 250,000.
///      eBorrowMaxUsd (P13 A3b; the field keeps its ABI name) is the account's BORROW LIMIT: a borrow by any key is
///      refused (LimitExceeded(5)) if the account's whole debt after it, every debt asset valued at pHi (fUSD at face),
///      exceeds it. Default 0 for every account (KeelParams refuses any other default): borrowing has to be switched
///      on by the owner with the Approver key, and like every raise that waits 48 hours and is cancellable.
struct Limits {
    uint128 eNewPerDayUsd; // wallet key alone, to anyone who is not a saved payee
    uint128 ePayeePerDayUsd; // wallet key alone, to saved payees (all payees together)
    uint128 eSwapPerDayUsd; // wallet key alone, swap and liquidity notional
    uint128 eBorrowMaxUsd; // borrow limit, any key: the account's whole debt after a borrow, debt valued at pHi
    uint128 dailyTotalUsd; // every outflow by any authority, counted at queue time for held items
}

/// @notice Remaining allowances right now (for the app and the Approver's "not part of what you sign" lines).
struct Allowances {
    uint256 eNewDay;
    uint256 eNewMonth;
    uint256 ePayeeDay;
    uint256 ePayeeMonth;
    uint256 eSwapDay;
    uint256 eSwapMonth;
    uint256 eLossDay;
    uint256 eLossMonth;
    uint256 eBorrowLeft;
    uint256 qStrangerDay; // EQ instant value to non-payees (sends, unsaved withdrawals, EQ swap anchor loss): 1,000/day
    uint256 totalDay;
}

/// @notice A held item. The content bytes are emitted in IKeelPolicy.Held and passed back to execute; only the hash
///         is stored.
struct HeldItem {
    address account;
    HeldKind kind;
    HeldState state;
    uint64 queuedAt;
    uint64 readyAt;
    uint64 expiresAt; // 0 = never expires (recovery and settings); outflows expire 7 days after readyAt
    bytes32 contentHash;
}

/// @notice A saved payee.
struct PayeeInfo {
    uint64 activeAt; // 0 = not saved; otherwise the time from which the payee is usable
    uint64 rampEndsAt; // activeAt + 7 days: until then EQ sends to this payee are limited to 2,000 fUSD a day
    bytes32 sealedLabelRef; // keccak256 of the ML-KEM-sealed label ciphertext (IKeelAccounts.MemoSealed)
}

/// @notice Market parameters (KeelParams). Bounds in ARCHITECTURE section 9.
struct MarketParams {
    uint16 r1Bps; // slope below the kink, annual
    uint16 uStarBps; // kink utilisation
    uint32 r2Bps; // slope above the kink, annual (may exceed 100%)
    uint16 reserveFactorBps; // rho
    uint16 cfBps; // collateral factor (borrowing)
    uint16 ltBps; // liquidation threshold
    uint16 ceilingBps; // collateral ceiling (and volatile-debt ceiling) as bps of the pool's kMin24 depth side
    uint16 borrowCapUBps; // utilisation cap for new borrows
    uint16 bufferBps; // cash buffer as bps of pool-owned supply, checked on new borrows
    bool collateralEnabled;
    bool borrowEnabled;
}

/// @notice Pool parameters (KeelParams).
struct PoolParams {
    uint16 feeBps; // total swap fee on input (30)
    uint16 protocolFeeBps; // part of feeBps that goes to the input market's reserve (5)
    uint16 lpCfBps; // LP units as collateral: collateral factor (60)
    uint16 lpLtBps; // LP units as collateral: liquidation threshold (70)
}

/// @notice One market's accounting state (KeelLedger).
struct MarketState {
    uint256 cash; // internal; never balanceOf
    uint256 supplyShares; // S
    uint256 debtShares; // D
    uint256 supplyIndex; // I, Ray
    uint256 borrowIndex; // B, Ray
    uint256 reserve; // protocol reserve, in token base units
    uint256 lossFactor; // Ray, starts at 1e27, only falls through a LossSocialised event
    uint64 lastAccrual; // timestamp
}

/// @notice One pool's state (KeelPools).
struct PoolState {
    AssetId x; // the volatile side; the other side is always fUSD
    uint256 curveX; // x, curve reserve used for pricing
    uint256 curveU; // y, curve reserve used for pricing
    uint256 lpTotal; // L
    uint256 sharesX; // supply shares of X owned by the pool in KeelLedger (sigma X)
    uint256 sharesU; // supply shares of fUSD owned by the pool in KeelLedger (sigma U)
}

/// @notice Oracle view of one pool, as of the current block (computed, not only stored).
struct OracleView {
    uint256 spotWad; // curveU / curveX, pre-trade in this block
    uint256 twapWad; // 30-minute geometric mean
    uint256 pOWad; // speed-limited price
    uint256 low24Wad; // min of pO over the last 25 hourly buckets
    uint256 high24Wad; // max of pO over the last 25 hourly buckets
    uint256 kNow; // curveX * curveU
    uint256 k6h; // 6-hour geometric mean of k
    uint256 kMin24; // min of k over the last 25 hourly buckets
}

/// @notice Result of a guarded swap, for limits accounting in KeelAccounts / KeelPolicy.
struct SwapResult {
    uint256 amountOut;
    uint256 notionalUsd; // fUSD value of the swap (fUSD leg)
    uint256 anchorLossUsd; // (anchor output - actual output) valued in fUSD, floored at 0; excludes the pool fee
}

/// @notice Health of an account (KeelCredit). Both are Bps-scaled (10_000 = 1.00); type(uint256).max if no debt.
struct Health {
    uint256 hCfBps; // sum CF * V / sum C, at the borrow reference
    uint256 hLtBps; // sum LT * V / sum C, at the liquidation reference
}

/// @notice Everything the main screen needs about one account (KeelLens).
struct AccountView {
    bool opened;
    bool closed;
    uint64 sessionUntilBlock;
    uint64 frozenUntil;
    bytes32 pinnedKeyHash;
    bool chainKeyMatches;
    uint256[8] supply; // per AssetId, token base units
    uint256[8] debt; // per AssetId, token base units (rounded up)
    uint256[7] lpUnits; // per PoolId
    uint16 collateralMask; // bit a = asset a enabled; bit 8 + p = pool p LP enabled
    uint256 balanceUsdMid; // everything at the pool mid price, minus debt
    Health health;
    uint256 canBorrowUsd;
    Allowances allowances;
    Limits limits;
    address safeAccount;
    uint8 sheetUsesLeft;
    uint8 guardianK;
    uint8 guardianN;
}

/// @notice Keel constants. Amount constants suffixed _FUSD are whole fUSD and are scaled by 10**fUSD.decimals().
library KeelConstants {
    /// @dev Diana testnet EVM chain id.
    uint256 internal constant CHAIN_DIANA = 9800;
    /// @dev Local Hardhat chain id (tests only; text says "Local test chain").
    uint256 internal constant CHAIN_LOCAL = 31337;

    uint256 internal constant WAD = 1e18;
    uint256 internal constant RAY = 1e27;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant YEAR = 31_536_000;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    uint8 internal constant MAX_ASSETS = 8;
    uint8 internal constant MAX_POOLS = 7;
    uint8 internal constant FUSD = 0; // AssetId of the unit of account

    // Sessions and signatures
    uint64 internal constant MAX_SESSION_BLOCKS = 17_280;
    uint64 internal constant MAX_DEADLINE_AHEAD = 2_520; // EQ and QR texts: about 1 hour at 1.4274 s
    uint64 internal constant MAX_DEADLINE_AHEAD_SLOW = 60_500; // G, A texts: about 24 hours
    uint256 internal constant MAX_TEXT_BYTES = 1_024;

    // Seeding and dust
    uint256 internal constant SEED_UNITS = 1_000; // base units per market and pool, shares to DEAD
    uint256 internal constant MIN_LP_BURN = 1_000; // LP units burned at the first mint
    uint256 internal constant MIN_DEBT_FUSD = 50;
    uint256 internal constant SMALL_DEBT_FULL_FUSD = 100; // below this a liquidation may close 100%
    uint256 internal constant MIN_CLAIM_FUSD = 1;

    // Everyday (E) rules
    uint16 internal constant E_BAND_BPS = 50; // pre-trade spot within 0.5% of pO
    uint16 internal constant E_FILL_BPS = 9_900; // fill >= 99% of the anchor output, net of the pool fee
    uint16 internal constant E_MAX_DEPTH_BPS = 200; // <= 2% of the input-side curve reserve
    uint16 internal constant E_LP_BAND_BPS = 100; // liquidity: spot within [low24, high24] widened by 1%
    uint16 internal constant E_LOSS_OF_SWAP_BPS = 200; // daily anchor-loss limit = 2% of the daily swap limit
    uint16 internal constant E_HEALTH_MIN_BPS = 20_000; // H_CF after >= 2.00 for wallet-key actions with debt
    uint8 internal constant E_CANCELS_PER_30D = 3;
    uint8 internal constant MONTH_MULTIPLIER = 5; // 30-day limit = 5 x daily

    // Strong-key (EQ) rules
    uint16 internal constant Q_MAX_DEPTH_BPS = 1_000; // <= 10% of the input-side curve reserve
    uint256 internal constant Q_STRANGER_PER_DAY_FUSD = 1_000; // instant value to non-payees per rolling day
    uint256 internal constant PAYEE_RAMP_PER_DAY_FUSD = 2_000; // per payee, first 7 days after activation

    // Default limits (whole fUSD) and hard maxima
    uint256 internal constant DEF_E_NEW_FUSD = 100;
    uint256 internal constant DEF_E_PAYEE_FUSD = 500;
    uint256 internal constant DEF_E_SWAP_FUSD = 500;
    uint256 internal constant DEF_BORROW_LIMIT_FUSD = 0; // borrowing is off until the owner raises it (48 h)
    uint256 internal constant DEF_DAILY_TOTAL_FUSD = 25_000;
    uint256 internal constant MAX_E_NEW_FUSD = 500;
    uint256 internal constant MAX_E_PAYEE_FUSD = 2_500;
    uint256 internal constant MAX_E_SWAP_FUSD = 5_000;
    uint256 internal constant MAX_BORROW_LIMIT_FUSD = 1_000_000; // per account; fits KeelPolicy's uint80 at 18 decimals
    uint256 internal constant MAX_DEFAULT_BORROW_LIMIT_FUSD = 0; // KeelParams: no default may switch borrowing on
    uint256 internal constant MAX_DAILY_TOTAL_FUSD = 250_000;

    // Rolling buckets (conservative: a 24 h limit is enforced over 25 hourly buckets, a 30 d limit over 31 daily ones)
    uint8 internal constant HOUR_BUCKETS = 25;
    uint8 internal constant DAY_BUCKETS = 31;

    // Holds and delays (seconds)
    uint64 internal constant HOLD_OUTFLOW = 24 hours;
    uint64 internal constant HOLD_OUTFLOW_EXPIRY = 7 days; // after readyAt
    uint64 internal constant HOLD_PAYEE = 24 hours;
    uint64 internal constant PAYEE_RAMP = 7 days;
    uint64 internal constant HOLD_RAISE = 48 hours;
    uint64 internal constant HOLD_GUARDIANS = 72 hours;
    uint64 internal constant HOLD_SAFE = 14 days;
    uint64 internal constant HOLD_RECOVERY_G = 7 days;
    uint64 internal constant HOLD_LOST_KEY_G = 72 hours;
    uint64 internal constant HOLD_LOST_KEY_ALONE = 14 days;
    uint64 internal constant HOLD_ADOPT_OLD = 72 hours;
    uint64 internal constant HOLD_ADOPT_G = 7 days;
    uint64 internal constant GUARDIAN_FREEZE = 72 hours;
    uint64 internal constant GUARDIAN_FREEZE_COOLDOWN = 30 days;
    uint64 internal constant SHEET_FREEZE = 72 hours;
    uint8 internal constant SHEET_USES = 8;
    uint64 internal constant CLAIM_EXPIRY = 30 days;

    // Guardians
    uint8 internal constant GUARDIANS_MIN_K = 2;
    uint8 internal constant GUARDIANS_MAX_N = 7;

    // Oracle (KeelPools)
    uint8 internal constant OBS_RING = 64;
    uint32 internal constant OBS_SPACING = 360; // at most one ring write per 6 minutes: 64 x 6 min = 6.4 h
    uint32 internal constant TWAP_WINDOW = 1_800;
    uint32 internal constant K_WINDOW = 21_600;
    uint16 internal constant SPEED_LIMIT_BPS = 1_000; // pO moves at most 10% per 30 minutes towards the TWAP
    uint8 internal constant ANCHOR_BUCKETS = 25; // hourly buckets for low24, high24 and kMin24
    uint16 internal constant CALM_BPS = 200; // borrowing: pre-trade spot within 2% of pO

    // Liquidation (KeelCredit)
    uint32 internal constant LIQ_FLAG_DELAY = 1_800; // H < 1 must persist 30 minutes after first noted
    uint16 internal constant LIQ_TARGET_BPS = 11_000; // close only enough to reach health 1.10
    uint16 internal constant LIQ_MAX_SEIZE_BPS = 2_500; // at most 25% of the collateral per call
    uint16 internal constant LIQ_MIN_DISCOUNT_BPS = 200;
    uint16 internal constant LIQ_MAX_DISCOUNT_BPS = 1_000;
    uint16 internal constant POOL_SALE_SLIPPAGE_BPS = 300; // minOut = quote x 0.97
    uint16 internal constant KEEPER_FEE_BPS = 100;
    uint256 internal constant KEEPER_FEE_MIN_CENTS = 50; // 0.50 fUSD
}

// File contracts/app/interfaces/IClaimDesk.sol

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

// File contracts/app/interfaces/IKeelLedger.sol

/// @title IKeelLedger
/// @notice Holds every token and every balance. Per market: internal cash, supply shares, debt shares, supply and
///         borrow indices, reserve, loss factor. Per holder (accounts, pools, escrow, ClaimDesk, DEAD): supply
///         shares, debt shares, collateral flags. Value of s supply shares = s * I * lossFactor / RAY^2.
/// @dev Modules (fixed once by wire(); KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk) may call the
///      mutators; nobody else. Every mutator accrues the market first (first touch per block), reverts Reentrancy
///      while a token transfer is in flight (transient flag), and leaves invariants I1-I5 true. Tokens leave only
///      in withdrawTo (I11). No function lets anyone move a holder's value except the modules, and no admin
///      function exists here (I13). The deployer wires and lists once, then calls seal(); after that it has no power.
interface IKeelLedger {
    /// @notice Tokens flushed from a deposit box were credited (received = measured balance increase).
    event Deposited(address indexed account, AssetId asset, uint256 amount, uint256 repaid);
    /// @notice Debt was repaid.
    event Repaid(address indexed account, address indexed payer, AssetId asset, uint256 amount);
    /// @notice Bad debt beyond the reserve was socialised: every supplier's claim fell pro rata.
    event LossSocialised(AssetId indexed asset, address indexed account, uint256 fromReserve, uint256 socialised, uint256 newLossFactor);
    /// @notice A whole position moved (sheet or recovery).
    event PositionMoved(address indexed from, address indexed to);
    /// @notice Unattributed token balance (balanceOf - cash - reserve) was added to the reserve.
    event ReserveSwept(AssetId indexed asset, uint256 amount);
    /// @notice A market was listed (append-only registry).
    event MarketListed(AssetId indexed asset, address token, string symbol, uint8 decimals);
    /// @notice The deployment was sealed: from this block on no address can list, wire or change anything.
    event DeploymentSealed(uint8 markets);

    // ------------------------------------------------------------------ deployment
    /// @notice One-time wiring of module addresses, by the deployer, before any deposit. Then frozen forever.
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts KeelAccounts.
    /// @param policy KeelPolicy.
    /// @param pools KeelPools.
    /// @param credit KeelCredit (address(0) before M3 deployments).
    /// @param claimDesk ClaimDesk.
    /// @param boxFactory DepositBoxFactory.
    /// @param params KeelParams.
    function wire(address accounts, address policy, address pools, address credit, address claimDesk, address boxFactory, address params)
        external;

    /// @notice List a market: deployer only, ids 0..3 (the launch markets of KeelParams), before the first deposit and
    ///         before {seal}. Seeds SEED_UNITS base units whose shares go to DEAD (tokens supplied by the caller's
    ///         prior transfer to the ledger).
    /// @custom:authority deployer during deployment, never after {seal} (Sealed)
    /// @param token ERC-20 address.
    /// @param symbol printed symbol.
    /// @return asset the new id.
    function listMarket(address token, string calldata symbol) external returns (AssetId asset);

    /// @notice One-shot and irreversible: end the deployment. Requires the ledger wired and every wired module
    ///         (KeelPolicy, KeelPools, KeelCredit) wired in turn. Afterwards no market (here) and no pool
    ///         (KeelPools.listPool reads {isSealed}) can be listed, every wire() already refuses, and the deployer
    ///         address has no power left in any Keel contract (FORMAL_SAFETY C10).
    /// @custom:authority deployer, once (Sealed afterwards)
    function seal() external;

    /// @notice True once {seal} ran.
    /// @custom:authority ANY (view)
    /// @return whether the deployment is sealed.
    function isSealed() external view returns (bool);

    // ------------------------------------------------------------------ deposits
    /// @notice Pull the whole balance of `token` from `owner`'s deposit box and credit it (measured delta). If the
    ///         owner has auto-repay on and debt in that asset, the credit repays first.
    /// @custom:authority ANY
    /// @param owner box owner (must be an open account).
    /// @param asset asset.
    /// @return credited amount credited.
    function flush(address owner, AssetId asset) external returns (uint256 credited);

    /// @notice Add unattributed balance (balanceOf - cash - reserve) to the reserve.
    /// @custom:authority ANY
    /// @param asset asset.
    function sweepToReserve(AssetId asset) external;

    // ------------------------------------------------------------------ module mutators
    /// @notice Move value: burns ceil(amount / v) shares from `from`, credits floor(amount / v) to `to`.
    /// @custom:authority modules only
    /// @param asset asset.
    /// @param from source holder.
    /// @param to destination holder.
    /// @param amount amount in token base units.
    /// @return sharesBurned shares taken from `from`.
    function transferValue(AssetId asset, address from, address to, uint256 amount) external returns (uint256 sharesBurned);

    /// @notice Move an exact number of supply shares (swaps, escrow, LP).
    /// @custom:authority modules only
    /// @param asset asset.
    /// @param from source holder.
    /// @param to destination holder.
    /// @param shares shares.
    function moveShares(AssetId asset, address from, address to, uint256 shares) external;

    /// @notice Burn shares from `holder` and add their value to the market's reserve (protocol share of the swap fee).
    /// @custom:authority KeelPools only
    /// @param asset asset.
    /// @param holder holder.
    /// @param amount amount in token base units (shares burned rounded up).
    function toReserve(AssetId asset, address holder, uint256 amount) external;

    /// @notice Withdraw tokens: burns ceil(amount / v) shares of `from`, cash -= amount, transfers `amount` to `to`
    ///         last. Reverts InsufficientCash if cash < amount.
    /// @custom:authority KeelAccounts, ClaimDesk, KeelCredit (keeper fee as tokens) only
    /// @param asset asset.
    /// @param from holder.
    /// @param to outside recipient.
    /// @param amount amount.
    function withdrawTo(AssetId asset, address from, address to, uint256 amount) external;

    /// @notice Withdraw the value of exactly `shares` supply shares of `from` as tokens to `to` (claim delivery,
    ///         escrow delivery): amount = floor(v(shares)); cash -= amount. Reverts InsufficientCash.
    /// @custom:authority KeelAccounts, ClaimDesk only
    /// @param asset asset.
    /// @param from holder.
    /// @param to outside recipient.
    /// @param shares shares to burn.
    /// @return amount tokens sent.
    function withdrawSharesTo(AssetId asset, address from, address to, uint256 shares) external returns (uint256 amount);

    /// @notice Borrow in place: debt shares += ceil(amount / B), supply shares += floor(amount / v). Cash unchanged.
    /// @dev KeelCredit checks health, ceilings, the utilisation cap and the buffer on projected cash first.
    /// @custom:authority KeelCredit only
    /// @param asset asset.
    /// @param account borrower.
    /// @param amount amount.
    function borrow(AssetId asset, address account, uint256 amount) external;

    /// @notice Repay `account`'s debt from `payer`'s supply: burns ceil(amount / v) supply shares of payer and
    ///         floor(amount / B) debt shares of account (a full repay charges the rounded-up debt).
    /// @custom:authority KeelAccounts, KeelCredit only
    /// @param asset asset.
    /// @param payer holder whose supply pays.
    /// @param account borrower.
    /// @param amount amount (type(uint256).max = all debt).
    /// @return repaid amount repaid.
    function repay(AssetId asset, address payer, address account, uint256 amount) external returns (uint256 repaid);

    /// @notice Set a collateral flag bit (asset a: bit a; pool p: bit 8 + p).
    /// @custom:authority KeelCredit only
    /// @param account account.
    /// @param bit flag bit.
    /// @param on value.
    function setCollateralBit(address account, uint8 bit, bool on) external;

    /// @notice Write off `account`'s remaining debt in `asset`: reserve first, then lower lossFactor pro rata.
    ///         KeelPools.onLoss is called for every pool holding the asset.
    /// @custom:authority KeelCredit only
    /// @param asset asset.
    /// @param account account with no collateral left.
    /// @return socialised amount that lowered the loss factor.
    function socialise(AssetId asset, address account) external returns (uint256 socialised);

    /// @notice Move every supply share of `from` to `to` (LP units move in KeelPools). Refused while `from` has any
    ///         debt (Unhealthy). Debt shares and collateral flags are never moved or merged: `to`'s debt and
    ///         collateral mask are unchanged and its supply only grows.
    /// @custom:authority KeelAccounts only
    /// @param from old holder (no debt).
    /// @param to new holder.
    function movePosition(address from, address to) external;

    // ------------------------------------------------------------------ views (all "as of now": accrued on the fly)
    /// @notice Number of listed markets.
    /// @custom:authority ANY (view)
    /// @return n count.
    function marketCount() external view returns (uint8 n);

    /// @notice Token, symbol, decimals of a listed asset (append-only, never changed).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return token token.
    /// @return symbol symbol.
    /// @return decimals decimals.
    function assetInfo(AssetId asset) external view returns (address token, string memory symbol, uint8 decimals);

    /// @notice Market state accrued to now.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return m state.
    function market(AssetId asset) external view returns (MarketState memory m);

    /// @notice Supply shares and their value now.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param holder holder.
    /// @return shares shares.
    /// @return amount value in token base units, rounded down.
    function supplyOf(AssetId asset, address holder) external view returns (uint256 shares, uint256 amount);

    /// @notice Convert an amount to supply shares at the current (accrued) value.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param amount amount in token base units.
    /// @param roundUp true to round up (amounts taken), false to round down (amounts credited).
    /// @return shares shares.
    function toShares(AssetId asset, uint256 amount, bool roundUp) external view returns (uint256 shares);

    /// @notice Value of `shares` supply shares now, rounded down.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param shares shares.
    /// @return amount amount in token base units.
    function toAmount(AssetId asset, uint256 shares) external view returns (uint256 amount);

    /// @notice Debt shares and debt now (rounded up).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @param account account.
    /// @return shares debt shares.
    /// @return amount debt in token base units, rounded up.
    function debtOf(AssetId asset, address account) external view returns (uint256 shares, uint256 amount);

    /// @notice Collateral flags (bit a = asset a, bit 8 + p = pool p).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return mask flags.
    function collateralMask(address account) external view returns (uint16 mask);

    /// @notice Debt bitmask (bit a = has debt in asset a).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return mask flags.
    function debtMask(address account) external view returns (uint8 mask);

    /// @notice Whether the holder has any supply or debt in any market.
    /// @custom:authority ANY (view)
    /// @param holder holder.
    /// @return any true if a position exists.
    function hasPosition(address holder) external view returns (bool any);

    /// @notice Current supply and borrow rates (annual, Bps) and utilisation.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return supplyRateBps r_s.
    /// @return borrowRateBps r_b.
    /// @return utilisationBps U.
    function rates(AssetId asset) external view returns (uint256 supplyRateBps, uint256 borrowRateBps, uint256 utilisationBps);

    /// @notice Supply shares owned by all pools in this asset, and their value (for the buffer rule).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return amount value now.
    function poolOwnedSupply(AssetId asset) external view returns (uint256 amount);

    /// @notice Market parameters as read from KeelParams (convenience).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return p parameters.
    function marketParams(AssetId asset) external view returns (MarketParams memory p);

    /// @notice True while a token transfer is in flight (other modules check it on their own mutators).
    /// @custom:authority ANY (view)
    /// @return busy flag.
    function inTokenCall() external view returns (bool busy);
}

// File contracts/app/interfaces/IPQCRefs.sol

/// @title IPQCRefs
/// @notice Every Keel contract that calls a QoreChain PQC precompile implements this, holding both addresses as
///         `immutable` values so that the full 20-byte form 0x...0a01 / 0x...0a02 appears in its runtime code (the
///         organiser's "references a PQC precompile address" check; the base library's constants compile to PUSH2).
/// @dev Test R4/W15: eth_getCode of every deployed verifying contract contains both 40-hex-digit addresses.
interface IPQCRefs {
    /// @notice The pqcVerify precompile address held as an immutable (0x0000000000000000000000000000000000000a01).
    /// @custom:authority ANY (view)
    /// @return verifier the address.
    function PQC_VERIFY() external view returns (address verifier);

    /// @notice The pqcKeyStatus precompile address held as an immutable (0x0000000000000000000000000000000000000a02).
    /// @custom:authority ANY (view)
    /// @return keyStatus the address.
    function PQC_KEY_STATUS() external view returns (address keyStatus);
}

// File contracts/app/interfaces/IKeelAccounts.sol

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

// File contracts/app/interfaces/KeelErrors.sol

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

// File contracts/app/ClaimDesk.sol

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

// File node_modules/@openzeppelin/contracts/token/ERC20/IERC20.sol

// OpenZeppelin Contracts (last updated v5.4.0) (token/ERC20/IERC20.sol)

/**
 * @dev Interface of the ERC-20 standard as defined in the ERC.
 */
interface IERC20 {
    /**
     * @dev Emitted when `value` tokens are moved from one account (`from`) to
     * another (`to`).
     *
     * Note that `value` may be zero.
     */
    event Transfer(address indexed from, address indexed to, uint256 value);

    /**
     * @dev Emitted when the allowance of a `spender` for an `owner` is set by
     * a call to {approve}. `value` is the new allowance.
     */
    event Approval(address indexed owner, address indexed spender, uint256 value);

    /**
     * @dev Returns the value of tokens in existence.
     */
    function totalSupply() external view returns (uint256);

    /**
     * @dev Returns the value of tokens owned by `account`.
     */
    function balanceOf(address account) external view returns (uint256);

    /**
     * @dev Moves a `value` amount of tokens from the caller's account to `to`.
     *
     * Returns a boolean value indicating whether the operation succeeded.
     *
     * Emits a {Transfer} event.
     */
    function transfer(address to, uint256 value) external returns (bool);

    /**
     * @dev Returns the remaining number of tokens that `spender` will be
     * allowed to spend on behalf of `owner` through {transferFrom}. This is
     * zero by default.
     *
     * This value changes when {approve} or {transferFrom} are called.
     */
    function allowance(address owner, address spender) external view returns (uint256);

    /**
     * @dev Sets a `value` amount of tokens as the allowance of `spender` over the
     * caller's tokens.
     *
     * Returns a boolean value indicating whether the operation succeeded.
     *
     * IMPORTANT: Beware that changing an allowance with this method brings the risk
     * that someone may use both the old and the new allowance by unfortunate
     * transaction ordering. One possible solution to mitigate this race
     * condition is to first reduce the spender's allowance to 0 and set the
     * desired value afterwards:
     * https://github.com/ethereum/EIPs/issues/20#issuecomment-263524729
     *
     * Emits an {Approval} event.
     */
    function approve(address spender, uint256 value) external returns (bool);

    /**
     * @dev Moves a `value` amount of tokens from `from` to `to` using the
     * allowance mechanism. `value` is then deducted from the caller's
     * allowance.
     *
     * Returns a boolean value indicating whether the operation succeeded.
     *
     * Emits a {Transfer} event.
     */
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

// File node_modules/@openzeppelin/contracts/interfaces/IERC20.sol

// OpenZeppelin Contracts (last updated v5.4.0) (interfaces/IERC20.sol)

// File node_modules/@openzeppelin/contracts/utils/introspection/IERC165.sol

// OpenZeppelin Contracts (last updated v5.4.0) (utils/introspection/IERC165.sol)

/**
 * @dev Interface of the ERC-165 standard, as defined in the
 * https://eips.ethereum.org/EIPS/eip-165[ERC].
 *
 * Implementers can declare support of contract interfaces, which can then be
 * queried by others ({ERC165Checker}).
 *
 * For an implementation, see {ERC165}.
 */
interface IERC165 {
    /**
     * @dev Returns true if this contract implements the interface defined by
     * `interfaceId`. See the corresponding
     * https://eips.ethereum.org/EIPS/eip-165#how-interfaces-are-identified[ERC section]
     * to learn more about how these ids are created.
     *
     * This function call must use less than 30 000 gas.
     */
    function supportsInterface(bytes4 interfaceId) external view returns (bool);
}

// File node_modules/@openzeppelin/contracts/interfaces/IERC165.sol

// OpenZeppelin Contracts (last updated v5.4.0) (interfaces/IERC165.sol)

// File node_modules/@openzeppelin/contracts/interfaces/IERC1363.sol

// OpenZeppelin Contracts (last updated v5.4.0) (interfaces/IERC1363.sol)

/**
 * @title IERC1363
 * @dev Interface of the ERC-1363 standard as defined in the https://eips.ethereum.org/EIPS/eip-1363[ERC-1363].
 *
 * Defines an extension interface for ERC-20 tokens that supports executing code on a recipient contract
 * after `transfer` or `transferFrom`, or code on a spender contract after `approve`, in a single transaction.
 */
interface IERC1363 is IERC20, IERC165 {
    /*
     * Note: the ERC-165 identifier for this interface is 0xb0202a11.
     * 0xb0202a11 ===
     *   bytes4(keccak256('transferAndCall(address,uint256)')) ^
     *   bytes4(keccak256('transferAndCall(address,uint256,bytes)')) ^
     *   bytes4(keccak256('transferFromAndCall(address,address,uint256)')) ^
     *   bytes4(keccak256('transferFromAndCall(address,address,uint256,bytes)')) ^
     *   bytes4(keccak256('approveAndCall(address,uint256)')) ^
     *   bytes4(keccak256('approveAndCall(address,uint256,bytes)'))
     */

    /**
     * @dev Moves a `value` amount of tokens from the caller's account to `to`
     * and then calls {IERC1363Receiver-onTransferReceived} on `to`.
     * @param to The address which you want to transfer to.
     * @param value The amount of tokens to be transferred.
     * @return A boolean value indicating whether the operation succeeded unless throwing.
     */
    function transferAndCall(address to, uint256 value) external returns (bool);

    /**
     * @dev Moves a `value` amount of tokens from the caller's account to `to`
     * and then calls {IERC1363Receiver-onTransferReceived} on `to`.
     * @param to The address which you want to transfer to.
     * @param value The amount of tokens to be transferred.
     * @param data Additional data with no specified format, sent in call to `to`.
     * @return A boolean value indicating whether the operation succeeded unless throwing.
     */
    function transferAndCall(address to, uint256 value, bytes calldata data) external returns (bool);

    /**
     * @dev Moves a `value` amount of tokens from `from` to `to` using the allowance mechanism
     * and then calls {IERC1363Receiver-onTransferReceived} on `to`.
     * @param from The address which you want to send tokens from.
     * @param to The address which you want to transfer to.
     * @param value The amount of tokens to be transferred.
     * @return A boolean value indicating whether the operation succeeded unless throwing.
     */
    function transferFromAndCall(address from, address to, uint256 value) external returns (bool);

    /**
     * @dev Moves a `value` amount of tokens from `from` to `to` using the allowance mechanism
     * and then calls {IERC1363Receiver-onTransferReceived} on `to`.
     * @param from The address which you want to send tokens from.
     * @param to The address which you want to transfer to.
     * @param value The amount of tokens to be transferred.
     * @param data Additional data with no specified format, sent in call to `to`.
     * @return A boolean value indicating whether the operation succeeded unless throwing.
     */
    function transferFromAndCall(address from, address to, uint256 value, bytes calldata data) external returns (bool);

    /**
     * @dev Sets a `value` amount of tokens as the allowance of `spender` over the
     * caller's tokens and then calls {IERC1363Spender-onApprovalReceived} on `spender`.
     * @param spender The address which will spend the funds.
     * @param value The amount of tokens to be spent.
     * @return A boolean value indicating whether the operation succeeded unless throwing.
     */
    function approveAndCall(address spender, uint256 value) external returns (bool);

    /**
     * @dev Sets a `value` amount of tokens as the allowance of `spender` over the
     * caller's tokens and then calls {IERC1363Spender-onApprovalReceived} on `spender`.
     * @param spender The address which will spend the funds.
     * @param value The amount of tokens to be spent.
     * @param data Additional data with no specified format, sent in call to `spender`.
     * @return A boolean value indicating whether the operation succeeded unless throwing.
     */
    function approveAndCall(address spender, uint256 value, bytes calldata data) external returns (bool);
}

// File node_modules/@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol

// OpenZeppelin Contracts (last updated v5.3.0) (token/ERC20/utils/SafeERC20.sol)

/**
 * @title SafeERC20
 * @dev Wrappers around ERC-20 operations that throw on failure (when the token
 * contract returns false). Tokens that return no value (and instead revert or
 * throw on failure) are also supported, non-reverting calls are assumed to be
 * successful.
 * To use this library you can add a `using SafeERC20 for IERC20;` statement to your contract,
 * which allows you to call the safe operations as `token.safeTransfer(...)`, etc.
 */
library SafeERC20 {
    /**
     * @dev An operation with an ERC-20 token failed.
     */
    error SafeERC20FailedOperation(address token);

    /**
     * @dev Indicates a failed `decreaseAllowance` request.
     */
    error SafeERC20FailedDecreaseAllowance(address spender, uint256 currentAllowance, uint256 requestedDecrease);

    /**
     * @dev Transfer `value` amount of `token` from the calling contract to `to`. If `token` returns no value,
     * non-reverting calls are assumed to be successful.
     */
    function safeTransfer(IERC20 token, address to, uint256 value) internal {
        _callOptionalReturn(token, abi.encodeCall(token.transfer, (to, value)));
    }

    /**
     * @dev Transfer `value` amount of `token` from `from` to `to`, spending the approval given by `from` to the
     * calling contract. If `token` returns no value, non-reverting calls are assumed to be successful.
     */
    function safeTransferFrom(IERC20 token, address from, address to, uint256 value) internal {
        _callOptionalReturn(token, abi.encodeCall(token.transferFrom, (from, to, value)));
    }

    /**
     * @dev Variant of {safeTransfer} that returns a bool instead of reverting if the operation is not successful.
     */
    function trySafeTransfer(IERC20 token, address to, uint256 value) internal returns (bool) {
        return _callOptionalReturnBool(token, abi.encodeCall(token.transfer, (to, value)));
    }

    /**
     * @dev Variant of {safeTransferFrom} that returns a bool instead of reverting if the operation is not successful.
     */
    function trySafeTransferFrom(IERC20 token, address from, address to, uint256 value) internal returns (bool) {
        return _callOptionalReturnBool(token, abi.encodeCall(token.transferFrom, (from, to, value)));
    }

    /**
     * @dev Increase the calling contract's allowance toward `spender` by `value`. If `token` returns no value,
     * non-reverting calls are assumed to be successful.
     *
     * IMPORTANT: If the token implements ERC-7674 (ERC-20 with temporary allowance), and if the "client"
     * smart contract uses ERC-7674 to set temporary allowances, then the "client" smart contract should avoid using
     * this function. Performing a {safeIncreaseAllowance} or {safeDecreaseAllowance} operation on a token contract
     * that has a non-zero temporary allowance (for that particular owner-spender) will result in unexpected behavior.
     */
    function safeIncreaseAllowance(IERC20 token, address spender, uint256 value) internal {
        uint256 oldAllowance = token.allowance(address(this), spender);
        forceApprove(token, spender, oldAllowance + value);
    }

    /**
     * @dev Decrease the calling contract's allowance toward `spender` by `requestedDecrease`. If `token` returns no
     * value, non-reverting calls are assumed to be successful.
     *
     * IMPORTANT: If the token implements ERC-7674 (ERC-20 with temporary allowance), and if the "client"
     * smart contract uses ERC-7674 to set temporary allowances, then the "client" smart contract should avoid using
     * this function. Performing a {safeIncreaseAllowance} or {safeDecreaseAllowance} operation on a token contract
     * that has a non-zero temporary allowance (for that particular owner-spender) will result in unexpected behavior.
     */
    function safeDecreaseAllowance(IERC20 token, address spender, uint256 requestedDecrease) internal {
        unchecked {
            uint256 currentAllowance = token.allowance(address(this), spender);
            if (currentAllowance < requestedDecrease) {
                revert SafeERC20FailedDecreaseAllowance(spender, currentAllowance, requestedDecrease);
            }
            forceApprove(token, spender, currentAllowance - requestedDecrease);
        }
    }

    /**
     * @dev Set the calling contract's allowance toward `spender` to `value`. If `token` returns no value,
     * non-reverting calls are assumed to be successful. Meant to be used with tokens that require the approval
     * to be set to zero before setting it to a non-zero value, such as USDT.
     *
     * NOTE: If the token implements ERC-7674, this function will not modify any temporary allowance. This function
     * only sets the "standard" allowance. Any temporary allowance will remain active, in addition to the value being
     * set here.
     */
    function forceApprove(IERC20 token, address spender, uint256 value) internal {
        bytes memory approvalCall = abi.encodeCall(token.approve, (spender, value));

        if (!_callOptionalReturnBool(token, approvalCall)) {
            _callOptionalReturn(token, abi.encodeCall(token.approve, (spender, 0)));
            _callOptionalReturn(token, approvalCall);
        }
    }

    /**
     * @dev Performs an {ERC1363} transferAndCall, with a fallback to the simple {ERC20} transfer if the target has no
     * code. This can be used to implement an {ERC721}-like safe transfer that rely on {ERC1363} checks when
     * targeting contracts.
     *
     * Reverts if the returned value is other than `true`.
     */
    function transferAndCallRelaxed(IERC1363 token, address to, uint256 value, bytes memory data) internal {
        if (to.code.length == 0) {
            safeTransfer(token, to, value);
        } else if (!token.transferAndCall(to, value, data)) {
            revert SafeERC20FailedOperation(address(token));
        }
    }

    /**
     * @dev Performs an {ERC1363} transferFromAndCall, with a fallback to the simple {ERC20} transferFrom if the target
     * has no code. This can be used to implement an {ERC721}-like safe transfer that rely on {ERC1363} checks when
     * targeting contracts.
     *
     * Reverts if the returned value is other than `true`.
     */
    function transferFromAndCallRelaxed(
        IERC1363 token,
        address from,
        address to,
        uint256 value,
        bytes memory data
    ) internal {
        if (to.code.length == 0) {
            safeTransferFrom(token, from, to, value);
        } else if (!token.transferFromAndCall(from, to, value, data)) {
            revert SafeERC20FailedOperation(address(token));
        }
    }

    /**
     * @dev Performs an {ERC1363} approveAndCall, with a fallback to the simple {ERC20} approve if the target has no
     * code. This can be used to implement an {ERC721}-like safe transfer that rely on {ERC1363} checks when
     * targeting contracts.
     *
     * NOTE: When the recipient address (`to`) has no code (i.e. is an EOA), this function behaves as {forceApprove}.
     * Opposedly, when the recipient address (`to`) has code, this function only attempts to call {ERC1363-approveAndCall}
     * once without retrying, and relies on the returned value to be true.
     *
     * Reverts if the returned value is other than `true`.
     */
    function approveAndCallRelaxed(IERC1363 token, address to, uint256 value, bytes memory data) internal {
        if (to.code.length == 0) {
            forceApprove(token, to, value);
        } else if (!token.approveAndCall(to, value, data)) {
            revert SafeERC20FailedOperation(address(token));
        }
    }

    /**
     * @dev Imitates a Solidity high-level call (i.e. a regular function call to a contract), relaxing the requirement
     * on the return value: the return value is optional (but if data is returned, it must not be false).
     * @param token The token targeted by the call.
     * @param data The call data (encoded using abi.encode or one of its variants).
     *
     * This is a variant of {_callOptionalReturnBool} that reverts if call fails to meet the requirements.
     */
    function _callOptionalReturn(IERC20 token, bytes memory data) private {
        uint256 returnSize;
        uint256 returnValue;
        assembly ("memory-safe") {
            let success := call(gas(), token, 0, add(data, 0x20), mload(data), 0, 0x20)
            // bubble errors
            if iszero(success) {
                let ptr := mload(0x40)
                returndatacopy(ptr, 0, returndatasize())
                revert(ptr, returndatasize())
            }
            returnSize := returndatasize()
            returnValue := mload(0)
        }

        if (returnSize == 0 ? address(token).code.length == 0 : returnValue != 1) {
            revert SafeERC20FailedOperation(address(token));
        }
    }

    /**
     * @dev Imitates a Solidity high-level call (i.e. a regular function call to a contract), relaxing the requirement
     * on the return value: the return value is optional (but if data is returned, it must not be false).
     * @param token The token targeted by the call.
     * @param data The call data (encoded using abi.encode or one of its variants).
     *
     * This is a variant of {_callOptionalReturn} that silently catches all reverts and returns a bool instead.
     */
    function _callOptionalReturnBool(IERC20 token, bytes memory data) private returns (bool) {
        bool success;
        uint256 returnSize;
        uint256 returnValue;
        assembly ("memory-safe") {
            success := call(gas(), token, 0, add(data, 0x20), mload(data), 0, 0x20)
            returnSize := returndatasize()
            returnValue := mload(0)
        }
        return success && (returnSize == 0 ? address(token).code.length > 0 : returnValue == 1);
    }
}

// File contracts/app/interfaces/IDepositBox.sol

/// @title IDepositBox
/// @notice A per-account CREATE2 contract that receives tokens from outside wallets ("your deposit address"), so no
///         ERC-20 approval is ever needed (I12). It has no key, so nobody can sign a permit for its tokens.
/// @dev Immutable owner and ledger. sweep() is callable only by KeelLedger.flush, which measures the balance it
///      receives. Native QOR sent to the box is wrapped to WQOR on sweepNative().
interface IDepositBox {
    /// @notice The Keel account credited for this box.
    /// @custom:authority ANY (view)
    /// @return account the owner.
    function owner() external view returns (address account);

    /// @notice Transfer the box's whole balance of `token` to KeelLedger.
    /// @custom:authority KeelLedger only
    /// @param token token.
    /// @return amount the balance the box held before the transfer.
    function sweep(address token) external returns (uint256 amount);

    /// @notice Wrap the box's native QOR into WQOR (held by the box until the next sweep).
    /// @custom:authority ANY
    /// @return amount wrapped amount.
    function wrapNative() external returns (uint256 amount);
}

/// @title IDepositBoxFactory
/// @notice Deploys deposit boxes at deterministic CREATE2 addresses (salt = owner).
interface IDepositBoxFactory {
    /// @notice A box was deployed.
    event BoxDeployed(address indexed owner, address box);

    /// @notice The deterministic box address of `owner` (deployed or not).
    /// @custom:authority ANY (view)
    /// @param owner the account.
    /// @return box address.
    function boxOf(address owner) external view returns (address box);

    /// @notice Deploy the box of `owner` if not yet deployed.
    /// @custom:authority ANY
    /// @param owner the account.
    /// @return box address.
    function deploy(address owner) external returns (address box);

    /// @notice Whether `box` is a box deployed by this factory.
    /// @custom:authority ANY (view)
    /// @param box address.
    /// @return yes true if so.
    function isBox(address box) external view returns (bool yes);
}

// File contracts/app/DepositBox.sol

/// @notice What a box reads from its factory while it is being constructed.
interface IDepositBoxParams {
    /// @notice Owner of the box being deployed (set by the factory for the duration of the CREATE2).
    /// @return owner the account.
    function deployingOwner() external view returns (address owner);
    /// @notice KeelLedger.
    /// @return ledger address.
    function ledger() external view returns (address ledger);
    /// @notice WQOR.
    /// @return wqor address.
    function wqor() external view returns (address wqor);
}

/// @notice The part of WQOR a box uses.
interface IWrapNative {
    /// @notice Wrap msg.value into WQOR for msg.sender.
    function deposit() external payable;
}

/// @title DepositBox
/// @notice "Your deposit address": a per-account contract that receives tokens from outside wallets. It holds no key,
///         approves nothing and can send its tokens to exactly one place, KeelLedger, when the ledger asks (flush).
/// @dev Constructed only by DepositBoxFactory with a constant init code (owner, ledger and WQOR are read from the
///      factory during construction), so the address is CREATE2(factory, salt = owner, keccak(creationCode)).
contract DepositBox is IDepositBox {
    using SafeERC20 for IERC20;

    /// @notice The Keel account credited for this box.
    address public immutable owner;
    /// @notice The only caller of sweep and the only destination of tokens.
    address public immutable ledger;
    /// @notice Wrapped QOR, the token native QOR is wrapped into.
    address public immutable wqor;

    constructor() {
        IDepositBoxParams f = IDepositBoxParams(msg.sender);
        owner = f.deployingOwner();
        ledger = f.ledger();
        wqor = f.wqor();
    }

    /// @notice Accept native QOR (wrap it with wrapNative, then flush WQOR).
    receive() external payable {}

    /// @inheritdoc IDepositBox
    /// @custom:authority KeelLedger only
    function sweep(address token) external returns (uint256 amount) {
        if (msg.sender != ledger) revert Unauthorized();
        amount = IERC20(token).balanceOf(address(this));
        if (amount != 0) IERC20(token).safeTransfer(ledger, amount);
    }

    /// @inheritdoc IDepositBox
    /// @custom:authority ANY (the WQOR stays in this box until the next flush)
    function wrapNative() external returns (uint256 amount) {
        amount = address(this).balance;
        if (amount != 0) IWrapNative(wqor).deposit{value: amount}();
    }
}

// File contracts/app/DepositBoxFactory.sol

/// @title DepositBoxFactory
/// @notice Deploys one DepositBox per account at CREATE2(this, salt = bytes32(uint256(uint160(owner))),
///         keccak256(type(DepositBox).creationCode)). The init code is the same for every owner, so any client can
///         compute a box address offline (BOX_CODE_HASH) before the box exists; tokens sent there early are swept
///         after deployment.
contract DepositBoxFactory is IDepositBoxFactory {
    /// @notice KeelLedger (the only address a box ever sends tokens to).
    address public immutable ledger;
    /// @notice WQOR (what a box wraps native QOR into).
    address public immutable wqor;
    /// @notice keccak256 of the box init code.
    bytes32 public immutable BOX_CODE_HASH;

    mapping(address => bool) internal _isBox;
    address transient _deploying;

    /// @param ledger_ KeelLedger.
    /// @param wqor_ WQOR.
    constructor(address ledger_, address wqor_) {
        ledger = ledger_;
        wqor = wqor_;
        BOX_CODE_HASH = keccak256(type(DepositBox).creationCode);
    }

    /// @inheritdoc IDepositBoxFactory
    /// @custom:authority ANY (view)
    function boxOf(address owner) public view returns (address box) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(uint256(uint160(owner))), BOX_CODE_HASH));
        return address(uint160(uint256(h)));
    }

    /// @inheritdoc IDepositBoxFactory
    /// @custom:authority ANY
    function deploy(address owner) external returns (address box) {
        box = boxOf(owner);
        if (box.code.length != 0) return box;
        if (owner == address(0)) revert BadDestination();
        _deploying = owner;
        new DepositBox{salt: bytes32(uint256(uint160(owner)))}();
        _deploying = address(0);
        _isBox[box] = true;
        emit BoxDeployed(owner, box);
    }

    /// @inheritdoc IDepositBoxFactory
    /// @custom:authority ANY (view)
    function isBox(address box) external view returns (bool yes) {
        return _isBox[box];
    }

    /// @notice Owner of the box under construction (read by the DepositBox constructor; zero otherwise).
    /// @custom:authority ANY (view)
    /// @return owner the account.
    function deployingOwner() external view returns (address owner) {
        return _deploying;
    }
}

// File contracts/app/interfaces/IKeelPolicy.sol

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

// File contracts/app/interfaces/IKeelRender.sol

/// @title IKeelRender
/// @notice Stateless renderer of the ClearText every strong-key and guardian signature covers (ARCHITECTURE
///         section 7). One function produces both the bytes the contracts verify and the text the Approver shows,
///         so the two cannot diverge. Reads only immutables (chain id, KeelLedger address) and KeelLedger's
///         append-only asset registry (token, symbol, decimals per AssetId, never changed once listed), so the text
///         for given calldata is the same in every block.
/// @dev Grammar (frozen; ARCHITECTURE 7.3): ASCII 0x20-0x7E, lines separated by LF (0x0A), no trailing LF,
///      at most 1,024 bytes. Line 1 "KEEL v1 <TAG>", line 2 "Chain <id> (<name>)", line 3 "App <EIP-55>",
///      line 4 "Account <EIP-55>", then the action's fixed fields, then "Nonce <n>" and "Valid until block <b>".
///      The PQAuth.sig bytes inside `call` are never read. Unknown selectors revert.
interface IKeelRender {
    /// @notice Render the text for `call` (full calldata of a signed function of `app`).
    /// @custom:authority ANY (view, pure function of the arguments and immutables)
    /// @param app the verifying contract (KeelAccounts or Guardians); printed on the App line.
    /// @param account the account the action is for; printed on the Account line.
    /// @param call full calldata (selector + ABI arguments) of the call that will carry the signature.
    /// @return text the ClearText bytes.
    function render(address app, address account, bytes calldata call) external view returns (bytes memory text);

    /// @notice Render the NEW KEY POSSESSION text that a new chain key signs during adoption (row 27).
    /// @custom:authority ANY (view)
    /// @param app KeelAccounts.
    /// @param account the account.
    /// @param oldKeyHash keccak256 of the pinned key.
    /// @param newKeyHash keccak256 of the new chain key.
    /// @param nonce the nonce of the adoption.
    /// @param deadlineBlock the deadline of the adoption.
    /// @return text the ClearText bytes.
    function renderNewKey(address app, address account, bytes32 oldKeyHash, bytes32 newKeyHash, uint256 nonce, uint64 deadlineBlock)
        external
        view
        returns (bytes memory text);

    /// @notice Symbol and decimals used for an asset id (as printed).
    /// @custom:authority ANY (view)
    /// @param asset asset id as uint8.
    /// @return symbol e.g. "fUSD".
    /// @return decimals token decimals.
    /// @return token token address.
    function assetInfo(uint8 asset) external view returns (string memory symbol, uint8 decimals, address token);
}

// File contracts/app/interfaces/IKeelParams.sol

/// @title IKeelParams
/// @notice Every Keel parameter, fixed at deployment. Views only: there is no setter, no pause and no brake, so no
///         address can change a parameter after deployment (FORMAL_SAFETY C6). A mistake in a value cannot be
///         corrected either.
/// @dev Launch values (ARCHITECTURE section 9): fUSD R1 6%, U* 80%, R2 100%, rho 10%, CF 80%, LT 85%, ceiling 0,
///      U cap 85%, buffer 30%; fETH and fBTC R1 4%, U* 70%, R2 150%, rho 10%, CF 50%, LT 60%, ceiling 5%, U cap 75%,
///      buffer 30%; WQOR R1 4%, U* 60%, R2 200%, rho 10%, CF 40%, LT 50%, ceiling 2.5%, U cap 75%, buffer 30%.
///      Pools 0..2: fee 30 Bps, protocol share 5 Bps, LP CF 60%, LP LT 70%. Other ids: the zero struct.
interface IKeelParams {
    /// @notice Market parameters (fixed; the zero struct for an id that is not a launch market).
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return p parameters.
    function marketParams(AssetId asset) external view returns (MarketParams memory p);

    /// @notice Pool parameters (fixed; the zero struct for an id that is not a launch pool).
    /// @custom:authority ANY (view)
    /// @param pool pool.
    /// @return p parameters.
    function poolParams(PoolId pool) external view returns (PoolParams memory p);

    /// @notice Default limits for new accounts (fixed).
    /// @custom:authority ANY (view)
    /// @return l limits.
    function defaultLimits() external view returns (Limits memory l);

    /// @notice 10 ** fUSD decimals (scale of every *_FUSD constant).
    /// @custom:authority ANY (view)
    /// @return unit one fUSD in base units.
    function fusdUnit() external view returns (uint256 unit);
}

// File contracts/app/interfaces/IKeelPools.sol

/// @title IKeelPools
/// @notice Constant-product pools (X, fUSD) whose reserves are supply shares owned in KeelLedger, so they earn
///         interest while swaps move shares and never tokens. Owns: curve reserves (x, y), LP units per account,
///         pool-owned share counts, the oracle (64-slot observation ring of cumulative ln p and ln k, the
///         speed-limited price pO, 25 hourly anchor buckets of min/max pO and min k).
/// @dev Every mutator first pokes the oracle (first touch in a block, BEFORE any trade, records the pre-trade
///      state), refuses while KeelLedger.inTokenCall(), and keeps I5 (x*y never decreases on a swap; x <= value of
///      sigmaX, y <= value of sigmaU). Each pool's ledger holder address is poolHolder(p).
interface IKeelPools {
    /// @notice A swap executed.
    event Swapped(address indexed account, PoolId indexed pool, bool buyX, uint256 amountIn, uint256 amountOut, SwapMode mode, uint256 anchorLossUsd);
    /// @notice Liquidity added (lp > 0, add = true) or removed.
    event LiquidityChanged(address indexed account, PoolId indexed pool, bool add, uint256 lp, uint256 amountX, uint256 amountU);
    /// @notice Interest surplus folded into the curve.
    event Folded(PoolId indexed pool, uint256 addX, uint256 addU);
    /// @notice A pool was listed.
    event PoolListed(PoolId indexed pool, AssetId x);

    // ------------------------------------------------------------------ deployment and listing
    /// @notice List the pool (X, fUSD). Deployment only, the three launch pools, before KeelLedger.seal.
    /// @custom:authority deployer during deployment (launch ids 0..2), never after KeelLedger.seal (Sealed)
    /// @param x the volatile asset.
    /// @return p the new pool id.
    function listPool(AssetId x) external returns (PoolId p);

    // ------------------------------------------------------------------ module mutators (KeelAccounts)
    /// @notice Swap for `account` under `mode`'s guard (ARCHITECTURE 8.4). Returns the figures KeelPolicy needs.
    /// @dev EVERYDAY: spot within E_BAND of pO; amountIn <= E_MAX_DEPTH of the input reserve; out >= E_FILL x anchor
    ///      output. STRONG: amountIn <= Q_MAX_DEPTH; out >= minOut. AGENT:
    ///      EVERYDAY price rules, no notional accounting. Fee 0.30% on input: 0.25% stays in the curve, 0.05% goes
    ///      to the input market's reserve.
    /// @custom:authority KeelAccounts only (modes EVERYDAY, STRONG, AGENT)
    /// @param account the account (ledger holder).
    /// @param p pool.
    /// @param buyX true = fUSD in, X out.
    /// @param amountIn input.
    /// @param minOut minimum output.
    /// @param mode guard.
    /// @return r output, notional and anchor loss.
    function swap(address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut, SwapMode mode) external returns (SwapResult memory r);

    /// @notice Add liquidity pro rata to the pool's owned shares (after a fold); curve reserves scale by the same
    ///         fraction. EVERYDAY and STRONG: spot within E_BAND of pO and within [low24, high24] widened by 1%.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param p pool.
    /// @param maxX most X.
    /// @param maxU most fUSD.
    /// @param minLP minimum LP units.
    /// @param mode EVERYDAY or STRONG.
    /// @return lp LP units minted (rounded down).
    /// @return amountX X taken (rounded up).
    /// @return amountU fUSD taken (rounded up).
    /// @return notionalUsd value of the X leg in fUSD.
    function addLiquidity(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd);

    /// @notice Remove liquidity pro rata (after a fold). EVERYDAY: spot within [low24, high24] widened by 1%.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param p pool.
    /// @param lp LP units.
    /// @param minX minimum X.
    /// @param minU minimum fUSD.
    /// @param mode EVERYDAY or STRONG.
    /// @return amountX X credited (rounded down).
    /// @return amountU fUSD credited (rounded down).
    /// @return notionalUsd value of the X leg in fUSD.
    function removeLiquidity(address account, PoolId p, uint256 lp, uint256 minX, uint256 minU, SwapMode mode)
        external
        returns (uint256 amountX, uint256 amountU, uint256 notionalUsd);

    /// @notice Move all LP units of `from` to `to` (sheet and recovery moves).
    /// @custom:authority KeelAccounts only
    /// @param from old account.
    /// @param to new account.
    function moveLP(address from, address to) external;

    // ------------------------------------------------------------------ module mutators (KeelCredit)
    /// @notice Liquidation pool sale: sell `amountIn` of the borrower's collateral side into pool p and credit the
    ///         output to the borrower (KeelCredit then repays from it). Refuses if out < minOut.
    /// @custom:authority KeelCredit only
    /// @param account borrower (ledger holder).
    /// @param p pool.
    /// @param sellX true = sell X for fUSD.
    /// @param amountIn input.
    /// @param minOut minimum output (quote at the liquidation reference x 0.97).
    /// @return amountOut output.
    function liquidationSale(address account, PoolId p, bool sellX, uint256 amountIn, uint256 minOut) external returns (uint256 amountOut);

    /// @notice Burn `lp` LP units of `account` pro rata into its balance (liquidation of LP collateral).
    /// @custom:authority KeelCredit only
    /// @param account borrower.
    /// @param p pool.
    /// @param lp LP units.
    /// @return amountX X credited.
    /// @return amountU fUSD credited.
    function liquidationUnwind(address account, PoolId p, uint256 lp) external returns (uint256 amountX, uint256 amountU);

    /// @notice Move LP units between accounts (mode A liquidation of LP collateral).
    /// @custom:authority KeelCredit only
    /// @param p pool.
    /// @param from borrower.
    /// @param to liquidator.
    /// @param lp LP units.
    function transferLP(PoolId p, address from, address to, uint256 lp) external;

    /// @notice After a LossSocialised on `asset`: scale down the curve of every pool whose curve reserve now exceeds
    ///         the value of its owned shares, keeping the price (x and y scaled by the same factor).
    /// @custom:authority KeelLedger only
    /// @param asset the asset whose loss factor fell.
    function onLoss(AssetId asset) external;

    // ------------------------------------------------------------------ permissionless
    /// @notice Record the oracle observation for this block if not yet recorded (no trade).
    /// @custom:authority ANY
    /// @param p pool.
    function poke(PoolId p) external;

    /// @notice Fold interest surplus into the curve: fx = min(surplusX, surplusU * x / y), fu = fx * y / x.
    /// @custom:authority ANY
    /// @param p pool.
    function fold(PoolId p) external;

    // ------------------------------------------------------------------ views
    /// @notice Number of listed pools.
    /// @custom:authority ANY (view)
    /// @return n count.
    function poolCount() external view returns (uint8 n);

    /// @notice Pool state.
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return s state.
    function pool(PoolId p) external view returns (PoolState memory s);

    /// @notice Pool id for asset X (reverts NoLiquidity if none).
    /// @custom:authority ANY (view)
    /// @param x asset.
    /// @return p pool.
    function poolOf(AssetId x) external view returns (PoolId p);

    /// @notice The ledger holder address of pool p (a fixed pseudo-address derived from the pool id).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return holder address.
    function poolHolder(PoolId p) external view returns (address holder);

    /// @notice Oracle values as of now (as if poked; pure function of stored state and block.timestamp).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return o oracle view.
    function oracle(PoolId p) external view returns (OracleView memory o);

    /// @notice LP units of an account.
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @param account account.
    /// @return lp units.
    function lpOf(PoolId p, address account) external view returns (uint256 lp);

    /// @notice Quote a swap with no guard (for the app; not used for authority).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @param buyX direction.
    /// @param amountIn input.
    /// @return amountOut output.
    function quote(PoolId p, bool buyX, uint256 amountIn) external view returns (uint256 amountOut);
}

// File contracts/app/interfaces/IKeelCredit.sol

/// @title IKeelCredit
/// @notice Borrowing and liquidation. Owns: ceiling usage per asset (collateral side and volatile-debt side),
///         each account's ceiling attribution snapshot, the liquidation "first noted unhealthy" timestamps.
///         Computes exit value, health and liquidation size with RiskLib (ARCHITECTURE section 8.5).
/// @dev Reads oracle values from KeelPools.oracle() and positions from KeelLedger. Calls KeelLedger.borrow /
///      repay / setCollateralBit / socialise and KeelPools.liquidationSale / liquidationUnwind / transferLP.
interface IKeelCredit {
    /// @notice A borrow executed.
    event Borrowed(address indexed account, AssetId asset, uint256 amount, Authority by, uint256 hCfBpsAfter);
    /// @notice A collateral flag changed.
    event CollateralSet(address indexed account, uint8 id, bool isPool, bool on);
    /// @notice An account was first noted unhealthy (H_LT < 1 at the liquidation reference).
    event UnhealthyNoted(address indexed account, uint64 at, uint256 hLtBps);
    /// @notice A liquidation slice executed.
    event Liquidated(
        address indexed account,
        address indexed liquidator,
        AssetId debt,
        uint8 collateralId,
        bool isPool,
        uint256 repaid,
        uint256 seized,
        uint256 hLtBpsAfter
    );

    // ------------------------------------------------------------------ KeelAccounts only
    /// @notice Borrow after all checks (ARCHITECTURE 8.5): E: eDebt + value <= eBorrowMax and H_CF after >= 2.00;
    ///         EQ: H_CF after >= 1.00; both: listed and borrowEnabled, calm market on every pool of the
    ///         account's enabled collateral and debt, collateral ceilings, volatile-debt ceiling, utilisation cap and
    ///         buffer on projected cash, debt after >= 50 fUSD equivalent.
    /// @custom:authority KeelAccounts only (after E or EQ)
    /// @param account borrower.
    /// @param asset asset.
    /// @param amount amount.
    /// @param by E or EQ.
    function borrow(address account, AssetId asset, uint256 amount, Authority by) external;

    /// @notice Enable or disable a collateral. Disabling requires H_CF after >= 2.00 (E) or >= 1.00 (EQ).
    /// @custom:authority KeelAccounts only (after E or EQ)
    /// @param account account.
    /// @param c collateral.
    /// @param on value.
    /// @param by E or EQ.
    function setCollateral(address account, CollateralRef calldata c, bool on, Authority by) external;

    /// @notice Require that `account` is healthy enough after a value-reducing action, and refresh its ceiling
    ///         attribution. No-op if the account has no debt.
    /// @custom:authority KeelAccounts only
    /// @param account account.
    /// @param minHCfBps 20,000 (E) or 10,000 (EQ).
    function requireHealthAfter(address account, uint256 minHCfBps) external;

    /// @notice Liquidate one slice (ARCHITECTURE 8.6). Eligible: H_LT < 1 at the liquidation reference, noted at
    ///         least 30 minutes ago and still < 1. Size: enough to reach
    ///         H_LT = 1.10 at the marginal oracle price of the seized slice, at most 25% of that collateral per
    ///         call, 100% if the debt is below 100 fUSD. The only mode is a pool sale: the seized collateral is sold
    ///         into the pool with minOut = quote x 0.97 and the proceeds repay the debt; the caller is paid 1% of the
    ///         repaid value, at least 0.50 fUSD. No account's balance ever repays another account's debt (the
    ///         repay-and-take mode and liquidator mode were deleted: FORMAL_SAFETY C2).
    /// @custom:authority KeelAccounts only
    /// @param liquidator msg.sender of KeelAccounts.liquidate.
    /// @param account borrower.
    /// @param debt debt asset.
    /// @param c collateral.
    /// @param maxRepay bound.
    /// @return repaid amount repaid.
    function liquidate(address liquidator, address account, AssetId debt, CollateralRef calldata c, uint256 maxRepay)
        external
        returns (uint256 repaid);

    /// @notice Repay with an agent swap's proceeds (M5): the swap was done by KeelAccounts in AGENT mode.
    /// @custom:authority KeelAccounts only
    /// @param account account.
    /// @param asset debt asset.
    /// @param amount amount.
    /// @return repaid amount repaid.
    function repayFor(address account, AssetId asset, uint256 amount) external returns (uint256 repaid);

    // ------------------------------------------------------------------ permissionless
    /// @notice Record that `account` is unhealthy now (H_LT < 1 at the liquidation reference), or clear the record
    ///         if it is healthy. Never reverts on either outcome.
    /// @custom:authority ANY
    /// @param account account.
    /// @return unhealthy true if H_LT < 1 now.
    function noteUnhealthy(address account) external returns (bool unhealthy);

    /// @notice Socialise the remaining debt of an account that has no collateral left.
    /// @custom:authority ANY
    /// @param account account.
    /// @param asset debt asset.
    /// @return socialised amount that lowered the loss factor.
    function socialise(address account, AssetId asset) external returns (uint256 socialised);

    // ------------------------------------------------------------------ views
    /// @notice Health now (borrow reference for hCf, liquidation reference for hLt).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return h health.
    function healthOf(address account) external view returns (Health memory h);

    /// @notice How much more fUSD-equivalent the account can borrow with EQ (to H_CF = 1) and with E (to 2.00 and
    ///         the eBorrow limit), ignoring ceilings and caps.
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return eqUsd strong-key capacity.
    /// @return eUsd wallet-key capacity.
    function borrowCapacity(address account) external view returns (uint256 eqUsd, uint256 eUsd);

    /// @notice Ceiling and usage for asset `a` (collateral side and volatile-debt side), fUSD base units.
    /// @custom:authority ANY (view)
    /// @param a asset.
    /// @return collateralCeilingUsd ceiling for debt backed by `a`.
    /// @return collateralUsedUsd attributed usage.
    /// @return debtCeiling ceiling for debt IN `a` (token base units; 0 for fUSD = none).
    /// @return debtUsed outstanding debt in `a`.
    function ceilings(AssetId a)
        external
        view
        returns (uint256 collateralCeilingUsd, uint256 collateralUsedUsd, uint256 debtCeiling, uint256 debtUsed);

    /// @notice When the account was first noted unhealthy (0 = not noted).
    /// @custom:authority ANY (view)
    /// @param account account.
    /// @return at timestamp.
    function notedAt(address account) external view returns (uint64 at);

    /// @notice Savers' stated maximum loss from manipulation in market `a` (bad debt in a market is socialised only
    ///         in that market). fUSD: sum over volatile X of the collateral ceiling of X, minus the fUSD reserve.
    ///         Volatile X: the debt ceiling of X, minus X's reserve. Floored at 0.
    /// @custom:authority ANY (view)
    /// @param a market.
    /// @return maxLoss the bound shown on the Earn screen, in token base units of `a`.
    function statedMaxLoss(AssetId a) external view returns (uint256 maxLoss);
}

// File contracts/base/QorePQC.sol

/// @title QorePQC
/// @notice Fail-closed wrapper for the QoreChain post-quantum precompiles (Diana testnet, EVM chain 9800).
/// @dev ABI as measured on Diana (see docs/BASE.md):
///        pqcVerify(bytes pubkey, bytes signature, bytes message) -> bool          at 0x...0a01
///        pqcKeyStatus(address) -> (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven) at 0x...0a02
///      Pure ML-DSA-87 with an empty context is what verifies. On mainnet both addresses answer with SUCCESS and EMPTY
///      return data, and the two precompiles answer each other's selectors with zero words, so every answer is checked
///      strictly: a call that fails, returns anything other than exactly 32 bytes, or returns a word other than 0 or 1
///      reverts with {PrecompileUnavailable}. There is no try/catch anywhere, and "unavailable" is never mapped to
///      true or false.
library QorePQC {
    /// @dev pqcVerify precompile address (compile-time constant).
    address internal constant VERIFY = 0x0000000000000000000000000000000000000a01;
    /// @dev pqcKeyStatus precompile address (compile-time constant).
    address internal constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;

    /// @dev ML-DSA-87 public key length in bytes.
    uint256 internal constant PK_LEN = 2592;
    /// @dev ML-DSA-87 signature length in bytes.
    uint256 internal constant SIG_LEN = 4627;
    /// @dev algorithmId reported by pqcKeyStatus for ML-DSA-87 (the REST API calls it "dilithium5").
    uint8 internal constant ALG_ML_DSA_87 = 1;
    /// @dev Gas that must remain before calling the verifier: above 64/63 * 175,254 (measured upper bound on the
    ///      precompile's execution gas, itself bounded via the calldata floor) plus call overhead.
    uint256 internal constant MIN_GAS = 260_000;

    bytes4 internal constant VERIFY_SELECTOR = bytes4(keccak256("pqcVerify(bytes,bytes,bytes)")); // 0xf52bde0a
    bytes4 internal constant KEY_STATUS_SELECTOR = bytes4(keccak256("pqcKeyStatus(address)")); // 0x850dfe51

    /// @notice The precompile failed, is inactive (empty return data), or returned a malformed answer.
    error PrecompileUnavailable();
    /// @notice Public key or signature has the wrong length.
    error BadLength();
    /// @notice Less than MIN_GAS remained when the verifier was about to be called.
    error LowGas();
    /// @notice The signature did not verify (used by {requireValid}).
    error InvalidSignature();
    /// @notice The account has no usable ML-DSA-87 key registered with proven possession.
    error NoPqKey();

    /// @notice Verify an ML-DSA-87 signature through the precompile; calldata key and signature.
    /// @dev Returns false only for a clean 32-byte zero word. Everything else that is not a clean 32-byte one reverts.
    /// @param pk 2,592-byte public key.
    /// @param sig 4,627-byte signature.
    /// @param m message that was signed (pure ML-DSA, empty context).
    /// @return valid true iff the precompile answered with the 32-byte word 1.
    function verify(bytes calldata pk, bytes calldata sig, bytes memory m) internal view returns (bool valid) {
        if (pk.length != PK_LEN || sig.length != SIG_LEN) revert BadLength();
        return _call(abi.encodeWithSelector(VERIFY_SELECTOR, pk, sig, m));
    }

    /// @notice Same as {verify} for memory arguments.
    /// @param pk 2,592-byte public key.
    /// @param sig 4,627-byte signature.
    /// @param m message that was signed.
    /// @return valid true iff the precompile answered with the 32-byte word 1.
    function verifyMemory(bytes memory pk, bytes memory sig, bytes memory m) internal view returns (bool valid) {
        if (pk.length != PK_LEN || sig.length != SIG_LEN) revert BadLength();
        return _call(abi.encodeWithSelector(VERIFY_SELECTOR, pk, sig, m));
    }

    /// @notice {verify} that reverts with {InvalidSignature} instead of returning false.
    /// @param pk 2,592-byte public key.
    /// @param sig 4,627-byte signature.
    /// @param m message that was signed.
    function requireValid(bytes calldata pk, bytes calldata sig, bytes memory m) internal view {
        if (!verify(pk, sig, m)) revert InvalidSignature();
    }

    /// @notice Read the key registered for `account` and require a usable ML-DSA-87 key.
    /// @dev Requires: call success, at least 160 bytes returned, registered, algorithmId == 1, possessionProven, and
    ///      a 2,592-byte key. A malformed ABI payload makes abi.decode revert (still fail-closed).
    /// @param account address whose key is read.
    /// @return pk the registered 2,592-byte public key.
    function registeredKey(address account) internal view returns (bytes memory pk) {
        (bool ok, bytes memory ret) = KEY_STATUS.staticcall(abi.encodeWithSelector(KEY_STATUS_SELECTOR, account));
        if (!ok || ret.length < 160) revert PrecompileUnavailable();
        (bool registered, uint8 alg, bytes memory k, bool proven) = abi.decode(ret, (bool, uint8, bytes, bool));
        if (!(registered && alg == ALG_ML_DSA_87 && proven && k.length == PK_LEN)) revert NoPqKey();
        return k;
    }

    function _call(bytes memory data) private view returns (bool) {
        if (gasleft() < MIN_GAS) revert LowGas();
        (bool ok, bytes memory ret) = VERIFY.staticcall(data);
        if (!ok || ret.length != 32) revert PrecompileUnavailable();
        uint256 v = abi.decode(ret, (uint256));
        if (v > 1) revert PrecompileUnavailable();
        return v == 1;
    }
}

// File contracts/app/lib/PQGate.sol

/// @title PQGate
/// @notice The single strong-key check of Keel (ARCHITECTURE 2.1, 6.1 "Q"): the signature must verify, through the
///         pqcVerify precompile, over the text the contract rendered, under the key registered on chain for the
///         account, and that key must be the one pinned at open(). Built only from contracts/base/QorePQC.sol,
///         reused verbatim, so every precompile answer is read fail-closed: empty, short, long, non-boolean or
///         reverting answers revert PrecompileUnavailable; less than 260,000 gas left reverts LowGas; a missing,
///         non-ML-DSA-87 or unproven key reverts NoPqKey; wrong lengths revert BadLength.
/// @dev Every function either returns normally (the signature is valid) or reverts. There is no boolean result a
///      caller could forget to check, and no path that maps "unavailable" to valid.
///      Order inside {verifyAccount}: pqcKeyStatus (fail-closed) -> keccak256(pk) == pinnedHash (KeyChanged) ->
///      pqcVerify (BadSignature). The caller renders the text before calling (A6.1 "Q").
library PQGate {
    /// @notice Read the account's chain key (pqcKeyStatus, fail-closed) and require that it is the pinned key.
    /// @param account the account.
    /// @param pinnedHash keccak256 of the key pinned at open() (bytes32(0) never matches).
    /// @return pk the 2,592-byte registered key.
    function pinnedKey(address account, bytes32 pinnedHash) internal view returns (bytes memory pk) {
        pk = QorePQC.registeredKey(account);
        if (keccak256(pk) != pinnedHash) revert KeyChanged();
    }

    /// @notice Verify `sig` over `text` under the account's registered key, which must equal the pinned key.
    /// @param account the account whose pqcKeyStatus key is used.
    /// @param pinnedHash keccak256 of the pinned key.
    /// @param text the rendered ClearText (the exact bytes signed).
    /// @param sig the 4,627-byte ML-DSA-87 signature.
    function verifyAccount(address account, bytes32 pinnedHash, bytes memory text, bytes calldata sig) internal view {
        bytes memory pk = pinnedKey(account, pinnedHash);
        if (!QorePQC.verifyMemory(pk, sig, text)) revert BadSignature();
    }

    /// @notice Verify `sig` over `text` under a key supplied in calldata, which must hash to `pinnedHash`
    ///         (the paths of row 27a and row 38, where the chain key differs from the pinned one).
    /// @dev A supplied key that does not hash to the pinned hash reverts KeyChanged: it is not the pinned key.
    /// @param pk the supplied 2,592-byte key.
    /// @param pinnedHash keccak256 the key must have.
    /// @param text the rendered ClearText.
    /// @param sig the 4,627-byte signature.
    function verifyWithKey(bytes calldata pk, bytes32 pinnedHash, bytes memory text, bytes calldata sig) internal view {
        if (keccak256(pk) != pinnedHash) revert KeyChanged();
        if (!QorePQC.verify(pk, sig, text)) revert BadSignature();
    }

    /// @notice Verify `sig` over `text` under a key already read and checked (e.g. the new key's possession
    ///         signature during adoption, read with QorePQC.registeredKey by the caller).
    /// @param pk the 2,592-byte key.
    /// @param text the rendered ClearText.
    /// @param sig the 4,627-byte signature.
    function verifyKey(bytes memory pk, bytes memory text, bytes calldata sig) internal view {
        if (!QorePQC.verifyMemory(pk, sig, text)) revert BadSignature();
    }
}

/// @title PQCRefs
/// @notice The IPQCRefs pattern: both precompile addresses held as `immutable` values, so the full 20-byte forms
///         0x0000000000000000000000000000000000000a01 and ...0a02 appear (zero-padded to 32 bytes) in the runtime
///         code of every contract that inherits this. QorePQC's own constants compile to PUSH2 0x0a01 / 0x0a02, which
///         the organiser's "references a PQC precompile address" bytecode check may miss (DEPLOY_RUNBOOK, "Verified").
/// @dev Inherit it in every contract that calls a PQC precompile (KeelAccounts, Guardians,
///      KeelRender). The calls themselves still go through QorePQC's constants; the immutables are read
///      only by the getters, which is what keeps them in the runtime code. Checked by
///      pqgate.full_width_addresses_in_runtime_code on eth_getCode (immutables are filled in at deployment, so the
///      artifact's deployedBytecode shows zeros where they go).
abstract contract PQCRefs is IPQCRefs {
    /// @inheritdoc IPQCRefs
    /// @custom:authority ANY (view)
    address public immutable PQC_VERIFY;
    /// @inheritdoc IPQCRefs
    /// @custom:authority ANY (view)
    address public immutable PQC_KEY_STATUS;

    constructor() {
        PQC_VERIFY = QorePQC.VERIFY;
        PQC_KEY_STATUS = QorePQC.KEY_STATUS;
    }
}

// File contracts/app/lib/AccountsStorage.sol

/// @title AccountsStorage
/// @notice KeelAccounts' state in one ERC-7201 namespaced struct (ARCHITECTURE 11), so that a later
///         `KeelAccountsExt`, reached by delegatecall, would read and write the same slots. A1 does not need the split
///         (see the size report); the layout is fixed from day one anyway.
/// @dev Namespace id "keel.storage.KeelAccounts":
///      SLOT = keccak256(abi.encode(uint256(keccak256("keel.storage.KeelAccounts")) - 1)) & ~bytes32(uint256(0xff)).
///      Field order is part of the layout: append only.
library AccountsStorage {
    /// @dev Per account. Slot 0: pinned key hash. Slot 1: sessionUntil (bytes 0-7), frozenUntil (8-15),
    ///      opened (16), closed (17).
    struct Account {
        bytes32 pinnedKeyHash; // keccak256 of the ML-DSA-87 key pinned at open() (0 = not open)
        uint64 sessionUntil; // last block of the Keel session (0 = none)
        uint64 frozenUntil; // timestamp; type(uint64).max = until the owner unfreezes
        bool opened;
        bool closed; // closed by a recovery move (A4); never reopened
    }

    /// @dev The whole state of KeelAccounts.
    struct Layout {
        mapping(address => Account) accounts;
        mapping(address => mapping(uint256 => uint256)) nonceWords; // account => word (nonce >> 8) => used bits
        mapping(address => mapping(bytes32 => bool)) retiredKey; // account => key hash retired by an adoption (A4)
        mapping(address => mapping(address => bool)) safeAccepts; // safe account => account => accepted (acceptAsSafe)
    }

    /// @dev keccak256(abi.encode(uint256(keccak256("keel.storage.KeelAccounts")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant SLOT = 0x2236a0bce012f8e83cbd863a2ac9578a5187db38dd461ec1e1dddc9a835d0b00;

    /// @notice The namespaced storage struct.
    function layout() internal pure returns (Layout storage l) {
        bytes32 s = SLOT;
        assembly ("memory-safe") {
            l.slot := s
        }
    }
}

// File contracts/app/KeelAccountsExt.sol

/// @dev KeelPools' extended oracle view (KeelPools.OracleExt, same ABI layout).
struct PoolsOracleExt {
    uint256 low7dWad;
    uint256 high7dWad;
    uint256 kMin7d;
    uint256 peakWad;
    uint256 floorWad;
    uint256 pHiWad;
    uint256 pLoWad;
    int256 lnPO;
    uint256 bornAt;
    uint256 lastTs;
}

/// @dev The two KeelPools functions KeelAccounts needs that are not in the frozen IKeelPools.
interface IPoolsExt {
    function oracleExt(PoolId p) external view returns (PoolsOracleExt memory e);
    function addLiquidityEx(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd, uint256 anchorLossUsd);
}

/// @dev The one KeelPolicy function KeelAccounts needs that is not in the frozen IKeelPolicy (a pure helper).
interface IPolicyValuation {
    function outflowValueUsd(uint256 amount, uint256 spotWad, uint256 pOWad, uint256 high24Wad)
        external
        pure
        returns (uint256);
}

/// @dev The one KeelCredit function KeelAccounts needs that is not in the frozen IKeelCredit (raise-only refresh).
interface ICreditAttribution {
    function refreshAttribution(address account) external;
}

/// @dev The module addresses of one Keel deployment, shared by KeelAccounts and its KeelAccountsExt.
struct Modules {
    address ledger;
    address policy;
    address render;
    address pools;
    address credit;
    address claimDesk;
    address guardians;
    address params;
}

/// @title KeelAccountsBase
/// @notice What KeelAccounts and its extension share: the module immutables, the events of IKeelAccounts, the
///         re-entrancy lock and the authority gate (A6.1). State lives only in AccountsStorage (ERC-7201) and in the
///         transient lock (same slot in both), so code run in KeelAccounts' context by delegatecall (KeelAccountsExt)
///         reads and writes exactly KeelAccounts' state.
abstract contract KeelAccountsBase is PQCRefs {
    // ------------------------------------------------------------------ events (exactly those of IKeelAccounts)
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
    /// @notice `safeAccount` accepted or stopped accepting `account` naming it as its safe account.
    event SafeAccepted(address indexed safeAccount, address indexed account, bool on);

    // ------------------------------------------------------------------ errors
    /// @notice The function belongs to a later phase (A2-A5) and is not part of this deployment.
    /// @param selector the selector called.
    error PhaseNotDeployed(bytes4 selector);

    // ------------------------------------------------------------------ authority flags (internal)
    uint8 internal constant CHECK_FREEZE = 1; // EQ: refuse while frozen (rows marked Fz)
    uint8 internal constant STRONG_ONLY = 2; // EQ only: an empty signature reverts PhoneKeyRequired

    uint256 internal constant E_HEALTH_BPS = 20_000;
    uint256 internal constant EQ_HEALTH_BPS = 10_000;

    // ------------------------------------------------------------------ modules (immutable)
    /// @notice KeelLedger.
    IKeelLedger public immutable LEDGER;
    /// @notice KeelPolicy.
    IKeelPolicy public immutable POLICY;
    /// @notice KeelRender.
    IKeelRender public immutable RENDER;
    /// @notice KeelPools (address(0) before M2).
    IKeelPools public immutable POOLS;
    /// @notice KeelCredit (address(0) before M3).
    IKeelCredit public immutable CREDIT;
    /// @notice ClaimDesk.
    IClaimDesk public immutable DESK;
    /// @notice Guardians (address(0) before M4).
    address public immutable GUARDIANS;
    /// @notice KeelParams.
    IKeelParams public immutable PARAMS;
    /// @notice One fUSD in base units (KeelParams.fusdUnit at deployment).
    uint256 public immutable UNIT;

    bool internal transient _entered;

    /// @dev Records the module addresses (immutables). Every check of a deployment lives in KeelAccounts' constructor.
    constructor(Modules memory m) {
        LEDGER = IKeelLedger(m.ledger);
        POLICY = IKeelPolicy(m.policy);
        RENDER = IKeelRender(m.render);
        POOLS = IKeelPools(m.pools);
        CREDIT = IKeelCredit(m.credit);
        DESK = IClaimDesk(m.claimDesk);
        GUARDIANS = m.guardians;
        PARAMS = IKeelParams(m.params);
        UNIT = m.params == address(0) ? 0 : IKeelParams(m.params).fusdUnit();
    }

    /// @dev Chain id seen by the constructor; a test harness overrides it to simulate other chains.
    function _chainId() internal view virtual returns (uint256) {
        return block.chainid;
    }

    modifier nonReentrant() {
        if (_entered) revert Reentrancy();
        _entered = true;
        _;
        _entered = false;
    }

    // ================================================================== internals: authority

    function _acct(address account) internal view returns (AccountsStorage.Account storage) {
        return AccountsStorage.layout().accounts[account];
    }

    function _requireOpen(AccountsStorage.Account storage s) internal view {
        if (!s.opened || s.closed) revert NotOpen();
    }

    /// @dev The single E/EQ gate (A6.1). M is implied: callers pass msg.sender. Order:
    ///      O, then for an empty signature F and S (E; PhoneKeyRequired if STRONG_ONLY), else F if CHECK_FREEZE and Q.
    function _authorize(address account, PQAuth calldata a, uint8 flags) internal returns (Authority) {
        AccountsStorage.Account storage s = _acct(account);
        _requireOpen(s);
        if (a.sig.length == 0) {
            if (flags & STRONG_ONLY != 0) {
                if (flags & CHECK_FREEZE != 0 && block.timestamp < s.frozenUntil) revert AccountFrozen();
                revert PhoneKeyRequired();
            }
            if (block.timestamp < s.frozenUntil) revert AccountFrozen();
            if (block.number > s.sessionUntil) revert NoSession();
            return Authority.E;
        }
        if (flags & CHECK_FREEZE != 0 && block.timestamp < s.frozenUntil) revert AccountFrozen();
        _strong(account, s.pinnedKeyHash, a, false);
        return Authority.EQ;
    }

    /// @dev E without a PQAuth argument (postMemo): O F S.
    function _walletKey(address account) internal view {
        AccountsStorage.Account storage s = _acct(account);
        _requireOpen(s);
        if (block.timestamp < s.frozenUntil) revert AccountFrozen();
        if (block.number > s.sessionUntil) revert NoSession();
    }

    /// @dev Q (A6.1), in this exact order: deadline, horizon, nonce, key, render, verify. `pinning` (open only)
    ///      accepts the registered key as it is and returns its hash; otherwise the key must hash to `pinned`.
    function _strong(address account, bytes32 pinned, PQAuth calldata a, bool pinning) internal returns (bytes32) {
        uint64 deadline = a.deadlineBlock;
        if (deadline < block.number) revert Expired();
        if (deadline > block.number + KeelConstants.MAX_DEADLINE_AHEAD) revert DeadlineTooFar();
        _useNonce(account, a.nonce);
        bytes memory pk = pinning ? QorePQC.registeredKey(account) : PQGate.pinnedKey(account, pinned);
        bytes memory text = RENDER.render(address(this), account, msg.data);
        PQGate.verifyKey(pk, text, a.sig);
        return keccak256(pk);
    }

    function _useNonce(address account, uint256 nonce) internal {
        mapping(uint256 => uint256) storage words = AccountsStorage.layout().nonceWords[account];
        uint256 w = nonce >> 8;
        uint256 bit = uint256(1) << (nonce & 0xff);
        uint256 cur = words[w];
        if (cur & bit != 0) revert NonceUsed();
        words[w] = cur | bit;
    }

    /// @dev Zero, the account itself and every Keel contract are refused (A6.6 step 1, D31). Deposit boxes are allowed.
    function _checkDest(address account, address to) internal view {
        if (
            to == address(0) || to == account || to == address(this) || to == address(LEDGER) || to == address(POLICY)
                || to == address(RENDER) || to == address(PARAMS) || to == address(DESK) || to == address(POOLS)
                || to == address(CREDIT) || to == GUARDIANS
        ) revert BadDestination();
    }

    /// @dev Health rule (D20): only with KeelCredit (M3+) and debt.
    function _health(address account, Authority by) internal {
        if (address(CREDIT) != address(0) && LEDGER.debtMask(account) != 0) {
            CREDIT.requireHealthAfter(account, by == Authority.E ? E_HEALTH_BPS : EQ_HEALTH_BPS);
        }
    }
}

/// @title KeelAccountsExt
/// @notice Phases A2 (M2) and A3 (M3) of KeelAccounts: swaps and liquidity; borrowing, collateral, repay, auto-repay
///         and liquidation (pool sale). It is never called directly by users: KeelAccounts' fallback runs this
///         code by delegatecall for exactly the four A2 selectors (swap, addLiquidity, removeLiquidity, zapIn) and, only
///         in a deployment with KeelCredit, the five A3 selectors (borrow, setCollateral, repay, setAutoRepay,
///         liquidate), so it executes with KeelAccounts' storage (AccountsStorage, ERC-7201),
///         msg.sender and msg.data, and the rendered text names KeelAccounts. Users' windows keep listing only
///         KeelAccounts. Called directly, every function reverts Unauthorized (and KeelPools, KeelCredit and KeelPolicy
///         would refuse this address anyway: it is not their accounts module).
/// @dev Rules (coordinator's M2 rules, overriding A6.2 rows 3-5 where they differ):
///      - Authority first, exactly as A1: T, O, F, then the session (wallet key, E) or the strong-key check (EQ).
///        KeelPools trusts its `account` argument; it is always msg.sender here.
///      - swap: KeelPools.swap in EVERYDAY (E) or STRONG (EQ) mode, then in the same transaction KeelPolicy.recordSwap:
///        E charges the swap notional and the fee-inclusive anchor loss (eSwap, eLoss buckets); EQ charges the anchor
///        loss to the stranger allowance (qStranger). If it does not fit, the whole swap reverts LimitExceeded(3|4|6).
///        There is no held swap.
///      - addLiquidity and zapIn: strong key only (an empty signature reverts PhoneKeyRequired). KeelPools'
///        addLiquidityEx anchor loss (impermanent loss at the farther anchor) is charged to qStranger; a zap also
///        charges the anchor loss of its swap half.
///      - removeLiquidity: the wallet key inside a session (EVERYDAY: the band rule, the X leg's notional charged to
///        eSwap) or the strong key (STRONG, nothing charged). The proceeds land only in msg.sender's own balance.
contract KeelAccountsExt is KeelAccountsBase {
    /// @dev This contract's own address: code running at it (not by delegatecall from KeelAccounts) is refused.
    address private immutable SELF;

    /// @param m the modules of the KeelAccounts deployment that will use this extension (checked there by hash).
    constructor(Modules memory m) KeelAccountsBase(m) {
        SELF = address(this);
    }

    modifier delegated() {
        if (address(this) == SELF) revert Unauthorized();
        _;
    }

    /// @notice Swap inside Keel (shares between the account and the pool; no token moves). (IKeelAccounts.swap)
    /// @dev E: EVERYDAY guards in KeelPools (band, fill, depth), notional and loss to eSwap / eLoss.
    ///      EQ: STRONG guards (signed minOut, depth 10%), loss to qStranger.
    /// @custom:authority E or EQ (Fz, Tw; Pa and Br inside KeelPools for E)
    function swap(PoolId p, bool buyX, uint256 amountIn, uint256 minOut, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 amountOut)
    {
        address account = msg.sender;
        Authority by = _authorize(account, a, CHECK_FREEZE);
        SwapResult memory r = POOLS.swap(account, p, buyX, amountIn, minOut, by == Authority.E ? SwapMode.EVERYDAY : SwapMode.STRONG);
        POLICY.recordSwap(account, r.notionalUsd, r.anchorLossUsd, by);
        _health(account, by);
        return r.amountOut;
    }

    /// @notice Add liquidity pro rata to everything the pool owns. Strong key only. (IKeelAccounts.addLiquidity)
    /// @custom:authority EQ (ADD LIQUIDITY); the wallet key alone: PhoneKeyRequired
    function addLiquidity(PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 lp)
    {
        address account = msg.sender;
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        uint256 loss;
        (lp,,,, loss) = IPoolsExt(address(POOLS)).addLiquidityEx(account, p, maxX, maxU, minLP, SwapMode.STRONG);
        POLICY.recordSwap(account, 0, loss, Authority.EQ);
        _health(account, Authority.EQ);
    }

    /// @notice Remove liquidity pro rata into the caller's own balance. (IKeelAccounts.removeLiquidity)
    /// @custom:authority E (session; X leg notional to eSwap) or EQ
    function removeLiquidity(PoolId p, uint256 lp, uint256 minX, uint256 minU, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 amountX, uint256 amountU)
    {
        address account = msg.sender;
        Authority by = _authorize(account, a, CHECK_FREEZE);
        uint256 notional;
        (amountX, amountU, notional) =
            POOLS.removeLiquidity(account, p, lp, minX, minU, by == Authority.E ? SwapMode.EVERYDAY : SwapMode.STRONG);
        if (by == Authority.E) POLICY.recordSwap(account, notional, 0, Authority.E);
        _health(account, by);
    }

    /// @notice Zap: swap half of the input at STRONG rules, then add both legs. Strong key only. (IKeelAccounts.zapIn)
    /// @dev The swap half has no own minimum (the signed minLP protects the whole zap); the anchor loss of the swap
    ///      and the impermanent loss of the add are both charged to qStranger. Leftover dust stays in the account.
    /// @custom:authority EQ (ZAP INTO POOL); the wallet key alone: PhoneKeyRequired
    function zapIn(PoolId p, bool fromX, uint256 amountIn, uint256 minLP, PQAuth calldata a)
        external
        delegated
        nonReentrant
        returns (uint256 lp)
    {
        address account = msg.sender;
        _authorize(account, a, CHECK_FREEZE | STRONG_ONLY);
        uint256 half = amountIn / 2;
        SwapResult memory r = POOLS.swap(account, p, !fromX, half, 0, SwapMode.STRONG);
        uint256 rest = amountIn - half;
        (uint256 maxX, uint256 maxU) = fromX ? (rest, r.amountOut) : (r.amountOut, rest);
        uint256 addLoss;
        (lp,,,, addLoss) = IPoolsExt(address(POOLS)).addLiquidityEx(account, p, maxX, maxU, minLP, SwapMode.STRONG);
        POLICY.recordSwap(account, 0, r.anchorLossUsd + addLoss, Authority.EQ);
        _health(account, Authority.EQ);
    }

    // ================================================================== A3 (M3): borrowing
    // Reached only when KeelAccounts was deployed with KeelCredit (its fallback refuses these selectors otherwise).
    // v2 rules (MODEL_FINDINGS F7 and the credit author's instructions), overriding A6.2 rows 6-8 where they differ:
    // borrowing and collateral toggles need the strong key; the wallet key keeps repay; KeelPolicy's wallet-key debt
    // stock (eDebt) is never touched (it stays 0).

    /// @notice Borrow; the borrowed amount lands in the account's balance as supply shares. Strong key only. (IKeelAccounts.borrow)
    /// @dev T O F Q (an empty signature reverts PhoneKeyRequired, after AccountFrozen if frozen), then
    ///      KeelCredit.borrow with EQ: H_CF after >= 1.00, ceilings, utilisation cap and buffer, calm market, minimum
    ///      debt (A8.5 as v2). A borrow adds collateral-side supply and debt; it moves nothing out of the account.
    ///      Then the BORROW LIMIT (P13 A3b): the account's whole debt after the borrow, every debt asset valued at pHi
    ///      (fUSD at face, rounded up), must not exceed KeelPolicy.limitsOf(account).eBorrowMaxUsd, else the whole
    ///      borrow reverts LimitExceeded(5). The limit is 0 until the owner raises it (Approver key, held 48 h,
    ///      cancellable), so with both keys stolen no debt can be created inside the first 24 hours of an account
    ///      whose owner never switched borrowing on. This is the only place debt is created by an action (a sheet move never
    ///      carries debt).
    /// @custom:authority EQ (BORROW); the wallet key alone: PhoneKeyRequired
    function borrow(AssetId asset, uint256 amount, PQAuth calldata a) external delegated nonReentrant {
        _authorize(msg.sender, a, CHECK_FREEZE | STRONG_ONLY);
        CREDIT.borrow(msg.sender, asset, amount, Authority.EQ);
        _borrowLimit(msg.sender);
    }

    /// @dev LimitExceeded(5) unless the account's whole debt (debt assets at pHi, fUSD at face, rounded up) is within
    ///      its borrow limit. A listed debt asset other than fUSD always has a pool (KeelCredit's calm check needs it).
    function _borrowLimit(address account) internal view {
        uint8 mask = LEDGER.debtMask(account);
        uint256 v;
        for (uint8 i; i < 8 && mask >> i != 0; ++i) {
            if ((mask >> i) & 1 == 0) continue;
            AssetId d = AssetId.wrap(i);
            (, uint256 amt) = LEDGER.debtOf(d, account);
            if (i == KeelConstants.FUSD) {
                v += amt;
            } else {
                uint256 pHi = IPoolsExt(address(POOLS)).oracleExt(POOLS.poolOf(d)).pHiWad;
                if (pHi == 0) revert NoLiquidity();
                v += (amt * pHi + KeelConstants.WAD - 1) / KeelConstants.WAD;
            }
        }
        if (v > POLICY.limitsOf(account).eBorrowMaxUsd) revert LimitExceeded(5);
    }

    /// @notice Enable or disable a collateral. Strong key only. (IKeelAccounts.setCollateral)
    /// @dev T O Q, and F for "off" (A6.2 row 8: only "off" is paused by a freeze; "on" only adds backing). KeelCredit
    ///      refuses "off" below H_CF 1.00 and "on" past the collateral's ceiling, and refreshes the attribution.
    /// @custom:authority EQ (COLLATERAL); the wallet key alone: PhoneKeyRequired
    function setCollateral(CollateralRef calldata c, bool on, PQAuth calldata a) external delegated nonReentrant {
        _authorize(msg.sender, a, on ? STRONG_ONLY : CHECK_FREEZE | STRONG_ONLY);
        CREDIT.setCollateral(msg.sender, c, on, Authority.EQ);
    }

    /// @notice Repay the caller's own debt from the caller's own balance. (IKeelAccounts.repay)
    /// @dev msg.sender only (D29: never someone else's debt; the interface has no account argument). No session, no
    ///      signature; works while frozen (I10), and for a holder that has not
    ///      opened yet (a safe account that received a position by the sheet), since it can only lower that holder's
    ///      own risk. KeelCredit.repayFor refreshes the attribution; eDebt is not touched (v2: always 0).
    /// @custom:authority msg.sender == holder (no session, no signature)
    function repay(AssetId asset, uint256 amount) external delegated nonReentrant returns (uint256 repaid) {
        return CREDIT.repayFor(msg.sender, asset, amount);
    }

    /// @notice Switch auto-repay of box deposits. (IKeelAccounts.setAutoRepay)
    /// @dev E: T O F S (KeelPolicy stores the flag; KeelLedger.flush reads it).
    /// @custom:authority E
    function setAutoRepay(bool on) external delegated nonReentrant {
        _walletKey(msg.sender);
        POLICY.setAutoRepay(msg.sender, on);
        emit AutoRepaySet(msg.sender, on);
    }

    /// @notice Liquidate one slice of an unhealthy account by a pool sale (KeelCredit.liquidate with msg.sender as the liquidator). (IKeelAccounts.liquidate)
    /// @dev Anyone, never paused (I10). The collateral is sold into the pool and the proceeds repay the debt; the
    ///      caller only receives the keeper fee. No balance of the caller is touched, so an account's funds can never
    ///      repay someone else's debt (FORMAL_SAFETY C2: liquidator mode and the repay-and-take mode were deleted).
    ///      maxRepay is an fUSD value (type(uint256).max = no bound).
    /// @custom:authority ANY
    function liquidate(address account, AssetId debt, CollateralRef calldata c, uint256 maxRepay)
        external
        delegated
        nonReentrant
        returns (uint256 repaid)
    {
        repaid = CREDIT.liquidate(msg.sender, account, debt, c, maxRepay);
    }
}

// File contracts/app/KeelAccounts.sol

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
        if (id != KeelConstants.CHAIN_DIANA && id != KeelConstants.CHAIN_LOCAL) revert WrongChain();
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
        if (untilBlock <= block.number || untilBlock > block.number + KeelConstants.MAX_SESSION_BLOCKS) revert BadSessionEnd();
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
        if (AssetId.unwrap(asset) == KeelConstants.FUSD) return amount;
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
        heldId = POLICY.queue(account, kind, content, KeelConstants.HOLD_OUTFLOW);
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
        uint64 until = uint64(block.timestamp) + KeelConstants.SHEET_FREEZE;
        if (s.frozenUntil > until) until = s.frozenUntil;
        s.frozenUntil = until;
        emit SessionEnded(account);
        emit Frozen(account, Authority.W, until);
    }
}

// File node_modules/@openzeppelin/contracts/utils/Panic.sol

// OpenZeppelin Contracts (last updated v5.1.0) (utils/Panic.sol)

/**
 * @dev Helper library for emitting standardized panic codes.
 *
 * ```solidity
 * contract Example {
 *      using Panic for uint256;
 *
 *      // Use any of the declared internal constants
 *      function foo() { Panic.GENERIC.panic(); }
 *
 *      // Alternatively
 *      function foo() { Panic.panic(Panic.GENERIC); }
 * }
 * ```
 *
 * Follows the list from https://github.com/ethereum/solidity/blob/v0.8.24/libsolutil/ErrorCodes.h[libsolutil].
 *
 * _Available since v5.1._
 */
// slither-disable-next-line unused-state
library Panic {
    /// @dev generic / unspecified error
    uint256 internal constant GENERIC = 0x00;
    /// @dev used by the assert() builtin
    uint256 internal constant ASSERT = 0x01;
    /// @dev arithmetic underflow or overflow
    uint256 internal constant UNDER_OVERFLOW = 0x11;
    /// @dev division or modulo by zero
    uint256 internal constant DIVISION_BY_ZERO = 0x12;
    /// @dev enum conversion error
    uint256 internal constant ENUM_CONVERSION_ERROR = 0x21;
    /// @dev invalid encoding in storage
    uint256 internal constant STORAGE_ENCODING_ERROR = 0x22;
    /// @dev empty array pop
    uint256 internal constant EMPTY_ARRAY_POP = 0x31;
    /// @dev array out of bounds access
    uint256 internal constant ARRAY_OUT_OF_BOUNDS = 0x32;
    /// @dev resource error (too large allocation or too large array)
    uint256 internal constant RESOURCE_ERROR = 0x41;
    /// @dev calling invalid internal function
    uint256 internal constant INVALID_INTERNAL_FUNCTION = 0x51;

    /// @dev Reverts with a panic code. Recommended to use with
    /// the internal constants with predefined codes.
    function panic(uint256 code) internal pure {
        assembly ("memory-safe") {
            mstore(0x00, 0x4e487b71)
            mstore(0x20, code)
            revert(0x1c, 0x24)
        }
    }
}

// File node_modules/@openzeppelin/contracts/utils/math/SafeCast.sol

// OpenZeppelin Contracts (last updated v5.1.0) (utils/math/SafeCast.sol)
// This file was procedurally generated from scripts/generate/templates/SafeCast.js.

/**
 * @dev Wrappers over Solidity's uintXX/intXX/bool casting operators with added overflow
 * checks.
 *
 * Downcasting from uint256/int256 in Solidity does not revert on overflow. This can
 * easily result in undesired exploitation or bugs, since developers usually
 * assume that overflows raise errors. `SafeCast` restores this intuition by
 * reverting the transaction when such an operation overflows.
 *
 * Using this library instead of the unchecked operations eliminates an entire
 * class of bugs, so it's recommended to use it always.
 */
library SafeCast {
    /**
     * @dev Value doesn't fit in an uint of `bits` size.
     */
    error SafeCastOverflowedUintDowncast(uint8 bits, uint256 value);

    /**
     * @dev An int value doesn't fit in an uint of `bits` size.
     */
    error SafeCastOverflowedIntToUint(int256 value);

    /**
     * @dev Value doesn't fit in an int of `bits` size.
     */
    error SafeCastOverflowedIntDowncast(uint8 bits, int256 value);

    /**
     * @dev An uint value doesn't fit in an int of `bits` size.
     */
    error SafeCastOverflowedUintToInt(uint256 value);

    /**
     * @dev Returns the downcasted uint248 from uint256, reverting on
     * overflow (when the input is greater than largest uint248).
     *
     * Counterpart to Solidity's `uint248` operator.
     *
     * Requirements:
     *
     * - input must fit into 248 bits
     */
    function toUint248(uint256 value) internal pure returns (uint248) {
        if (value > type(uint248).max) {
            revert SafeCastOverflowedUintDowncast(248, value);
        }
        return uint248(value);
    }

    /**
     * @dev Returns the downcasted uint240 from uint256, reverting on
     * overflow (when the input is greater than largest uint240).
     *
     * Counterpart to Solidity's `uint240` operator.
     *
     * Requirements:
     *
     * - input must fit into 240 bits
     */
    function toUint240(uint256 value) internal pure returns (uint240) {
        if (value > type(uint240).max) {
            revert SafeCastOverflowedUintDowncast(240, value);
        }
        return uint240(value);
    }

    /**
     * @dev Returns the downcasted uint232 from uint256, reverting on
     * overflow (when the input is greater than largest uint232).
     *
     * Counterpart to Solidity's `uint232` operator.
     *
     * Requirements:
     *
     * - input must fit into 232 bits
     */
    function toUint232(uint256 value) internal pure returns (uint232) {
        if (value > type(uint232).max) {
            revert SafeCastOverflowedUintDowncast(232, value);
        }
        return uint232(value);
    }

    /**
     * @dev Returns the downcasted uint224 from uint256, reverting on
     * overflow (when the input is greater than largest uint224).
     *
     * Counterpart to Solidity's `uint224` operator.
     *
     * Requirements:
     *
     * - input must fit into 224 bits
     */
    function toUint224(uint256 value) internal pure returns (uint224) {
        if (value > type(uint224).max) {
            revert SafeCastOverflowedUintDowncast(224, value);
        }
        return uint224(value);
    }

    /**
     * @dev Returns the downcasted uint216 from uint256, reverting on
     * overflow (when the input is greater than largest uint216).
     *
     * Counterpart to Solidity's `uint216` operator.
     *
     * Requirements:
     *
     * - input must fit into 216 bits
     */
    function toUint216(uint256 value) internal pure returns (uint216) {
        if (value > type(uint216).max) {
            revert SafeCastOverflowedUintDowncast(216, value);
        }
        return uint216(value);
    }

    /**
     * @dev Returns the downcasted uint208 from uint256, reverting on
     * overflow (when the input is greater than largest uint208).
     *
     * Counterpart to Solidity's `uint208` operator.
     *
     * Requirements:
     *
     * - input must fit into 208 bits
     */
    function toUint208(uint256 value) internal pure returns (uint208) {
        if (value > type(uint208).max) {
            revert SafeCastOverflowedUintDowncast(208, value);
        }
        return uint208(value);
    }

    /**
     * @dev Returns the downcasted uint200 from uint256, reverting on
     * overflow (when the input is greater than largest uint200).
     *
     * Counterpart to Solidity's `uint200` operator.
     *
     * Requirements:
     *
     * - input must fit into 200 bits
     */
    function toUint200(uint256 value) internal pure returns (uint200) {
        if (value > type(uint200).max) {
            revert SafeCastOverflowedUintDowncast(200, value);
        }
        return uint200(value);
    }

    /**
     * @dev Returns the downcasted uint192 from uint256, reverting on
     * overflow (when the input is greater than largest uint192).
     *
     * Counterpart to Solidity's `uint192` operator.
     *
     * Requirements:
     *
     * - input must fit into 192 bits
     */
    function toUint192(uint256 value) internal pure returns (uint192) {
        if (value > type(uint192).max) {
            revert SafeCastOverflowedUintDowncast(192, value);
        }
        return uint192(value);
    }

    /**
     * @dev Returns the downcasted uint184 from uint256, reverting on
     * overflow (when the input is greater than largest uint184).
     *
     * Counterpart to Solidity's `uint184` operator.
     *
     * Requirements:
     *
     * - input must fit into 184 bits
     */
    function toUint184(uint256 value) internal pure returns (uint184) {
        if (value > type(uint184).max) {
            revert SafeCastOverflowedUintDowncast(184, value);
        }
        return uint184(value);
    }

    /**
     * @dev Returns the downcasted uint176 from uint256, reverting on
     * overflow (when the input is greater than largest uint176).
     *
     * Counterpart to Solidity's `uint176` operator.
     *
     * Requirements:
     *
     * - input must fit into 176 bits
     */
    function toUint176(uint256 value) internal pure returns (uint176) {
        if (value > type(uint176).max) {
            revert SafeCastOverflowedUintDowncast(176, value);
        }
        return uint176(value);
    }

    /**
     * @dev Returns the downcasted uint168 from uint256, reverting on
     * overflow (when the input is greater than largest uint168).
     *
     * Counterpart to Solidity's `uint168` operator.
     *
     * Requirements:
     *
     * - input must fit into 168 bits
     */
    function toUint168(uint256 value) internal pure returns (uint168) {
        if (value > type(uint168).max) {
            revert SafeCastOverflowedUintDowncast(168, value);
        }
        return uint168(value);
    }

    /**
     * @dev Returns the downcasted uint160 from uint256, reverting on
     * overflow (when the input is greater than largest uint160).
     *
     * Counterpart to Solidity's `uint160` operator.
     *
     * Requirements:
     *
     * - input must fit into 160 bits
     */
    function toUint160(uint256 value) internal pure returns (uint160) {
        if (value > type(uint160).max) {
            revert SafeCastOverflowedUintDowncast(160, value);
        }
        return uint160(value);
    }

    /**
     * @dev Returns the downcasted uint152 from uint256, reverting on
     * overflow (when the input is greater than largest uint152).
     *
     * Counterpart to Solidity's `uint152` operator.
     *
     * Requirements:
     *
     * - input must fit into 152 bits
     */
    function toUint152(uint256 value) internal pure returns (uint152) {
        if (value > type(uint152).max) {
            revert SafeCastOverflowedUintDowncast(152, value);
        }
        return uint152(value);
    }

    /**
     * @dev Returns the downcasted uint144 from uint256, reverting on
     * overflow (when the input is greater than largest uint144).
     *
     * Counterpart to Solidity's `uint144` operator.
     *
     * Requirements:
     *
     * - input must fit into 144 bits
     */
    function toUint144(uint256 value) internal pure returns (uint144) {
        if (value > type(uint144).max) {
            revert SafeCastOverflowedUintDowncast(144, value);
        }
        return uint144(value);
    }

    /**
     * @dev Returns the downcasted uint136 from uint256, reverting on
     * overflow (when the input is greater than largest uint136).
     *
     * Counterpart to Solidity's `uint136` operator.
     *
     * Requirements:
     *
     * - input must fit into 136 bits
     */
    function toUint136(uint256 value) internal pure returns (uint136) {
        if (value > type(uint136).max) {
            revert SafeCastOverflowedUintDowncast(136, value);
        }
        return uint136(value);
    }

    /**
     * @dev Returns the downcasted uint128 from uint256, reverting on
     * overflow (when the input is greater than largest uint128).
     *
     * Counterpart to Solidity's `uint128` operator.
     *
     * Requirements:
     *
     * - input must fit into 128 bits
     */
    function toUint128(uint256 value) internal pure returns (uint128) {
        if (value > type(uint128).max) {
            revert SafeCastOverflowedUintDowncast(128, value);
        }
        return uint128(value);
    }

    /**
     * @dev Returns the downcasted uint120 from uint256, reverting on
     * overflow (when the input is greater than largest uint120).
     *
     * Counterpart to Solidity's `uint120` operator.
     *
     * Requirements:
     *
     * - input must fit into 120 bits
     */
    function toUint120(uint256 value) internal pure returns (uint120) {
        if (value > type(uint120).max) {
            revert SafeCastOverflowedUintDowncast(120, value);
        }
        return uint120(value);
    }

    /**
     * @dev Returns the downcasted uint112 from uint256, reverting on
     * overflow (when the input is greater than largest uint112).
     *
     * Counterpart to Solidity's `uint112` operator.
     *
     * Requirements:
     *
     * - input must fit into 112 bits
     */
    function toUint112(uint256 value) internal pure returns (uint112) {
        if (value > type(uint112).max) {
            revert SafeCastOverflowedUintDowncast(112, value);
        }
        return uint112(value);
    }

    /**
     * @dev Returns the downcasted uint104 from uint256, reverting on
     * overflow (when the input is greater than largest uint104).
     *
     * Counterpart to Solidity's `uint104` operator.
     *
     * Requirements:
     *
     * - input must fit into 104 bits
     */
    function toUint104(uint256 value) internal pure returns (uint104) {
        if (value > type(uint104).max) {
            revert SafeCastOverflowedUintDowncast(104, value);
        }
        return uint104(value);
    }

    /**
     * @dev Returns the downcasted uint96 from uint256, reverting on
     * overflow (when the input is greater than largest uint96).
     *
     * Counterpart to Solidity's `uint96` operator.
     *
     * Requirements:
     *
     * - input must fit into 96 bits
     */
    function toUint96(uint256 value) internal pure returns (uint96) {
        if (value > type(uint96).max) {
            revert SafeCastOverflowedUintDowncast(96, value);
        }
        return uint96(value);
    }

    /**
     * @dev Returns the downcasted uint88 from uint256, reverting on
     * overflow (when the input is greater than largest uint88).
     *
     * Counterpart to Solidity's `uint88` operator.
     *
     * Requirements:
     *
     * - input must fit into 88 bits
     */
    function toUint88(uint256 value) internal pure returns (uint88) {
        if (value > type(uint88).max) {
            revert SafeCastOverflowedUintDowncast(88, value);
        }
        return uint88(value);
    }

    /**
     * @dev Returns the downcasted uint80 from uint256, reverting on
     * overflow (when the input is greater than largest uint80).
     *
     * Counterpart to Solidity's `uint80` operator.
     *
     * Requirements:
     *
     * - input must fit into 80 bits
     */
    function toUint80(uint256 value) internal pure returns (uint80) {
        if (value > type(uint80).max) {
            revert SafeCastOverflowedUintDowncast(80, value);
        }
        return uint80(value);
    }

    /**
     * @dev Returns the downcasted uint72 from uint256, reverting on
     * overflow (when the input is greater than largest uint72).
     *
     * Counterpart to Solidity's `uint72` operator.
     *
     * Requirements:
     *
     * - input must fit into 72 bits
     */
    function toUint72(uint256 value) internal pure returns (uint72) {
        if (value > type(uint72).max) {
            revert SafeCastOverflowedUintDowncast(72, value);
        }
        return uint72(value);
    }

    /**
     * @dev Returns the downcasted uint64 from uint256, reverting on
     * overflow (when the input is greater than largest uint64).
     *
     * Counterpart to Solidity's `uint64` operator.
     *
     * Requirements:
     *
     * - input must fit into 64 bits
     */
    function toUint64(uint256 value) internal pure returns (uint64) {
        if (value > type(uint64).max) {
            revert SafeCastOverflowedUintDowncast(64, value);
        }
        return uint64(value);
    }

    /**
     * @dev Returns the downcasted uint56 from uint256, reverting on
     * overflow (when the input is greater than largest uint56).
     *
     * Counterpart to Solidity's `uint56` operator.
     *
     * Requirements:
     *
     * - input must fit into 56 bits
     */
    function toUint56(uint256 value) internal pure returns (uint56) {
        if (value > type(uint56).max) {
            revert SafeCastOverflowedUintDowncast(56, value);
        }
        return uint56(value);
    }

    /**
     * @dev Returns the downcasted uint48 from uint256, reverting on
     * overflow (when the input is greater than largest uint48).
     *
     * Counterpart to Solidity's `uint48` operator.
     *
     * Requirements:
     *
     * - input must fit into 48 bits
     */
    function toUint48(uint256 value) internal pure returns (uint48) {
        if (value > type(uint48).max) {
            revert SafeCastOverflowedUintDowncast(48, value);
        }
        return uint48(value);
    }

    /**
     * @dev Returns the downcasted uint40 from uint256, reverting on
     * overflow (when the input is greater than largest uint40).
     *
     * Counterpart to Solidity's `uint40` operator.
     *
     * Requirements:
     *
     * - input must fit into 40 bits
     */
    function toUint40(uint256 value) internal pure returns (uint40) {
        if (value > type(uint40).max) {
            revert SafeCastOverflowedUintDowncast(40, value);
        }
        return uint40(value);
    }

    /**
     * @dev Returns the downcasted uint32 from uint256, reverting on
     * overflow (when the input is greater than largest uint32).
     *
     * Counterpart to Solidity's `uint32` operator.
     *
     * Requirements:
     *
     * - input must fit into 32 bits
     */
    function toUint32(uint256 value) internal pure returns (uint32) {
        if (value > type(uint32).max) {
            revert SafeCastOverflowedUintDowncast(32, value);
        }
        return uint32(value);
    }

    /**
     * @dev Returns the downcasted uint24 from uint256, reverting on
     * overflow (when the input is greater than largest uint24).
     *
     * Counterpart to Solidity's `uint24` operator.
     *
     * Requirements:
     *
     * - input must fit into 24 bits
     */
    function toUint24(uint256 value) internal pure returns (uint24) {
        if (value > type(uint24).max) {
            revert SafeCastOverflowedUintDowncast(24, value);
        }
        return uint24(value);
    }

    /**
     * @dev Returns the downcasted uint16 from uint256, reverting on
     * overflow (when the input is greater than largest uint16).
     *
     * Counterpart to Solidity's `uint16` operator.
     *
     * Requirements:
     *
     * - input must fit into 16 bits
     */
    function toUint16(uint256 value) internal pure returns (uint16) {
        if (value > type(uint16).max) {
            revert SafeCastOverflowedUintDowncast(16, value);
        }
        return uint16(value);
    }

    /**
     * @dev Returns the downcasted uint8 from uint256, reverting on
     * overflow (when the input is greater than largest uint8).
     *
     * Counterpart to Solidity's `uint8` operator.
     *
     * Requirements:
     *
     * - input must fit into 8 bits
     */
    function toUint8(uint256 value) internal pure returns (uint8) {
        if (value > type(uint8).max) {
            revert SafeCastOverflowedUintDowncast(8, value);
        }
        return uint8(value);
    }

    /**
     * @dev Converts a signed int256 into an unsigned uint256.
     *
     * Requirements:
     *
     * - input must be greater than or equal to 0.
     */
    function toUint256(int256 value) internal pure returns (uint256) {
        if (value < 0) {
            revert SafeCastOverflowedIntToUint(value);
        }
        return uint256(value);
    }

    /**
     * @dev Returns the downcasted int248 from int256, reverting on
     * overflow (when the input is less than smallest int248 or
     * greater than largest int248).
     *
     * Counterpart to Solidity's `int248` operator.
     *
     * Requirements:
     *
     * - input must fit into 248 bits
     */
    function toInt248(int256 value) internal pure returns (int248 downcasted) {
        downcasted = int248(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(248, value);
        }
    }

    /**
     * @dev Returns the downcasted int240 from int256, reverting on
     * overflow (when the input is less than smallest int240 or
     * greater than largest int240).
     *
     * Counterpart to Solidity's `int240` operator.
     *
     * Requirements:
     *
     * - input must fit into 240 bits
     */
    function toInt240(int256 value) internal pure returns (int240 downcasted) {
        downcasted = int240(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(240, value);
        }
    }

    /**
     * @dev Returns the downcasted int232 from int256, reverting on
     * overflow (when the input is less than smallest int232 or
     * greater than largest int232).
     *
     * Counterpart to Solidity's `int232` operator.
     *
     * Requirements:
     *
     * - input must fit into 232 bits
     */
    function toInt232(int256 value) internal pure returns (int232 downcasted) {
        downcasted = int232(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(232, value);
        }
    }

    /**
     * @dev Returns the downcasted int224 from int256, reverting on
     * overflow (when the input is less than smallest int224 or
     * greater than largest int224).
     *
     * Counterpart to Solidity's `int224` operator.
     *
     * Requirements:
     *
     * - input must fit into 224 bits
     */
    function toInt224(int256 value) internal pure returns (int224 downcasted) {
        downcasted = int224(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(224, value);
        }
    }

    /**
     * @dev Returns the downcasted int216 from int256, reverting on
     * overflow (when the input is less than smallest int216 or
     * greater than largest int216).
     *
     * Counterpart to Solidity's `int216` operator.
     *
     * Requirements:
     *
     * - input must fit into 216 bits
     */
    function toInt216(int256 value) internal pure returns (int216 downcasted) {
        downcasted = int216(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(216, value);
        }
    }

    /**
     * @dev Returns the downcasted int208 from int256, reverting on
     * overflow (when the input is less than smallest int208 or
     * greater than largest int208).
     *
     * Counterpart to Solidity's `int208` operator.
     *
     * Requirements:
     *
     * - input must fit into 208 bits
     */
    function toInt208(int256 value) internal pure returns (int208 downcasted) {
        downcasted = int208(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(208, value);
        }
    }

    /**
     * @dev Returns the downcasted int200 from int256, reverting on
     * overflow (when the input is less than smallest int200 or
     * greater than largest int200).
     *
     * Counterpart to Solidity's `int200` operator.
     *
     * Requirements:
     *
     * - input must fit into 200 bits
     */
    function toInt200(int256 value) internal pure returns (int200 downcasted) {
        downcasted = int200(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(200, value);
        }
    }

    /**
     * @dev Returns the downcasted int192 from int256, reverting on
     * overflow (when the input is less than smallest int192 or
     * greater than largest int192).
     *
     * Counterpart to Solidity's `int192` operator.
     *
     * Requirements:
     *
     * - input must fit into 192 bits
     */
    function toInt192(int256 value) internal pure returns (int192 downcasted) {
        downcasted = int192(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(192, value);
        }
    }

    /**
     * @dev Returns the downcasted int184 from int256, reverting on
     * overflow (when the input is less than smallest int184 or
     * greater than largest int184).
     *
     * Counterpart to Solidity's `int184` operator.
     *
     * Requirements:
     *
     * - input must fit into 184 bits
     */
    function toInt184(int256 value) internal pure returns (int184 downcasted) {
        downcasted = int184(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(184, value);
        }
    }

    /**
     * @dev Returns the downcasted int176 from int256, reverting on
     * overflow (when the input is less than smallest int176 or
     * greater than largest int176).
     *
     * Counterpart to Solidity's `int176` operator.
     *
     * Requirements:
     *
     * - input must fit into 176 bits
     */
    function toInt176(int256 value) internal pure returns (int176 downcasted) {
        downcasted = int176(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(176, value);
        }
    }

    /**
     * @dev Returns the downcasted int168 from int256, reverting on
     * overflow (when the input is less than smallest int168 or
     * greater than largest int168).
     *
     * Counterpart to Solidity's `int168` operator.
     *
     * Requirements:
     *
     * - input must fit into 168 bits
     */
    function toInt168(int256 value) internal pure returns (int168 downcasted) {
        downcasted = int168(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(168, value);
        }
    }

    /**
     * @dev Returns the downcasted int160 from int256, reverting on
     * overflow (when the input is less than smallest int160 or
     * greater than largest int160).
     *
     * Counterpart to Solidity's `int160` operator.
     *
     * Requirements:
     *
     * - input must fit into 160 bits
     */
    function toInt160(int256 value) internal pure returns (int160 downcasted) {
        downcasted = int160(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(160, value);
        }
    }

    /**
     * @dev Returns the downcasted int152 from int256, reverting on
     * overflow (when the input is less than smallest int152 or
     * greater than largest int152).
     *
     * Counterpart to Solidity's `int152` operator.
     *
     * Requirements:
     *
     * - input must fit into 152 bits
     */
    function toInt152(int256 value) internal pure returns (int152 downcasted) {
        downcasted = int152(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(152, value);
        }
    }

    /**
     * @dev Returns the downcasted int144 from int256, reverting on
     * overflow (when the input is less than smallest int144 or
     * greater than largest int144).
     *
     * Counterpart to Solidity's `int144` operator.
     *
     * Requirements:
     *
     * - input must fit into 144 bits
     */
    function toInt144(int256 value) internal pure returns (int144 downcasted) {
        downcasted = int144(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(144, value);
        }
    }

    /**
     * @dev Returns the downcasted int136 from int256, reverting on
     * overflow (when the input is less than smallest int136 or
     * greater than largest int136).
     *
     * Counterpart to Solidity's `int136` operator.
     *
     * Requirements:
     *
     * - input must fit into 136 bits
     */
    function toInt136(int256 value) internal pure returns (int136 downcasted) {
        downcasted = int136(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(136, value);
        }
    }

    /**
     * @dev Returns the downcasted int128 from int256, reverting on
     * overflow (when the input is less than smallest int128 or
     * greater than largest int128).
     *
     * Counterpart to Solidity's `int128` operator.
     *
     * Requirements:
     *
     * - input must fit into 128 bits
     */
    function toInt128(int256 value) internal pure returns (int128 downcasted) {
        downcasted = int128(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(128, value);
        }
    }

    /**
     * @dev Returns the downcasted int120 from int256, reverting on
     * overflow (when the input is less than smallest int120 or
     * greater than largest int120).
     *
     * Counterpart to Solidity's `int120` operator.
     *
     * Requirements:
     *
     * - input must fit into 120 bits
     */
    function toInt120(int256 value) internal pure returns (int120 downcasted) {
        downcasted = int120(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(120, value);
        }
    }

    /**
     * @dev Returns the downcasted int112 from int256, reverting on
     * overflow (when the input is less than smallest int112 or
     * greater than largest int112).
     *
     * Counterpart to Solidity's `int112` operator.
     *
     * Requirements:
     *
     * - input must fit into 112 bits
     */
    function toInt112(int256 value) internal pure returns (int112 downcasted) {
        downcasted = int112(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(112, value);
        }
    }

    /**
     * @dev Returns the downcasted int104 from int256, reverting on
     * overflow (when the input is less than smallest int104 or
     * greater than largest int104).
     *
     * Counterpart to Solidity's `int104` operator.
     *
     * Requirements:
     *
     * - input must fit into 104 bits
     */
    function toInt104(int256 value) internal pure returns (int104 downcasted) {
        downcasted = int104(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(104, value);
        }
    }

    /**
     * @dev Returns the downcasted int96 from int256, reverting on
     * overflow (when the input is less than smallest int96 or
     * greater than largest int96).
     *
     * Counterpart to Solidity's `int96` operator.
     *
     * Requirements:
     *
     * - input must fit into 96 bits
     */
    function toInt96(int256 value) internal pure returns (int96 downcasted) {
        downcasted = int96(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(96, value);
        }
    }

    /**
     * @dev Returns the downcasted int88 from int256, reverting on
     * overflow (when the input is less than smallest int88 or
     * greater than largest int88).
     *
     * Counterpart to Solidity's `int88` operator.
     *
     * Requirements:
     *
     * - input must fit into 88 bits
     */
    function toInt88(int256 value) internal pure returns (int88 downcasted) {
        downcasted = int88(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(88, value);
        }
    }

    /**
     * @dev Returns the downcasted int80 from int256, reverting on
     * overflow (when the input is less than smallest int80 or
     * greater than largest int80).
     *
     * Counterpart to Solidity's `int80` operator.
     *
     * Requirements:
     *
     * - input must fit into 80 bits
     */
    function toInt80(int256 value) internal pure returns (int80 downcasted) {
        downcasted = int80(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(80, value);
        }
    }

    /**
     * @dev Returns the downcasted int72 from int256, reverting on
     * overflow (when the input is less than smallest int72 or
     * greater than largest int72).
     *
     * Counterpart to Solidity's `int72` operator.
     *
     * Requirements:
     *
     * - input must fit into 72 bits
     */
    function toInt72(int256 value) internal pure returns (int72 downcasted) {
        downcasted = int72(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(72, value);
        }
    }

    /**
     * @dev Returns the downcasted int64 from int256, reverting on
     * overflow (when the input is less than smallest int64 or
     * greater than largest int64).
     *
     * Counterpart to Solidity's `int64` operator.
     *
     * Requirements:
     *
     * - input must fit into 64 bits
     */
    function toInt64(int256 value) internal pure returns (int64 downcasted) {
        downcasted = int64(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(64, value);
        }
    }

    /**
     * @dev Returns the downcasted int56 from int256, reverting on
     * overflow (when the input is less than smallest int56 or
     * greater than largest int56).
     *
     * Counterpart to Solidity's `int56` operator.
     *
     * Requirements:
     *
     * - input must fit into 56 bits
     */
    function toInt56(int256 value) internal pure returns (int56 downcasted) {
        downcasted = int56(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(56, value);
        }
    }

    /**
     * @dev Returns the downcasted int48 from int256, reverting on
     * overflow (when the input is less than smallest int48 or
     * greater than largest int48).
     *
     * Counterpart to Solidity's `int48` operator.
     *
     * Requirements:
     *
     * - input must fit into 48 bits
     */
    function toInt48(int256 value) internal pure returns (int48 downcasted) {
        downcasted = int48(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(48, value);
        }
    }

    /**
     * @dev Returns the downcasted int40 from int256, reverting on
     * overflow (when the input is less than smallest int40 or
     * greater than largest int40).
     *
     * Counterpart to Solidity's `int40` operator.
     *
     * Requirements:
     *
     * - input must fit into 40 bits
     */
    function toInt40(int256 value) internal pure returns (int40 downcasted) {
        downcasted = int40(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(40, value);
        }
    }

    /**
     * @dev Returns the downcasted int32 from int256, reverting on
     * overflow (when the input is less than smallest int32 or
     * greater than largest int32).
     *
     * Counterpart to Solidity's `int32` operator.
     *
     * Requirements:
     *
     * - input must fit into 32 bits
     */
    function toInt32(int256 value) internal pure returns (int32 downcasted) {
        downcasted = int32(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(32, value);
        }
    }

    /**
     * @dev Returns the downcasted int24 from int256, reverting on
     * overflow (when the input is less than smallest int24 or
     * greater than largest int24).
     *
     * Counterpart to Solidity's `int24` operator.
     *
     * Requirements:
     *
     * - input must fit into 24 bits
     */
    function toInt24(int256 value) internal pure returns (int24 downcasted) {
        downcasted = int24(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(24, value);
        }
    }

    /**
     * @dev Returns the downcasted int16 from int256, reverting on
     * overflow (when the input is less than smallest int16 or
     * greater than largest int16).
     *
     * Counterpart to Solidity's `int16` operator.
     *
     * Requirements:
     *
     * - input must fit into 16 bits
     */
    function toInt16(int256 value) internal pure returns (int16 downcasted) {
        downcasted = int16(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(16, value);
        }
    }

    /**
     * @dev Returns the downcasted int8 from int256, reverting on
     * overflow (when the input is less than smallest int8 or
     * greater than largest int8).
     *
     * Counterpart to Solidity's `int8` operator.
     *
     * Requirements:
     *
     * - input must fit into 8 bits
     */
    function toInt8(int256 value) internal pure returns (int8 downcasted) {
        downcasted = int8(value);
        if (downcasted != value) {
            revert SafeCastOverflowedIntDowncast(8, value);
        }
    }

    /**
     * @dev Converts an unsigned uint256 into a signed int256.
     *
     * Requirements:
     *
     * - input must be less than or equal to maxInt256.
     */
    function toInt256(uint256 value) internal pure returns (int256) {
        // Note: Unsafe cast below is okay because `type(int256).max` is guaranteed to be positive
        if (value > uint256(type(int256).max)) {
            revert SafeCastOverflowedUintToInt(value);
        }
        return int256(value);
    }

    /**
     * @dev Cast a boolean (false or true) to a uint256 (0 or 1) with no jump.
     */
    function toUint(bool b) internal pure returns (uint256 u) {
        assembly ("memory-safe") {
            u := iszero(iszero(b))
        }
    }
}

// File node_modules/@openzeppelin/contracts/utils/math/Math.sol

// OpenZeppelin Contracts (last updated v5.3.0) (utils/math/Math.sol)

/**
 * @dev Standard math utilities missing in the Solidity language.
 */
library Math {
    enum Rounding {
        Floor, // Toward negative infinity
        Ceil, // Toward positive infinity
        Trunc, // Toward zero
        Expand // Away from zero
    }

    /**
     * @dev Return the 512-bit addition of two uint256.
     *
     * The result is stored in two 256 variables such that sum = high * 2²⁵⁶ + low.
     */
    function add512(uint256 a, uint256 b) internal pure returns (uint256 high, uint256 low) {
        assembly ("memory-safe") {
            low := add(a, b)
            high := lt(low, a)
        }
    }

    /**
     * @dev Return the 512-bit multiplication of two uint256.
     *
     * The result is stored in two 256 variables such that product = high * 2²⁵⁶ + low.
     */
    function mul512(uint256 a, uint256 b) internal pure returns (uint256 high, uint256 low) {
        // 512-bit multiply [high low] = x * y. Compute the product mod 2²⁵⁶ and mod 2²⁵⁶ - 1, then use
        // the Chinese Remainder Theorem to reconstruct the 512 bit result. The result is stored in two 256
        // variables such that product = high * 2²⁵⁶ + low.
        assembly ("memory-safe") {
            let mm := mulmod(a, b, not(0))
            low := mul(a, b)
            high := sub(sub(mm, low), lt(mm, low))
        }
    }

    /**
     * @dev Returns the addition of two unsigned integers, with a success flag (no overflow).
     */
    function tryAdd(uint256 a, uint256 b) internal pure returns (bool success, uint256 result) {
        unchecked {
            uint256 c = a + b;
            success = c >= a;
            result = c * SafeCast.toUint(success);
        }
    }

    /**
     * @dev Returns the subtraction of two unsigned integers, with a success flag (no overflow).
     */
    function trySub(uint256 a, uint256 b) internal pure returns (bool success, uint256 result) {
        unchecked {
            uint256 c = a - b;
            success = c <= a;
            result = c * SafeCast.toUint(success);
        }
    }

    /**
     * @dev Returns the multiplication of two unsigned integers, with a success flag (no overflow).
     */
    function tryMul(uint256 a, uint256 b) internal pure returns (bool success, uint256 result) {
        unchecked {
            uint256 c = a * b;
            assembly ("memory-safe") {
                // Only true when the multiplication doesn't overflow
                // (c / a == b) || (a == 0)
                success := or(eq(div(c, a), b), iszero(a))
            }
            // equivalent to: success ? c : 0
            result = c * SafeCast.toUint(success);
        }
    }

    /**
     * @dev Returns the division of two unsigned integers, with a success flag (no division by zero).
     */
    function tryDiv(uint256 a, uint256 b) internal pure returns (bool success, uint256 result) {
        unchecked {
            success = b > 0;
            assembly ("memory-safe") {
                // The `DIV` opcode returns zero when the denominator is 0.
                result := div(a, b)
            }
        }
    }

    /**
     * @dev Returns the remainder of dividing two unsigned integers, with a success flag (no division by zero).
     */
    function tryMod(uint256 a, uint256 b) internal pure returns (bool success, uint256 result) {
        unchecked {
            success = b > 0;
            assembly ("memory-safe") {
                // The `MOD` opcode returns zero when the denominator is 0.
                result := mod(a, b)
            }
        }
    }

    /**
     * @dev Unsigned saturating addition, bounds to `2²⁵⁶ - 1` instead of overflowing.
     */
    function saturatingAdd(uint256 a, uint256 b) internal pure returns (uint256) {
        (bool success, uint256 result) = tryAdd(a, b);
        return ternary(success, result, type(uint256).max);
    }

    /**
     * @dev Unsigned saturating subtraction, bounds to zero instead of overflowing.
     */
    function saturatingSub(uint256 a, uint256 b) internal pure returns (uint256) {
        (, uint256 result) = trySub(a, b);
        return result;
    }

    /**
     * @dev Unsigned saturating multiplication, bounds to `2²⁵⁶ - 1` instead of overflowing.
     */
    function saturatingMul(uint256 a, uint256 b) internal pure returns (uint256) {
        (bool success, uint256 result) = tryMul(a, b);
        return ternary(success, result, type(uint256).max);
    }

    /**
     * @dev Branchless ternary evaluation for `a ? b : c`. Gas costs are constant.
     *
     * IMPORTANT: This function may reduce bytecode size and consume less gas when used standalone.
     * However, the compiler may optimize Solidity ternary operations (i.e. `a ? b : c`) to only compute
     * one branch when needed, making this function more expensive.
     */
    function ternary(bool condition, uint256 a, uint256 b) internal pure returns (uint256) {
        unchecked {
            // branchless ternary works because:
            // b ^ (a ^ b) == a
            // b ^ 0 == b
            return b ^ ((a ^ b) * SafeCast.toUint(condition));
        }
    }

    /**
     * @dev Returns the largest of two numbers.
     */
    function max(uint256 a, uint256 b) internal pure returns (uint256) {
        return ternary(a > b, a, b);
    }

    /**
     * @dev Returns the smallest of two numbers.
     */
    function min(uint256 a, uint256 b) internal pure returns (uint256) {
        return ternary(a < b, a, b);
    }

    /**
     * @dev Returns the average of two numbers. The result is rounded towards
     * zero.
     */
    function average(uint256 a, uint256 b) internal pure returns (uint256) {
        // (a + b) / 2 can overflow.
        return (a & b) + (a ^ b) / 2;
    }

    /**
     * @dev Returns the ceiling of the division of two numbers.
     *
     * This differs from standard division with `/` in that it rounds towards infinity instead
     * of rounding towards zero.
     */
    function ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        if (b == 0) {
            // Guarantee the same behavior as in a regular Solidity division.
            Panic.panic(Panic.DIVISION_BY_ZERO);
        }

        // The following calculation ensures accurate ceiling division without overflow.
        // Since a is non-zero, (a - 1) / b will not overflow.
        // The largest possible result occurs when (a - 1) / b is type(uint256).max,
        // but the largest value we can obtain is type(uint256).max - 1, which happens
        // when a = type(uint256).max and b = 1.
        unchecked {
            return SafeCast.toUint(a > 0) * ((a - 1) / b + 1);
        }
    }

    /**
     * @dev Calculates floor(x * y / denominator) with full precision. Throws if result overflows a uint256 or
     * denominator == 0.
     *
     * Original credit to Remco Bloemen under MIT license (https://xn--2-umb.com/21/muldiv) with further edits by
     * Uniswap Labs also under MIT license.
     */
    function mulDiv(uint256 x, uint256 y, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            (uint256 high, uint256 low) = mul512(x, y);

            // Handle non-overflow cases, 256 by 256 division.
            if (high == 0) {
                // Solidity will revert if denominator == 0, unlike the div opcode on its own.
                // The surrounding unchecked block does not change this fact.
                // See https://docs.soliditylang.org/en/latest/control-structures.html#checked-or-unchecked-arithmetic.
                return low / denominator;
            }

            // Make sure the result is less than 2²⁵⁶. Also prevents denominator == 0.
            if (denominator <= high) {
                Panic.panic(ternary(denominator == 0, Panic.DIVISION_BY_ZERO, Panic.UNDER_OVERFLOW));
            }

            ///////////////////////////////////////////////
            // 512 by 256 division.
            ///////////////////////////////////////////////

            // Make division exact by subtracting the remainder from [high low].
            uint256 remainder;
            assembly ("memory-safe") {
                // Compute remainder using mulmod.
                remainder := mulmod(x, y, denominator)

                // Subtract 256 bit number from 512 bit number.
                high := sub(high, gt(remainder, low))
                low := sub(low, remainder)
            }

            // Factor powers of two out of denominator and compute largest power of two divisor of denominator.
            // Always >= 1. See https://cs.stackexchange.com/q/138556/92363.

            uint256 twos = denominator & (0 - denominator);
            assembly ("memory-safe") {
                // Divide denominator by twos.
                denominator := div(denominator, twos)

                // Divide [high low] by twos.
                low := div(low, twos)

                // Flip twos such that it is 2²⁵⁶ / twos. If twos is zero, then it becomes one.
                twos := add(div(sub(0, twos), twos), 1)
            }

            // Shift in bits from high into low.
            low |= high * twos;

            // Invert denominator mod 2²⁵⁶. Now that denominator is an odd number, it has an inverse modulo 2²⁵⁶ such
            // that denominator * inv ≡ 1 mod 2²⁵⁶. Compute the inverse by starting with a seed that is correct for
            // four bits. That is, denominator * inv ≡ 1 mod 2⁴.
            uint256 inverse = (3 * denominator) ^ 2;

            // Use the Newton-Raphson iteration to improve the precision. Thanks to Hensel's lifting lemma, this also
            // works in modular arithmetic, doubling the correct bits in each step.
            inverse *= 2 - denominator * inverse; // inverse mod 2⁸
            inverse *= 2 - denominator * inverse; // inverse mod 2¹⁶
            inverse *= 2 - denominator * inverse; // inverse mod 2³²
            inverse *= 2 - denominator * inverse; // inverse mod 2⁶⁴
            inverse *= 2 - denominator * inverse; // inverse mod 2¹²⁸
            inverse *= 2 - denominator * inverse; // inverse mod 2²⁵⁶

            // Because the division is now exact we can divide by multiplying with the modular inverse of denominator.
            // This will give us the correct result modulo 2²⁵⁶. Since the preconditions guarantee that the outcome is
            // less than 2²⁵⁶, this is the final result. We don't need to compute the high bits of the result and high
            // is no longer required.
            result = low * inverse;
            return result;
        }
    }

    /**
     * @dev Calculates x * y / denominator with full precision, following the selected rounding direction.
     */
    function mulDiv(uint256 x, uint256 y, uint256 denominator, Rounding rounding) internal pure returns (uint256) {
        return mulDiv(x, y, denominator) + SafeCast.toUint(unsignedRoundsUp(rounding) && mulmod(x, y, denominator) > 0);
    }

    /**
     * @dev Calculates floor(x * y >> n) with full precision. Throws if result overflows a uint256.
     */
    function mulShr(uint256 x, uint256 y, uint8 n) internal pure returns (uint256 result) {
        unchecked {
            (uint256 high, uint256 low) = mul512(x, y);
            if (high >= 1 << n) {
                Panic.panic(Panic.UNDER_OVERFLOW);
            }
            return (high << (256 - n)) | (low >> n);
        }
    }

    /**
     * @dev Calculates x * y >> n with full precision, following the selected rounding direction.
     */
    function mulShr(uint256 x, uint256 y, uint8 n, Rounding rounding) internal pure returns (uint256) {
        return mulShr(x, y, n) + SafeCast.toUint(unsignedRoundsUp(rounding) && mulmod(x, y, 1 << n) > 0);
    }

    /**
     * @dev Calculate the modular multiplicative inverse of a number in Z/nZ.
     *
     * If n is a prime, then Z/nZ is a field. In that case all elements are inversible, except 0.
     * If n is not a prime, then Z/nZ is not a field, and some elements might not be inversible.
     *
     * If the input value is not inversible, 0 is returned.
     *
     * NOTE: If you know for sure that n is (big) a prime, it may be cheaper to use Fermat's little theorem and get the
     * inverse using `Math.modExp(a, n - 2, n)`. See {invModPrime}.
     */
    function invMod(uint256 a, uint256 n) internal pure returns (uint256) {
        unchecked {
            if (n == 0) return 0;

            // The inverse modulo is calculated using the Extended Euclidean Algorithm (iterative version)
            // Used to compute integers x and y such that: ax + ny = gcd(a, n).
            // When the gcd is 1, then the inverse of a modulo n exists and it's x.
            // ax + ny = 1
            // ax = 1 + (-y)n
            // ax ≡ 1 (mod n) # x is the inverse of a modulo n

            // If the remainder is 0 the gcd is n right away.
            uint256 remainder = a % n;
            uint256 gcd = n;

            // Therefore the initial coefficients are:
            // ax + ny = gcd(a, n) = n
            // 0a + 1n = n
            int256 x = 0;
            int256 y = 1;

            while (remainder != 0) {
                uint256 quotient = gcd / remainder;

                (gcd, remainder) = (
                    // The old remainder is the next gcd to try.
                    remainder,
                    // Compute the next remainder.
                    // Can't overflow given that (a % gcd) * (gcd // (a % gcd)) <= gcd
                    // where gcd is at most n (capped to type(uint256).max)
                    gcd - remainder * quotient
                );

                (x, y) = (
                    // Increment the coefficient of a.
                    y,
                    // Decrement the coefficient of n.
                    // Can overflow, but the result is casted to uint256 so that the
                    // next value of y is "wrapped around" to a value between 0 and n - 1.
                    x - y * int256(quotient)
                );
            }

            if (gcd != 1) return 0; // No inverse exists.
            return ternary(x < 0, n - uint256(-x), uint256(x)); // Wrap the result if it's negative.
        }
    }

    /**
     * @dev Variant of {invMod}. More efficient, but only works if `p` is known to be a prime greater than `2`.
     *
     * From https://en.wikipedia.org/wiki/Fermat%27s_little_theorem[Fermat's little theorem], we know that if p is
     * prime, then `a**(p-1) ≡ 1 mod p`. As a consequence, we have `a * a**(p-2) ≡ 1 mod p`, which means that
     * `a**(p-2)` is the modular multiplicative inverse of a in Fp.
     *
     * NOTE: this function does NOT check that `p` is a prime greater than `2`.
     */
    function invModPrime(uint256 a, uint256 p) internal view returns (uint256) {
        unchecked {
            return Math.modExp(a, p - 2, p);
        }
    }

    /**
     * @dev Returns the modular exponentiation of the specified base, exponent and modulus (b ** e % m)
     *
     * Requirements:
     * - modulus can't be zero
     * - underlying staticcall to precompile must succeed
     *
     * IMPORTANT: The result is only valid if the underlying call succeeds. When using this function, make
     * sure the chain you're using it on supports the precompiled contract for modular exponentiation
     * at address 0x05 as specified in https://eips.ethereum.org/EIPS/eip-198[EIP-198]. Otherwise,
     * the underlying function will succeed given the lack of a revert, but the result may be incorrectly
     * interpreted as 0.
     */
    function modExp(uint256 b, uint256 e, uint256 m) internal view returns (uint256) {
        (bool success, uint256 result) = tryModExp(b, e, m);
        if (!success) {
            Panic.panic(Panic.DIVISION_BY_ZERO);
        }
        return result;
    }

    /**
     * @dev Returns the modular exponentiation of the specified base, exponent and modulus (b ** e % m).
     * It includes a success flag indicating if the operation succeeded. Operation will be marked as failed if trying
     * to operate modulo 0 or if the underlying precompile reverted.
     *
     * IMPORTANT: The result is only valid if the success flag is true. When using this function, make sure the chain
     * you're using it on supports the precompiled contract for modular exponentiation at address 0x05 as specified in
     * https://eips.ethereum.org/EIPS/eip-198[EIP-198]. Otherwise, the underlying function will succeed given the lack
     * of a revert, but the result may be incorrectly interpreted as 0.
     */
    function tryModExp(uint256 b, uint256 e, uint256 m) internal view returns (bool success, uint256 result) {
        if (m == 0) return (false, 0);
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            // | Offset    | Content    | Content (Hex)                                                      |
            // |-----------|------------|--------------------------------------------------------------------|
            // | 0x00:0x1f | size of b  | 0x0000000000000000000000000000000000000000000000000000000000000020 |
            // | 0x20:0x3f | size of e  | 0x0000000000000000000000000000000000000000000000000000000000000020 |
            // | 0x40:0x5f | size of m  | 0x0000000000000000000000000000000000000000000000000000000000000020 |
            // | 0x60:0x7f | value of b | 0x<.............................................................b> |
            // | 0x80:0x9f | value of e | 0x<.............................................................e> |
            // | 0xa0:0xbf | value of m | 0x<.............................................................m> |
            mstore(ptr, 0x20)
            mstore(add(ptr, 0x20), 0x20)
            mstore(add(ptr, 0x40), 0x20)
            mstore(add(ptr, 0x60), b)
            mstore(add(ptr, 0x80), e)
            mstore(add(ptr, 0xa0), m)

            // Given the result < m, it's guaranteed to fit in 32 bytes,
            // so we can use the memory scratch space located at offset 0.
            success := staticcall(gas(), 0x05, ptr, 0xc0, 0x00, 0x20)
            result := mload(0x00)
        }
    }

    /**
     * @dev Variant of {modExp} that supports inputs of arbitrary length.
     */
    function modExp(bytes memory b, bytes memory e, bytes memory m) internal view returns (bytes memory) {
        (bool success, bytes memory result) = tryModExp(b, e, m);
        if (!success) {
            Panic.panic(Panic.DIVISION_BY_ZERO);
        }
        return result;
    }

    /**
     * @dev Variant of {tryModExp} that supports inputs of arbitrary length.
     */
    function tryModExp(
        bytes memory b,
        bytes memory e,
        bytes memory m
    ) internal view returns (bool success, bytes memory result) {
        if (_zeroBytes(m)) return (false, new bytes(0));

        uint256 mLen = m.length;

        // Encode call args in result and move the free memory pointer
        result = abi.encodePacked(b.length, e.length, mLen, b, e, m);

        assembly ("memory-safe") {
            let dataPtr := add(result, 0x20)
            // Write result on top of args to avoid allocating extra memory.
            success := staticcall(gas(), 0x05, dataPtr, mload(result), dataPtr, mLen)
            // Overwrite the length.
            // result.length > returndatasize() is guaranteed because returndatasize() == m.length
            mstore(result, mLen)
            // Set the memory pointer after the returned data.
            mstore(0x40, add(dataPtr, mLen))
        }
    }

    /**
     * @dev Returns whether the provided byte array is zero.
     */
    function _zeroBytes(bytes memory byteArray) private pure returns (bool) {
        for (uint256 i = 0; i < byteArray.length; ++i) {
            if (byteArray[i] != 0) {
                return false;
            }
        }
        return true;
    }

    /**
     * @dev Returns the square root of a number. If the number is not a perfect square, the value is rounded
     * towards zero.
     *
     * This method is based on Newton's method for computing square roots; the algorithm is restricted to only
     * using integer operations.
     */
    function sqrt(uint256 a) internal pure returns (uint256) {
        unchecked {
            // Take care of easy edge cases when a == 0 or a == 1
            if (a <= 1) {
                return a;
            }

            // In this function, we use Newton's method to get a root of `f(x) := x² - a`. It involves building a
            // sequence x_n that converges toward sqrt(a). For each iteration x_n, we also define the error between
            // the current value as `ε_n = | x_n - sqrt(a) |`.
            //
            // For our first estimation, we consider `e` the smallest power of 2 which is bigger than the square root
            // of the target. (i.e. `2**(e-1) ≤ sqrt(a) < 2**e`). We know that `e ≤ 128` because `(2¹²⁸)² = 2²⁵⁶` is
            // bigger than any uint256.
            //
            // By noticing that
            // `2**(e-1) ≤ sqrt(a) < 2**e → (2**(e-1))² ≤ a < (2**e)² → 2**(2*e-2) ≤ a < 2**(2*e)`
            // we can deduce that `e - 1` is `log2(a) / 2`. We can thus compute `x_n = 2**(e-1)` using a method similar
            // to the msb function.
            uint256 aa = a;
            uint256 xn = 1;

            if (aa >= (1 << 128)) {
                aa >>= 128;
                xn <<= 64;
            }
            if (aa >= (1 << 64)) {
                aa >>= 64;
                xn <<= 32;
            }
            if (aa >= (1 << 32)) {
                aa >>= 32;
                xn <<= 16;
            }
            if (aa >= (1 << 16)) {
                aa >>= 16;
                xn <<= 8;
            }
            if (aa >= (1 << 8)) {
                aa >>= 8;
                xn <<= 4;
            }
            if (aa >= (1 << 4)) {
                aa >>= 4;
                xn <<= 2;
            }
            if (aa >= (1 << 2)) {
                xn <<= 1;
            }

            // We now have x_n such that `x_n = 2**(e-1) ≤ sqrt(a) < 2**e = 2 * x_n`. This implies ε_n ≤ 2**(e-1).
            //
            // We can refine our estimation by noticing that the middle of that interval minimizes the error.
            // If we move x_n to equal 2**(e-1) + 2**(e-2), then we reduce the error to ε_n ≤ 2**(e-2).
            // This is going to be our x_0 (and ε_0)
            xn = (3 * xn) >> 1; // ε_0 := | x_0 - sqrt(a) | ≤ 2**(e-2)

            // From here, Newton's method give us:
            // x_{n+1} = (x_n + a / x_n) / 2
            //
            // One should note that:
            // x_{n+1}² - a = ((x_n + a / x_n) / 2)² - a
            //              = ((x_n² + a) / (2 * x_n))² - a
            //              = (x_n⁴ + 2 * a * x_n² + a²) / (4 * x_n²) - a
            //              = (x_n⁴ + 2 * a * x_n² + a² - 4 * a * x_n²) / (4 * x_n²)
            //              = (x_n⁴ - 2 * a * x_n² + a²) / (4 * x_n²)
            //              = (x_n² - a)² / (2 * x_n)²
            //              = ((x_n² - a) / (2 * x_n))²
            //              ≥ 0
            // Which proves that for all n ≥ 1, sqrt(a) ≤ x_n
            //
            // This gives us the proof of quadratic convergence of the sequence:
            // ε_{n+1} = | x_{n+1} - sqrt(a) |
            //         = | (x_n + a / x_n) / 2 - sqrt(a) |
            //         = | (x_n² + a - 2*x_n*sqrt(a)) / (2 * x_n) |
            //         = | (x_n - sqrt(a))² / (2 * x_n) |
            //         = | ε_n² / (2 * x_n) |
            //         = ε_n² / | (2 * x_n) |
            //
            // For the first iteration, we have a special case where x_0 is known:
            // ε_1 = ε_0² / | (2 * x_0) |
            //     ≤ (2**(e-2))² / (2 * (2**(e-1) + 2**(e-2)))
            //     ≤ 2**(2*e-4) / (3 * 2**(e-1))
            //     ≤ 2**(e-3) / 3
            //     ≤ 2**(e-3-log2(3))
            //     ≤ 2**(e-4.5)
            //
            // For the following iterations, we use the fact that, 2**(e-1) ≤ sqrt(a) ≤ x_n:
            // ε_{n+1} = ε_n² / | (2 * x_n) |
            //         ≤ (2**(e-k))² / (2 * 2**(e-1))
            //         ≤ 2**(2*e-2*k) / 2**e
            //         ≤ 2**(e-2*k)
            xn = (xn + a / xn) >> 1; // ε_1 := | x_1 - sqrt(a) | ≤ 2**(e-4.5)  -- special case, see above
            xn = (xn + a / xn) >> 1; // ε_2 := | x_2 - sqrt(a) | ≤ 2**(e-9)    -- general case with k = 4.5
            xn = (xn + a / xn) >> 1; // ε_3 := | x_3 - sqrt(a) | ≤ 2**(e-18)   -- general case with k = 9
            xn = (xn + a / xn) >> 1; // ε_4 := | x_4 - sqrt(a) | ≤ 2**(e-36)   -- general case with k = 18
            xn = (xn + a / xn) >> 1; // ε_5 := | x_5 - sqrt(a) | ≤ 2**(e-72)   -- general case with k = 36
            xn = (xn + a / xn) >> 1; // ε_6 := | x_6 - sqrt(a) | ≤ 2**(e-144)  -- general case with k = 72

            // Because e ≤ 128 (as discussed during the first estimation phase), we know have reached a precision
            // ε_6 ≤ 2**(e-144) < 1. Given we're operating on integers, then we can ensure that xn is now either
            // sqrt(a) or sqrt(a) + 1.
            return xn - SafeCast.toUint(xn > a / xn);
        }
    }

    /**
     * @dev Calculates sqrt(a), following the selected rounding direction.
     */
    function sqrt(uint256 a, Rounding rounding) internal pure returns (uint256) {
        unchecked {
            uint256 result = sqrt(a);
            return result + SafeCast.toUint(unsignedRoundsUp(rounding) && result * result < a);
        }
    }

    /**
     * @dev Return the log in base 2 of a positive value rounded towards zero.
     * Returns 0 if given 0.
     */
    function log2(uint256 x) internal pure returns (uint256 r) {
        // If value has upper 128 bits set, log2 result is at least 128
        r = SafeCast.toUint(x > 0xffffffffffffffffffffffffffffffff) << 7;
        // If upper 64 bits of 128-bit half set, add 64 to result
        r |= SafeCast.toUint((x >> r) > 0xffffffffffffffff) << 6;
        // If upper 32 bits of 64-bit half set, add 32 to result
        r |= SafeCast.toUint((x >> r) > 0xffffffff) << 5;
        // If upper 16 bits of 32-bit half set, add 16 to result
        r |= SafeCast.toUint((x >> r) > 0xffff) << 4;
        // If upper 8 bits of 16-bit half set, add 8 to result
        r |= SafeCast.toUint((x >> r) > 0xff) << 3;
        // If upper 4 bits of 8-bit half set, add 4 to result
        r |= SafeCast.toUint((x >> r) > 0xf) << 2;

        // Shifts value right by the current result and use it as an index into this lookup table:
        //
        // | x (4 bits) |  index  | table[index] = MSB position |
        // |------------|---------|-----------------------------|
        // |    0000    |    0    |        table[0] = 0         |
        // |    0001    |    1    |        table[1] = 0         |
        // |    0010    |    2    |        table[2] = 1         |
        // |    0011    |    3    |        table[3] = 1         |
        // |    0100    |    4    |        table[4] = 2         |
        // |    0101    |    5    |        table[5] = 2         |
        // |    0110    |    6    |        table[6] = 2         |
        // |    0111    |    7    |        table[7] = 2         |
        // |    1000    |    8    |        table[8] = 3         |
        // |    1001    |    9    |        table[9] = 3         |
        // |    1010    |   10    |        table[10] = 3        |
        // |    1011    |   11    |        table[11] = 3        |
        // |    1100    |   12    |        table[12] = 3        |
        // |    1101    |   13    |        table[13] = 3        |
        // |    1110    |   14    |        table[14] = 3        |
        // |    1111    |   15    |        table[15] = 3        |
        //
        // The lookup table is represented as a 32-byte value with the MSB positions for 0-15 in the last 16 bytes.
        assembly ("memory-safe") {
            r := or(r, byte(shr(r, x), 0x0000010102020202030303030303030300000000000000000000000000000000))
        }
    }

    /**
     * @dev Return the log in base 2, following the selected rounding direction, of a positive value.
     * Returns 0 if given 0.
     */
    function log2(uint256 value, Rounding rounding) internal pure returns (uint256) {
        unchecked {
            uint256 result = log2(value);
            return result + SafeCast.toUint(unsignedRoundsUp(rounding) && 1 << result < value);
        }
    }

    /**
     * @dev Return the log in base 10 of a positive value rounded towards zero.
     * Returns 0 if given 0.
     */
    function log10(uint256 value) internal pure returns (uint256) {
        uint256 result = 0;
        unchecked {
            if (value >= 10 ** 64) {
                value /= 10 ** 64;
                result += 64;
            }
            if (value >= 10 ** 32) {
                value /= 10 ** 32;
                result += 32;
            }
            if (value >= 10 ** 16) {
                value /= 10 ** 16;
                result += 16;
            }
            if (value >= 10 ** 8) {
                value /= 10 ** 8;
                result += 8;
            }
            if (value >= 10 ** 4) {
                value /= 10 ** 4;
                result += 4;
            }
            if (value >= 10 ** 2) {
                value /= 10 ** 2;
                result += 2;
            }
            if (value >= 10 ** 1) {
                result += 1;
            }
        }
        return result;
    }

    /**
     * @dev Return the log in base 10, following the selected rounding direction, of a positive value.
     * Returns 0 if given 0.
     */
    function log10(uint256 value, Rounding rounding) internal pure returns (uint256) {
        unchecked {
            uint256 result = log10(value);
            return result + SafeCast.toUint(unsignedRoundsUp(rounding) && 10 ** result < value);
        }
    }

    /**
     * @dev Return the log in base 256 of a positive value rounded towards zero.
     * Returns 0 if given 0.
     *
     * Adding one to the result gives the number of pairs of hex symbols needed to represent `value` as a hex string.
     */
    function log256(uint256 x) internal pure returns (uint256 r) {
        // If value has upper 128 bits set, log2 result is at least 128
        r = SafeCast.toUint(x > 0xffffffffffffffffffffffffffffffff) << 7;
        // If upper 64 bits of 128-bit half set, add 64 to result
        r |= SafeCast.toUint((x >> r) > 0xffffffffffffffff) << 6;
        // If upper 32 bits of 64-bit half set, add 32 to result
        r |= SafeCast.toUint((x >> r) > 0xffffffff) << 5;
        // If upper 16 bits of 32-bit half set, add 16 to result
        r |= SafeCast.toUint((x >> r) > 0xffff) << 4;
        // Add 1 if upper 8 bits of 16-bit half set, and divide accumulated result by 8
        return (r >> 3) | SafeCast.toUint((x >> r) > 0xff);
    }

    /**
     * @dev Return the log in base 256, following the selected rounding direction, of a positive value.
     * Returns 0 if given 0.
     */
    function log256(uint256 value, Rounding rounding) internal pure returns (uint256) {
        unchecked {
            uint256 result = log256(value);
            return result + SafeCast.toUint(unsignedRoundsUp(rounding) && 1 << (result << 3) < value);
        }
    }

    /**
     * @dev Returns whether a provided rounding mode is considered rounding up for unsigned integers.
     */
    function unsignedRoundsUp(Rounding rounding) internal pure returns (bool) {
        return uint8(rounding) % 2 == 1;
    }
}

// File contracts/app/lib/FixedPointMath.sol

/// @title FixedPointMath
/// @notice Wad (1e18) logarithm and exponential for the oracle (ARCHITECTURE 8.1, 8.2), the speed-limit factor
///         1.1^(dt/1800), and thin wrappers over OpenZeppelin `Math` for square root and full-precision mulDiv.
/// @dev `lnWad` and `expWad` are ported from Solady `FixedPointMathLib` (MIT, https://github.com/Vectorized/solady,
///      tag v0.1.26, src/utils/FixedPointMathLib.sol), which credits Remco Bloemen (MIT, https://2π.com/22/exp-ln).
///      The rational approximations and constants are copied verbatim. Changes in the port: the domain checks revert
///      with Solidity custom errors (same names and selectors as Solady) so they appear in callers' ABIs.
///
///      Rounding, per function (tested in test/app/lib/fixed-point-math.test.js against an independent BigInt
///      reference with 60 significant digits):
///        - lnWad:   approximation, |error| < 1.06 wei measured over the whole domain, almost always below the
///                   exact value (98.6% of cases) but NOT strictly directed; over-estimates are < 1 wei.
///                   Monotonically non-decreasing.
///        - expWad:  approximation with relative error < 1e-17 (+ integer truncation of the result); NOT directed.
///                   Monotonically non-decreasing. Returns 0 for x <= ln(0.5e-18).
///        - powBpsTime: rounds DOWN (result <= the exact value, never above), within 1e-12 relative for the
///                   oracle's use (1.1 per 1,800 s). Exactly 1e18 when dt == 0 or rateBps == 0. Saturates at 1e36.
///        - sqrt:    floor.
///        - mulDiv:  floor. mulDivUp: ceiling. Both revert if the result does not fit in uint256 or d == 0.
library FixedPointMath {
    /// @notice lnWad of a non-positive number.
    error LnWadUndefined();
    /// @notice expWad of an input whose result does not fit in int256 (x >= ~135.3e18).
    error ExpOverflow();

    uint256 internal constant WAD = KeelConstants.WAD;

    /// @notice Saturation value of powBpsTime: 1e18 as a real factor (1e36 Wad). A factor this large already spans
    ///         the 1e-12 to 1e30 Wad price range in a few steps, and pO x POW_MAX still fits in uint256.
    uint256 internal constant POW_MAX = 1e36;
    /// @dev floor(ln(1e18) * 1e18): exponents at or above this saturate to POW_MAX.
    int256 private constant POW_MAX_X = 41_446_531_673_892_822_312;
    /// @dev Downward guard on ln(base) in powBpsTime, in wei. The measured |lnWad error| is <= 1 wei.
    int256 private constant LN_GUARD = 1;
    /// @dev Downward guard on the final exponential in powBpsTime: one part in 1e14, plus 1 wei.
    uint256 private constant EXP_GUARD_DIV = 1e14;

    /// @notice Natural logarithm of a Wad number, in Wad.
    /// @param x the argument, Wad; must be > 0.
    /// @return r ln(x / 1e18) * 1e18 (negative for x < 1e18).
    function lnWad(int256 x) internal pure returns (int256 r) {
        if (x <= 0) revert LnWadUndefined();
        /// @solidity memory-safe-assembly
        assembly {
            // We want to convert `x` from `10**18` fixed point to `2**96` fixed point.
            // We do this by multiplying by `2**96 / 10**18`. But since
            // `ln(x * C) = ln(x) + ln(C)`, we can simply do nothing here
            // and add `ln(2**96 / 10**18)` at the end.

            // Compute `k = log2(x) - 96`, `r = 159 - k = 255 - log2(x) = 255 ^ log2(x)`.
            r := shl(7, lt(0xffffffffffffffffffffffffffffffff, x))
            r := or(r, shl(6, lt(0xffffffffffffffff, shr(r, x))))
            r := or(r, shl(5, lt(0xffffffff, shr(r, x))))
            r := or(r, shl(4, lt(0xffff, shr(r, x))))
            r := or(r, shl(3, lt(0xff, shr(r, x))))
            // forgefmt: disable-next-item
            r := xor(r, byte(and(0x1f, shr(shr(r, x), 0x8421084210842108cc6318c6db6d54be)),
                0xf8f9f9faf9fdfafbf9fdfcfdfafbfcfef9fafdfafcfcfbfefafafcfbffffffff))

            // Reduce range of x to (1, 2) * 2**96
            // ln(2^k * x) = k * ln(2) + ln(x)
            x := shr(159, shl(r, x))

            // Evaluate using a (8, 8)-term rational approximation.
            // `p` is made monic, we will multiply by a scale factor later.
            // forgefmt: disable-next-item
            let p := sub( // This heavily nested expression is to avoid stack-too-deep for via-ir.
                sar(96, mul(add(43456485725739037958740375743393,
                sar(96, mul(add(24828157081833163892658089445524,
                sar(96, mul(add(3273285459638523848632254066296,
                    x), x))), x))), x)), 11111509109440967052023855526967)
            p := sub(sar(96, mul(p, x)), 45023709667254063763336534515857)
            p := sub(sar(96, mul(p, x)), 14706773417378608786704636184526)
            p := sub(mul(p, x), shl(96, 795164235651350426258249787498))
            // We leave `p` in `2**192` basis so we don't need to scale it back up for the division.

            // `q` is monic by convention.
            let q := add(5573035233440673466300451813936, x)
            q := add(71694874799317883764090561454958, sar(96, mul(x, q)))
            q := add(283447036172924575727196451306956, sar(96, mul(x, q)))
            q := add(401686690394027663651624208769553, sar(96, mul(x, q)))
            q := add(204048457590392012362485061816622, sar(96, mul(x, q)))
            q := add(31853899698501571402653359427138, sar(96, mul(x, q)))
            q := add(909429971244387300277376558375, sar(96, mul(x, q)))

            // `p / q` is in the range `(0, 0.125) * 2**96`.

            // Finalization, we need to:
            // - Multiply by the scale factor `s = 5.549…`.
            // - Add `ln(2**96 / 10**18)`.
            // - Add `k * ln(2)`.
            // - Multiply by `10**18 / 2**96 = 5**18 >> 78`.

            // The q polynomial is known not to have zeros in the domain.
            // No scaling required because p is already `2**96` too large.
            p := sdiv(p, q)
            // Multiply by the scaling factor: `s * 5**18 * 2**96`, base is now `5**18 * 2**192`.
            p := mul(1677202110996718588342820967067443963516166, p)
            // Add `ln(2) * k * 5**18 * 2**192`.
            // forgefmt: disable-next-item
            p := add(mul(16597577552685614221487285958193947469193820559219878177908093499208371, sub(159, r)), p)
            // Add `ln(2**96 / 10**18) * 5**18 * 2**192`.
            p := add(600920179829731861736702779321621459595472258049074101567377883020018308, p)
            // Base conversion: mul `2**18 / 2**192`.
            r := sar(174, p)
        }
    }

    /// @notice e^x for a Wad exponent, in Wad.
    /// @param x the exponent, Wad; must be < ~135.3e18.
    /// @return r exp(x / 1e18) * 1e18 (0 when the result is below 0.5 wei).
    function expWad(int256 x) internal pure returns (int256 r) {
        unchecked {
            // When the result is less than 0.5 we return zero.
            // This happens when `x <= (log(1e-18) * 1e18) ~ -4.15e19`.
            if (x <= -41446531673892822313) return r;

            // When the result is greater than `(2**255 - 1) / 1e18` we can not represent it as
            // an int. This happens when `x >= floor(log((2**255 - 1) / 1e18) * 1e18) ≈ 135`.
            if (x >= 135305999368893231589) revert ExpOverflow();

            // `x` is now in the range `(-42, 136) * 1e18`. Convert to `(-42, 136) * 2**96`
            // for more intermediate precision and a binary basis. This base conversion
            // is a multiplication by 1e18 / 2**96 = 5**18 / 2**78.
            x = (x << 78) / 5 ** 18;

            // Reduce range of x to (-½ ln 2, ½ ln 2) * 2**96 by factoring out powers
            // of two such that exp(x) = exp(x') * 2**k, where k is an integer.
            // Solving this gives k = round(x / log(2)) and x' = x - k * log(2).
            int256 k = ((x << 96) / 54916777467707473351141471128 + 2 ** 95) >> 96;
            x = x - k * 54916777467707473351141471128;

            // `k` is in the range `[-61, 195]`.

            // Evaluate using a (6, 7)-term rational approximation.
            // `p` is made monic, we'll multiply by a scale factor later.
            int256 y = x + 1346386616545796478920950773328;
            y = ((y * x) >> 96) + 57155421227552351082224309758442;
            int256 p = y + x - 94201549194550492254356042504812;
            p = ((p * y) >> 96) + 28719021644029726153956944680412240;
            p = p * x + (4385272521454847904659076985693276 << 96);

            // We leave `p` in `2**192` basis so we don't need to scale it back up for the division.
            int256 q = x - 2855989394907223263936484059900;
            q = ((q * x) >> 96) + 50020603652535783019961831881945;
            q = ((q * x) >> 96) - 533845033583426703283633433725380;
            q = ((q * x) >> 96) + 3604857256930695427073651918091429;
            q = ((q * x) >> 96) - 14423608567350463180887372962807573;
            q = ((q * x) >> 96) + 26449188498355588339934803723976023;

            /// @solidity memory-safe-assembly
            assembly {
                // Div in assembly because solidity adds a zero check despite the unchecked.
                // The q polynomial won't have zeros in the domain as all its roots are complex.
                // No scaling is necessary because p is already `2**96` too large.
                r := sdiv(p, q)
            }

            // r should be in the range `(0.09, 0.25) * 2**96`.

            // We now need to multiply r by:
            // - The scale factor `s ≈ 6.031367120`.
            // - The `2**k` factor from the range reduction.
            // - The `1e18 / 2**96` factor for base conversion.
            // We do this all at once, with an intermediate result in `2**213`
            // basis, so the final right shift is always by a positive amount.
            r = int256((uint256(r) * 3822833074963236453042738258902158003155416615667) >> uint256(195 - k));
        }
    }

    /// @notice (1 + rateBps / 10,000) ^ (dt / period) in Wad, rounded DOWN, saturating at POW_MAX.
    /// @dev Used for the oracle speed limit f = 1.1^(dt/1800) (rateBps = SPEED_LIMIT_BPS, period = TWAP_WINDOW).
    ///      Computed as expWad(lnWad(base) * dt / period) with two downward guards (1 wei on the log, then 1e-14
    ///      relative + 1 wei on the result), so the value is never above the exact power. The result is at least
    ///      1e18 (the exact value is >= 1). Rounding down makes the speed limit slightly tighter, never looser.
    /// @param rateBps growth per period in basis points (1,000 = +10%).
    /// @param dt elapsed time, seconds.
    /// @param period length of one period, seconds; must be > 0.
    /// @return f the factor, Wad, in [1e18, POW_MAX].
    function powBpsTime(uint256 rateBps, uint256 dt, uint256 period) internal pure returns (uint256 f) {
        if (period == 0) revert OutOfBounds();
        if (dt == 0 || rateBps == 0) return WAD;
        if (rateBps > type(uint128).max) revert OutOfBounds(); // keeps base far below 2^255
        int256 l = lnWad(int256(WAD + rateBps * 1e14)) - LN_GUARD;
        if (l <= 0) return WAD; // unreachable for rateBps >= 1 (ln(1.0001) ~ 1e14 wei); kept for safety
        if (dt > type(uint128).max) dt = type(uint128).max; // the result saturates long before this
        uint256 xu = Math.mulDiv(uint256(l), dt, period); // floor
        if (xu >= uint256(POW_MAX_X)) return POW_MAX;
        f = uint256(expWad(int256(xu)));
        unchecked {
            f -= f / EXP_GUARD_DIV + 1; // f >= ~1e18 here, so no underflow
        }
        if (f < WAD) return WAD;
        if (f > POW_MAX) return POW_MAX;
    }

    /// @notice Integer square root, rounded down (OpenZeppelin Math.sqrt).
    /// @param x the radicand.
    /// @return r floor(sqrt(x)).
    function sqrt(uint256 x) internal pure returns (uint256 r) {
        r = Math.sqrt(x);
    }

    /// @notice floor(x * y / d) with a 512-bit intermediate (OpenZeppelin Math.mulDiv).
    /// @dev Reverts if d == 0 or the result overflows uint256.
    function mulDiv(uint256 x, uint256 y, uint256 d) internal pure returns (uint256) {
        return Math.mulDiv(x, y, d);
    }

    /// @notice ceil(x * y / d) with a 512-bit intermediate (OpenZeppelin Math.mulDiv, Rounding.Ceil).
    /// @dev Reverts if d == 0 or the result overflows uint256.
    function mulDivUp(uint256 x, uint256 y, uint256 d) internal pure returns (uint256) {
        return Math.mulDiv(x, y, d, Math.Rounding.Ceil);
    }
}

// File contracts/app/lib/RiskLib.sol

/// @title RiskLib
/// @notice Pure risk arithmetic of KeelCredit (ARCHITECTURE 5.6, 8.3, 8.5, 8.6, 8.8, with the v2 rules of
///         docs/MODEL_FINDINGS.md): reference reserves, exit value, buy-back cost, LP value, the collateral and
///         volatile-debt ceilings with the x1.25-per-7-days ratchet, and the liquidation size to health 1.10.
/// @dev Internal library (compiled into KeelCredit, no linking). Every formula mirrors model/credit.js exactly,
///      including its rounding, unless a line says otherwise:
///      - x_r = floor sqrt(floor(k_r * 1e18 / p_r)), y_r = floor sqrt(floor(k_r * p_r / 1e18));
///      - V(q) = floor(y_r q / (x_r + q)); C(q) = ceil(y_r q / (x_r - q)), INF if q >= x_r;
///      - V_LP(lp) = floor(y_r lp (2L - lp) / L^2);
///      - raw collateral ceiling = floor(ceilingBps * floor sqrt(floor(kMin7d * min(low7d, pO) / 1e18)) / BPS);
///      - volatile-debt ceiling = floor(ceilingBps * floor sqrt(floor(kMin7d * 1e18 / max(high7d, pO))) / BPS);
///      - ratchet: min(raw, floor(v * expWad(floor(ln(1.25) * dt / 7 days)) / 1e18)).
///      "Infinite" is INF = 2^128 - 1 (the model uses 2^255): sums saturate at INF, so every comparison against a
///      finite figure gives the model's answer. Products stay inside 256 bits through FixedPointMath.mulDiv for curve
///      reserves up to 2^112 (KeelPools' supported range) as long as the reference price is within the pool's
///      supported price range; outside it the call reverts (never a wrong figure).
library RiskLib {
    uint256 internal constant WAD = KeelConstants.WAD;
    uint256 internal constant BPS = KeelConstants.BPS;
    /// @dev "Infinite" buy-back cost or debt (saturating).
    uint256 internal constant INF = type(uint128).max;
    /// @dev ln(1.25) in Wad, as model/math.js lnWad(1.25e18) computes it.
    int256 internal constant LN_1_25 = 223_143_551_314_209_756;
    uint256 internal constant WEEK = 7 days;
    /// @dev Above this exponent the grown ceiling is irrelevant (a factor > e^100): the raw ceiling binds.
    int256 internal constant MAX_GROWTH_EXP = 100e18;

    // ------------------------------------------------------------------ exit value (A5.6)

    /// @notice Reference reserves for price `pr` (Wad) and depth `kr`.
    function refReserves(uint256 kr, uint256 pr) internal pure returns (uint256 xr, uint256 yr) {
        if (pr == 0 || kr == 0) return (0, 0);
        xr = FixedPointMath.sqrt(FixedPointMath.mulDiv(kr, WAD, pr));
        yr = FixedPointMath.sqrt(FixedPointMath.mulDiv(kr, pr, WAD));
    }

    /// @notice Exit value of q units of X: y_r q / (x_r + q), rounded down (0 for an unpriced pool).
    function exitValue(uint256 xr, uint256 yr, uint256 q) internal pure returns (uint256) {
        if (q == 0 || yr == 0) return 0;
        return FixedPointMath.mulDiv(yr, q, xr + q);
    }

    /// @notice Buy-back cost of q units of X: y_r q / (x_r - q), rounded up; INF if q >= x_r (or the pool is unpriced).
    function buyBack(uint256 xr, uint256 yr, uint256 q) internal pure returns (uint256) {
        if (q == 0) return 0;
        if (q >= xr) return INF;
        uint256 c = FixedPointMath.mulDivUp(yr, q, xr - q);
        return c > INF ? INF : c;
    }

    /// @notice Curve value of lp units out of L: y_r f (2 - f) with f = lp / L, rounded down.
    function lpValue(uint256 yr, uint256 lp, uint256 L) internal pure returns (uint256) {
        if (lp == 0 || L == 0 || yr == 0) return 0;
        if (lp > L) lp = L;
        return FixedPointMath.mulDiv(yr, lp * (2 * L - lp), L * L);
    }

    /// @notice a + b saturating at INF.
    function addSat(uint256 a, uint256 b) internal pure returns (uint256) {
        if (a >= INF || b >= INF) return INF;
        uint256 s = a + b;
        return s > INF ? INF : s;
    }

    /// @notice Health in Bps from a Bps-weighted collateral sum and a debt (type(uint256).max without debt, 0 if the
    ///         debt is infinite).
    function healthBps(uint256 weighted, uint256 debt) internal pure returns (uint256) {
        if (debt == 0) return type(uint256).max;
        if (debt >= INF) return 0;
        return weighted / debt;
    }

    // ------------------------------------------------------------------ ceilings (v2: F1, F3)

    /// @notice Raw collateral ceiling of X in fUSD: ceilingBps x sqrt(kMin7d x min(low7d, pO)) (the fUSD side at the
    ///         trailing 7-day minimum depth and price).
    function ceilingRaw(uint256 ceilingBps, uint256 kMin7d, uint256 low7d, uint256 pO) internal pure returns (uint256) {
        uint256 p = low7d < pO ? low7d : pO;
        if (p == 0 || kMin7d == 0) return 0;
        return FixedPointMath.mulDiv(ceilingBps, FixedPointMath.sqrt(FixedPointMath.mulDiv(kMin7d, p, WAD)), BPS);
    }

    /// @notice Volatile-debt ceiling of X in X units: ceilingBps x sqrt(kMin7d / max(high7d, pO)).
    function debtCeiling(uint256 ceilingBps, uint256 kMin7d, uint256 high7d, uint256 pO) internal pure returns (uint256) {
        uint256 p = high7d > pO ? high7d : pO;
        if (p == 0 || kMin7d == 0) return 0;
        return FixedPointMath.mulDiv(ceilingBps, FixedPointMath.sqrt(FixedPointMath.mulDiv(kMin7d, WAD, p)), BPS);
    }

    /// @notice The ratchet: the effective ceiling follows `raw` down at once and grows from the stored value `v`
    ///         (stored at `t`) by at most x1.25 per 7 days.
    function ratchet(uint256 raw, uint256 v, uint256 t, uint256 nowTs) internal pure returns (uint256) {
        if (nowTs <= t) return raw < v ? raw : v;
        int256 e = (LN_1_25 * int256(nowTs - t)) / int256(WEEK);
        if (e >= MAX_GROWTH_EXP) return raw;
        uint256 grown = FixedPointMath.mulDiv(v, uint256(FixedPointMath.expWad(e)), WAD);
        return raw < grown ? raw : grown;
    }

    // ------------------------------------------------------------------ liquidation (A8.6, D60, D70)

    /// @notice Inputs of the liquidation size.
    struct LiqIn {
        uint256 dv; // sum of buy-back costs at the liquidation reference (fUSD)
        uint256 cvBps; // sum LT x V at the liquidation reference (Bps-weighted fUSD)
        uint256 ltC; // LT of the seized collateral (Bps)
        uint256 dBps; // discount (mode A) or sale cost (mode B)
        uint256 debtUsd; // the debt in the repaid asset, valued at pO (fUSD, rounded down)
        uint256 collUsd; // the seized collateral's balance, valued at pO (fUSD, rounded down)
        uint256 maxRepay; // the caller's bound (fUSD)
        uint256 smallDebt; // SMALL_DEBT_FULL (fUSD base units)
        bool dust; // the seized collateral's value at the reference is below SMALL_DEBT_FULL: the 25% clamp lifts
    }

    /// @notice Repay value r (fUSD): (1.10 Dv - Cv) / (1.10 - LT_c (1 + d)) rounded up, the whole debt if Dv < 100
    ///         fUSD (or infinite), clamped to the debt, to maxRepay and (unless dust) to 25% of the collateral's value.
    function liqRepay(LiqIn memory x) internal pure returns (uint256 r) {
        if (x.dv < x.smallDebt || x.dv >= INF) {
            r = x.debtUsd;
        } else {
            uint256 num = uint256(KeelConstants.LIQ_TARGET_BPS) * x.dv;
            if (num > x.cvBps) {
                uint256 den = uint256(KeelConstants.LIQ_TARGET_BPS) - (x.ltC * (BPS + x.dBps)) / BPS;
                r = FixedPointMath.mulDivUp(num - x.cvBps, 1, den);
            }
        }
        if (r > x.debtUsd) r = x.debtUsd;
        if (r > x.maxRepay) r = x.maxRepay;
        if (!x.dust) {
            uint256 cap = (x.collUsd * KeelConstants.LIQ_MAX_SEIZE_BPS) / BPS;
            if (r > cap) r = cap;
        }
    }

    /// @notice Mode A discount d = clamp(1 - H_LT, 2%, 10%) in Bps.
    function discountBps(uint256 hLtBps) internal pure returns (uint256 d) {
        d = hLtBps >= BPS ? 0 : BPS - hLtBps;
        if (d < KeelConstants.LIQ_MIN_DISCOUNT_BPS) d = KeelConstants.LIQ_MIN_DISCOUNT_BPS;
        if (d > KeelConstants.LIQ_MAX_DISCOUNT_BPS) d = KeelConstants.LIQ_MAX_DISCOUNT_BPS;
    }

    /// @notice Pool-sale minimum output: the quote at the liquidation reference net of the pool fee, x 0.97.
    function saleMinOut(uint256 xr, uint256 yr, bool sellX, uint256 amountIn, uint256 feeBps) internal pure returns (uint256) {
        uint256 eff = (amountIn * (BPS - feeBps)) / BPS;
        uint256 quote = sellX ? FixedPointMath.mulDiv(yr, eff, xr + eff) : FixedPointMath.mulDiv(xr, eff, yr + eff);
        return FixedPointMath.mulDiv(quote, BPS - KeelConstants.POOL_SALE_SLIPPAGE_BPS, BPS);
    }
}

// File contracts/app/KeelCredit.sol

/// @notice KeelPools' extended oracle view (beyond the frozen IKeelPools), read for the 7-day anchors and the trailing
///         7-day minimum depth (v2 ceilings) and the first-liquidity time (warm-up).
interface IKeelPoolsOracleExt {
    /// @notice Same layout as KeelPools.OracleExt.
    struct OracleExt {
        uint256 low7dWad;
        uint256 high7dWad;
        uint256 kMin7d;
        uint256 peakWad;
        uint256 floorWad;
        uint256 pHiWad;
        uint256 pLoWad;
        int256 lnPO;
        uint256 bornAt;
        uint256 lastTs;
    }

    /// @notice KeelPools.oracleExt.
    function oracleExt(PoolId p) external view returns (OracleExt memory e);
}

/// @title KeelCredit
/// @notice Borrowing and liquidation on the Keel ledger (ARCHITECTURE 5.6, 8.3, 8.5, 8.6, 8.8) with the corrected
///         ("v2") rules of docs/MODEL_FINDINGS.md: collateral ceilings from the trailing 7-day minimum depth priced at
///         the 7-day low, ratcheted (down at once, up at most x1.25 per 7 days); the volatile-debt ceiling from the
///         7-day minimum depth and the 7-day high; a live stated maximum loss sum_X max(ceiling_X, used_X) - reserve;
///         borrowing and collateral toggles by the strong key only (F7).
/// @dev Reference model: model/credit.js with rules "v2" (the test oracle). Readings and deliberate differences (each
///      tested, see the P30 report):
///      - Seized collateral and the mode-B keeper fee are rounded DOWN (towards the borrower); the model rounds both
///        up. The repay amount r is rounded up as in the model (more repaid, never less).
///      - The ratchet state is updated whenever KeelCredit reads a ceiling it acts on (borrow, collateral toggle) and
///        by the permissionless pokeCeiling (keepers: at least daily, and once right after each pool's first mint);
///        the model updates it on every pool poke. Between updates the growth is still capped by the stored value
///        x 1.25^(dt / 7 days), and the raw ceiling already carries the trailing 7-day minimum.
///      - Only the launch assets exist (listing ends at KeelLedger.seal), so the A9 listing cap for later assets is gone.
///      - Enabling a volatile collateral on an account with debt is refused (CeilingReached) if the account's whole
///        debt would push that collateral's attributed usage above its ceiling (otherwise a cheap fUSD-backed debt
///        plus 1 wei of X could fill X's ceiling and stop every borrow against X).
///      - statedMaxLoss(X) for a volatile market is max(debt ceiling, debt in X) - reserve_X (the model: debt
///        ceiling - reserve), so it never understates debt already outstanding.
///      - Wallet-key borrows and collateral toggles revert PhoneKeyRequired here as well as in KeelAccounts.
///      Units: fUSD base units for every *Usd figure; Wad prices; Bps health (type(uint256).max without debt).
contract KeelCredit is IKeelCredit {
    uint256 internal constant WAD = KeelConstants.WAD;
    uint256 internal constant BPS = KeelConstants.BPS;
    uint256 internal constant RAY = KeelConstants.RAY;
    uint256 internal constant RAY2 = KeelConstants.RAY * KeelConstants.RAY;
    uint8 internal constant NONE = 255;
    uint256 internal constant SALE_COST_BPS = 130; // mode B: pool fee 0.30% + keeper fee 1%

    /// @notice KeelLedger.
    IKeelLedger public immutable LEDGER;
    /// @notice KeelPools.
    IKeelPools public immutable POOLS;
    /// @notice KeelParams.
    IKeelParams public immutable PARAMS;
    /// @notice KeelPolicy (liquidator mode, wallet-key debt stock).
    IKeelPolicy public immutable POLICY;
    /// @notice Deployer: wires KeelAccounts once.
    address public immutable deployer;
    /// @notice 10 ** fUSD decimals.
    uint256 public immutable UNIT;

    /// @notice KeelAccounts: the only caller of every mutator except noteUnhealthy, socialise, pokeCeiling and
    ///         refreshAttribution.
    address public accounts;

    /// @dev An account's ceiling attribution: its debt at the borrow reference and the volatile assets it counts in.
    struct Snap {
        uint128 val;
        uint8 mask;
    }

    /// @dev Ratchet state of an asset's collateral ceiling: value `v` stored at time `t` (0 = not started).
    struct Ceil {
        uint128 v;
        uint64 t;
    }

    mapping(address => Snap) internal _snap;
    mapping(address => uint64) internal _noted;
    mapping(uint8 => Ceil) internal _ceil;
    uint256[8] internal _used;

    // ------------------------------------------------------------------ memory context

    /// @dev One pool's oracle values, loaded on first use within a call.
    struct Px {
        bool loaded;
        bool ext;
        bool st;
        uint8 x;
        uint256 spot;
        uint256 pO;
        uint256 krB; // min(kNow, kMin24): borrow-reference depth
        uint256 krL; // min(kNow, k6h): liquidation-reference depth
        uint256 low7d;
        uint256 high7d;
        uint256 kMin7d;
        uint256 bornAt;
        uint256 L;
    }

    /// @dev An account's position and the parameters read so far.
    struct Acc {
        address h;
        uint8 n;
        uint8 np;
        uint16 cmask;
        uint8 dmask;
        uint256 mpMask;
        uint256 ppMask;
        uint256[8] sup;
        uint256[8] debt;
        uint256[7] lp;
        uint8[8] pid;
        Px[7] px;
        MarketParams[8] mp;
        PoolParams[7] pp;
    }

    /// @dev Working figures of one liquidation.
    struct Liq {
        uint8 a;
        uint8 id;
        bool isPool;
        bool dust;
        uint256 hLt;
        uint256 debtAmt;
        uint256 collAmt;
        uint256 r;
        uint256 q;
        uint256 dBps;
    }

    /// @param ledger_ KeelLedger.
    /// @param pools_ KeelPools.
    /// @param params_ KeelParams.
    /// @param policy_ KeelPolicy.
    constructor(address ledger_, address pools_, address params_, address policy_) {
        if (ledger_ == address(0) || pools_ == address(0) || params_ == address(0) || policy_ == address(0)) {
            revert BadDestination();
        }
        LEDGER = IKeelLedger(ledger_);
        POOLS = IKeelPools(pools_);
        PARAMS = IKeelParams(params_);
        POLICY = IKeelPolicy(policy_);
        UNIT = IKeelParams(params_).fusdUnit();
        deployer = msg.sender;
    }

    /// @notice One-time wiring of KeelAccounts (its constructor takes this contract). Frozen afterwards.
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts_ KeelAccounts.
    function wire(address accounts_) external {
        if (msg.sender != deployer || accounts != address(0)) revert AlreadyWired();
        if (accounts_ == address(0)) revert BadDestination();
        accounts = accounts_;
    }

    // ------------------------------------------------------------------ guards

    function _guard() internal view {
        if (LEDGER.inTokenCall()) revert Reentrancy();
    }

    function _onlyAccounts() internal view {
        _guard();
        if (msg.sender != accounts || msg.sender == address(0)) revert Unauthorized();
    }

    // ================================================================== KeelAccounts only

    /// @inheritdoc IKeelCredit
    /// @dev Checks in the model's order (A8.5 as v2): strong key; listed, amount; borrowEnabled (fixed in KeelParams); warm
    ///      and calm (spot within 2% of pO, current spot, so a same-block push is refused) on every pool of the
    ///      enabled collateral, the debts and the borrowed asset; then, after the in-place ledger borrow (reverted on
    ///      any failure): debt >= 50 fUSD at max(spot, pO); H_CF >= 1.00 at the borrow reference; every attributed
    ///      collateral ceiling (the whole debt counts against each enabled volatile collateral, D17); the
    ///      volatile-debt ceiling; utilisation cap and buffer on the projected cash cash - amount (D16, per call).
    /// @custom:authority KeelAccounts only (after EQ; E reverts PhoneKeyRequired)
    function borrow(address account, AssetId asset, uint256 amount, Authority by) external {
        _onlyAccounts();
        if (by != Authority.EQ) revert PhoneKeyRequired();
        Acc memory c = _acc(account);
        uint8 a = AssetId.unwrap(asset);
        if (a >= c.n) revert UnknownAsset();
        if (amount == 0) revert BadAmount();
        MarketParams memory mp = _mp(c, a);
        if (!mp.borrowEnabled) revert Paused();
        _calm(c, a);
        MarketState memory m = LEDGER.market(asset);
        uint256 dvBefore = FixedPointMath.mulDiv(m.debtShares, m.borrowIndex, RAY);

        LEDGER.borrow(asset, account, amount);
        (, c.sup[a]) = LEDGER.supplyOf(asset, account);
        (, c.debt[a]) = LEDGER.debtOf(asset, account);
        c.dmask |= uint8(1) << a;

        if (_usd(c, a, c.debt[a], true) < KeelConstants.MIN_DEBT_FUSD * UNIT) revert BadAmount();
        (uint256 cf,, uint256 d) = _sums(c, false, false);
        uint256 hCf = RiskLib.healthBps(cf, d);
        if (hCf < BPS) revert Unhealthy();
        uint8 mask = _refreshWith(c, d);
        for (uint8 x = 1; x < c.n; ++x) {
            if (mask & (uint8(1) << x) != 0 && _used[x] > _ceilUpdate(c, x)) revert CeilingReached();
        }
        if (a != KeelConstants.FUSD && _debtTotal(asset) > _debtCeiling(c, a)) revert CeilingReached();
        _capAndBuffer(asset, amount, m.cash, dvBefore, mp);
        emit Borrowed(account, asset, amount, by, hCf);
    }

    /// @dev Utilisation cap and buffer on the projected cash (D16): with pc = cash - amount and dv = debt before +
    ///      amount, dv / (pc + dv) <= borrowCapU and pc >= buffer x pool-owned supply.
    function _capAndBuffer(AssetId asset, uint256 amount, uint256 cash, uint256 dvBefore, MarketParams memory mp)
        internal
        view
    {
        if (cash < amount) revert UtilisationCap();
        uint256 pc = cash - amount;
        uint256 dv = dvBefore + amount;
        if (dv * BPS > uint256(mp.borrowCapUBps) * (pc + dv)) revert UtilisationCap();
        if (pc * BPS < uint256(mp.bufferBps) * LEDGER.poolOwnedSupply(asset)) revert UtilisationCap();
    }

    /// @inheritdoc IKeelCredit
    /// @dev Strong key only (F7). Off with debt: H_CF after >= 1.00 at the borrow reference. On: the asset must have
    ///      collateralEnabled (Paused otherwise) and, with debt, the account's debt must fit the newly attributed
    ///      ceiling (CeilingReached). The attribution is refreshed either way.
    /// @custom:authority KeelAccounts only (after EQ; E reverts PhoneKeyRequired)
    function setCollateral(address account, CollateralRef calldata cr, bool on, Authority by) external {
        _onlyAccounts();
        if (by != Authority.EQ) revert PhoneKeyRequired();
        Acc memory c = _acc(account);
        uint8 bit;
        if (cr.isPool) {
            if (cr.id >= c.np) revert NoLiquidity();
            bit = 8 + cr.id;
        } else {
            if (cr.id >= c.n) revert UnknownAsset();
            if (on && !_mp(c, cr.id).collateralEnabled) revert Paused();
            bit = cr.id;
        }
        uint8 before = _snap[account].mask;
        LEDGER.setCollateralBit(account, bit, on);
        c = _acc(account);
        uint256 d;
        if (!on && c.dmask != 0) {
            uint256 cf;
            (cf,, d) = _sums(c, false, false);
            if (RiskLib.healthBps(cf, d) < BPS) revert Unhealthy();
        } else {
            d = _debtSum(c, false);
        }
        uint8 mask = _refreshWith(c, d);
        if (on && d != 0) {
            uint8 added = mask & ~before;
            for (uint8 x = 1; x < c.n; ++x) {
                if (added & (uint8(1) << x) != 0 && _used[x] > _ceilUpdate(c, x)) revert CeilingReached();
            }
        }
        emit CollateralSet(account, cr.id, cr.isPool, on);
    }

    /// @inheritdoc IKeelCredit
    /// @dev H_CF at the borrow reference (collateral at min(spot, pO), debt at max(spot, pO), depth min(kNow,
    ///      kMin24)). minHCfBps = 0 only refreshes the attribution (after a repay).
    /// @custom:authority KeelAccounts only
    function requireHealthAfter(address account, uint256 minHCfBps) external {
        _onlyAccounts();
        _requireHealth(account, minHCfBps);
    }

    /// @inheritdoc IKeelCredit
    /// @dev See the contract notes for the rounding. maxRepay is an fUSD value (the model's reading); pass
    ///      type(uint256).max for no bound. The only mode is the pool sale: the liquidator's own balance is never used
    ///      (the repay-and-take mode and liquidator mode were deleted, FORMAL_SAFETY C2).
    /// @custom:authority KeelAccounts only
    function liquidate(address liquidator, address account, AssetId debt, CollateralRef calldata cr, uint256 maxRepay)
        external
        returns (uint256 repaid)
    {
        _onlyAccounts();
        Acc memory c = _acc(account);
        Liq memory l = _size(c, debt, cr, maxRepay);
        repaid = _poolSale(c, l, liquidator);
        c = _acc(account);
        _refreshWith(c, _debtSum(c, false));
        (, uint256 lt, uint256 dv) = _sums(c, true, false);
        uint256 hAfter = RiskLib.healthBps(lt, dv);
        if (hAfter >= BPS) delete _noted[account];
        emit Liquidated(account, liquidator, debt, l.id, l.isPool, repaid, l.q, hAfter);
    }

    /// @inheritdoc IKeelCredit
    /// @dev Repays `account`'s own debt from its own balance (ledger rounding) and refreshes the attribution. Works
    ///      while frozen (I10). KeelAccounts may use it for the owner's own repay as well as for the
    ///      agent's. The wallet-key debt stock (D21) is not touched: in v2 the wallet key cannot borrow (F7), so the
    ///      stock is never raised and stays 0.
    /// @custom:authority KeelAccounts only
    function repayFor(address account, AssetId asset, uint256 amount) external returns (uint256 repaid) {
        _onlyAccounts();
        repaid = LEDGER.repay(asset, account, account, amount);
        _requireHealth(account, 0);
    }

    // ================================================================== permissionless

    /// @inheritdoc IKeelCredit
    /// @dev Never reverts: a health that cannot be computed (or a token call in flight) returns false and changes
    ///      nothing (D22).
    /// @custom:authority ANY
    function noteUnhealthy(address account) external returns (bool unhealthy) {
        if (LEDGER.inTokenCall()) return false;
        uint256 hLt;
        try this.healthOf(account) returns (Health memory h) {
            hLt = h.hLtBps;
        } catch {
            return false;
        }
        unhealthy = hLt < BPS;
        uint64 at = _noted[account];
        if (unhealthy) {
            if (at == 0) {
                _noted[account] = uint64(block.timestamp);
                emit UnhealthyNoted(account, uint64(block.timestamp), hLt);
            }
        } else if (at != 0) {
            delete _noted[account];
        }
    }

    /// @inheritdoc IKeelCredit
    /// @dev Refused (StillCollateralised) while any enabled collateral holds a share or an LP unit. The ledger charges
    ///      the reserve first, then the loss factor, and rescales the pools (onLoss).
    /// @custom:authority ANY
    function socialise(address account, AssetId asset) external returns (uint256 socialised) {
        _guard();
        (uint256 dsh,) = LEDGER.debtOf(asset, account);
        if (dsh == 0) revert BadAmount();
        uint16 cm = LEDGER.collateralMask(account);
        uint8 n = LEDGER.marketCount();
        for (uint8 a; a < n; ++a) {
            if (cm & (uint16(1) << a) != 0) {
                (uint256 sh,) = LEDGER.supplyOf(AssetId.wrap(a), account);
                if (sh != 0) revert StillCollateralised();
            }
        }
        uint8 np = POOLS.poolCount();
        for (uint8 p; p < np; ++p) {
            if (cm & (uint16(1) << (8 + p)) != 0 && POOLS.lpOf(PoolId.wrap(p), account) != 0) revert StillCollateralised();
        }
        socialised = LEDGER.socialise(asset, account);
        Acc memory c = _acc(account);
        _refreshWith(c, _debtSum(c, false));
        delete _noted[account];
    }

    /// @notice Update the ratchet of asset X's collateral ceiling now (start it if the pool is priced and it has not
    ///         started). Keepers call it right after a pool's first mint and at least daily.
    /// @custom:authority ANY
    /// @param asset a volatile asset.
    /// @return ceiling the effective collateral ceiling now (fUSD).
    function pokeCeiling(AssetId asset) external returns (uint256 ceiling) {
        _guard();
        Acc memory c = _ctx();
        uint8 a = AssetId.unwrap(asset);
        if (a == KeelConstants.FUSD || a >= c.n) revert UnknownAsset();
        ceiling = _ceilUpdate(c, a);
    }

    /// @notice Recompute an account's ceiling attribution from its current debt and collateral, but only if that does
    ///         not lower the usage of any asset (keepers: interest drift, R17; the destination of a position move). A
    ///         lower attribution is applied only by the account's own touches, so nobody can free ceiling room for a
    ///         debt that moved elsewhere (KeelLedger.movePosition does not tell KeelCredit).
    /// @custom:authority ANY
    /// @param account account.
    function refreshAttribution(address account) external {
        _guard();
        Acc memory c = _acc(account);
        uint256 val = _debtSum(c, false);
        Snap memory old = _snap[account];
        if (val >= old.val && (val == 0 ? 0 : _attrMask(c)) & old.mask == old.mask) _refreshWith(c, val);
    }

    // ================================================================== views

    /// @inheritdoc IKeelCredit
    /// @custom:authority ANY (view)
    function healthOf(address account) external view returns (Health memory h) {
        Acc memory c = _acc(account);
        (uint256 cf,, uint256 d) = _sums(c, false, false);
        (, uint256 lt, uint256 dl) = _sums(c, true, false);
        h.hCfBps = RiskLib.healthBps(cf, d);
        h.hLtBps = RiskLib.healthBps(lt, dl);
    }

    /// @inheritdoc IKeelCredit
    /// @dev eUsd is always 0: the wallet key cannot borrow (v2, F7).
    /// @custom:authority ANY (view)
    function borrowCapacity(address account) external view returns (uint256 eqUsd, uint256 eUsd) {
        Acc memory c = _acc(account);
        (uint256 cf,, uint256 d) = _sums(c, false, false);
        cf /= BPS;
        eqUsd = d < RiskLib.INF && cf > d ? cf - d : 0;
        eUsd = 0;
    }

    /// @inheritdoc IKeelCredit
    /// @custom:authority ANY (view)
    function ceilings(AssetId a)
        external
        view
        returns (uint256 collateralCeilingUsd, uint256 collateralUsedUsd, uint256 debtCeiling, uint256 debtUsed)
    {
        Acc memory c = _ctx();
        uint8 x = AssetId.unwrap(a);
        if (x >= c.n) revert UnknownAsset();
        debtUsed = _debtTotal(a);
        if (x == KeelConstants.FUSD) return (0, 0, 0, debtUsed);
        collateralCeilingUsd = _ceilNow(c, x);
        collateralUsedUsd = _used[x];
        debtCeiling = _debtCeiling(c, x);
    }

    /// @inheritdoc IKeelCredit
    /// @custom:authority ANY (view)
    function notedAt(address account) external view returns (uint64 at) {
        return _noted[account];
    }

    /// @inheritdoc IKeelCredit
    /// @dev v2: fUSD = sum over volatile X with a pool of max(effective ceiling_X, usage attributed to X) - reserve;
    ///      volatile X = max(debt ceiling_X, debt in X) - reserve_X. Floored at 0.
    /// @custom:authority ANY (view)
    function statedMaxLoss(AssetId a) external view returns (uint256 maxLoss) {
        Acc memory c = _ctx();
        uint8 x = AssetId.unwrap(a);
        if (x >= c.n) revert UnknownAsset();
        uint256 s;
        if (x == KeelConstants.FUSD) {
            for (uint8 y = 1; y < c.n; ++y) {
                if (_pool(c, y) == NONE) continue;
                uint256 ce = _ceilNow(c, y);
                uint256 u = _used[y];
                s += ce > u ? ce : u;
            }
        } else {
            s = _debtCeiling(c, x);
            uint256 du = _debtTotal(a);
            if (du > s) s = du;
        }
        uint256 res = LEDGER.market(a).reserve;
        maxLoss = s > res ? s - res : 0;
    }

    // ================================================================== internals: health

    function _requireHealth(address account, uint256 minHCfBps) internal {
        if (LEDGER.debtMask(account) == 0) {
            // no debt left: clear the attribution without reading the position
            Acc memory e;
            e.h = account;
            if (_snap[account].val != 0) _refreshWith(e, 0);
            return;
        }
        Acc memory c = _acc(account);
        uint256 d;
        if (minHCfBps != 0 && c.dmask != 0) {
            uint256 cf;
            (cf,, d) = _sums(c, false, false);
            if (RiskLib.healthBps(cf, d) < minHCfBps) revert Unhealthy();
        } else {
            d = _debtSum(c, false);
        }
        _refreshWith(c, d);
    }

    /// @dev Sums at a reference (liq: pO and min(kNow, k6h); else collateral at min(spot, pO), debt at max(spot, pO),
    ///      depth min(kNow, kMin24)): cf = sum CF x V and lt = sum LT x V (Bps-weighted), d = sum of buy-back costs
    ///      (saturating at INF). debtOnly skips the collateral.
    function _sums(Acc memory c, bool liq, bool debtOnly) internal view returns (uint256 cf, uint256 lt, uint256 d) {
        for (uint8 a; a < c.n; ++a) {
            uint256 q = c.sup[a];
            if (!debtOnly && q != 0 && c.cmask & (uint16(1) << a) != 0) {
                uint256 v = _collV(c, a, q, liq);
                MarketParams memory mp = _mp(c, a);
                cf += mp.cfBps * v;
                lt += mp.ltBps * v;
            }
            uint256 dq = c.debt[a];
            if (dq != 0) d = RiskLib.addSat(d, _debtC(c, a, dq, liq));
        }
        if (debtOnly) return (0, 0, d);
        for (uint8 p; p < c.np; ++p) {
            uint256 u = c.lp[p];
            if (u != 0) {
                uint256 v = _lpV(c, p, u, liq);
                PoolParams memory pp = _pp(c, p);
                cf += pp.lpCfBps * v;
                lt += pp.lpLtBps * v;
            }
        }
    }

    function _debtSum(Acc memory c, bool liq) internal view returns (uint256 d) {
        (,, d) = _sums(c, liq, true);
    }

    /// @dev Reference reserves of pool p: kind 0 collateral (borrow), 1 debt (borrow), 2 liquidation.
    function _ref(Acc memory c, uint8 p, uint8 kind) internal view returns (uint256 xr, uint256 yr) {
        Px memory o = _px(c, p, false);
        uint256 pr;
        uint256 kr;
        if (kind == 2) {
            pr = o.pO;
            kr = o.krL;
        } else {
            pr = (kind == 0) == (o.spot < o.pO) ? o.spot : o.pO;
            kr = o.krB;
        }
        return RiskLib.refReserves(kr, pr);
    }

    function _collV(Acc memory c, uint8 a, uint256 q, bool liq) internal view returns (uint256) {
        if (a == KeelConstants.FUSD) return q;
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        (uint256 xr, uint256 yr) = _ref(c, p, liq ? 2 : 0);
        return RiskLib.exitValue(xr, yr, q);
    }

    function _debtC(Acc memory c, uint8 a, uint256 q, bool liq) internal view returns (uint256) {
        if (a == KeelConstants.FUSD) return q;
        uint8 p = _pool(c, a);
        if (p == NONE) return RiskLib.INF;
        (uint256 xr, uint256 yr) = _ref(c, p, liq ? 2 : 1);
        return RiskLib.buyBack(xr, yr, q);
    }

    function _lpV(Acc memory c, uint8 p, uint256 lp, bool liq) internal view returns (uint256) {
        (, uint256 yr) = _ref(c, p, liq ? 2 : 0);
        return RiskLib.lpValue(yr, lp, _poolSt(c, p).L);
    }

    // ================================================================== internals: borrow checks and ceilings

    /// @dev Warm and calm (current spot within CALM_BPS of pO) on every pool of the enabled collateral, the debts and
    ///      the borrowed asset (D19).
    function _calm(Acc memory c, uint8 a) internal view {
        for (uint8 x = 1; x < c.n; ++x) {
            bool coll = c.sup[x] != 0 && c.cmask & (uint16(1) << x) != 0;
            if (coll || c.debt[x] != 0 || x == a) {
                uint8 p = _pool(c, x);
                if (p != NONE) _calmPool(c, p);
            }
        }
        for (uint8 p; p < c.np; ++p) {
            if (c.lp[p] != 0) _calmPool(c, p);
        }
    }

    function _calmPool(Acc memory c, uint8 p) internal view {
        Px memory o = _px(c, p, true);
        if (o.bornAt == 0 || block.timestamp < o.bornAt + KeelConstants.TWAP_WINDOW) revert PriceProtection();
        uint256 dd = o.spot > o.pO ? o.spot - o.pO : o.pO - o.spot;
        if (dd * BPS > uint256(KeelConstants.CALM_BPS) * o.pO) revert MarketNotCalm();
    }

    function _ceilRaw(Acc memory c, uint8 a, uint8 p) internal view returns (uint256 raw, uint256 bornAt) {
        Px memory o = _px(c, p, true);
        raw = RiskLib.ceilingRaw(_mp(c, a).ceilingBps, o.kMin7d, o.low7d, o.pO);
        bornAt = o.bornAt;
    }

    /// @dev Effective collateral ceiling of X now (view).
    function _ceilNow(Acc memory c, uint8 a) internal view returns (uint256) {
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        (uint256 raw,) = _ceilRaw(c, a, p);
        Ceil memory st = _ceil[a];
        if (st.t == 0) return raw;
        return RiskLib.ratchet(raw, st.v, st.t, block.timestamp);
    }

    /// @dev Effective collateral ceiling of X now, stored as the ratchet's new state (once per timestamp, as the
    ///      model's once-per-block poke).
    function _ceilUpdate(Acc memory c, uint8 a) internal returns (uint256 v) {
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        (uint256 raw, uint256 bornAt) = _ceilRaw(c, a, p);
        Ceil memory st = _ceil[a];
        if (st.t == 0) {
            if (bornAt == 0) return raw;
            v = raw;
        } else {
            v = RiskLib.ratchet(raw, st.v, st.t, block.timestamp);
            if (st.t == block.timestamp) return v;
        }
        _ceil[a] = Ceil(uint128(v), uint64(block.timestamp));
    }

    function _debtCeiling(Acc memory c, uint8 a) internal view returns (uint256) {
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        Px memory o = _px(c, p, true);
        return RiskLib.debtCeiling(_mp(c, a).ceilingBps, o.kMin7d, o.high7d, o.pO);
    }

    function _debtTotal(AssetId a) internal view returns (uint256) {
        MarketState memory m = LEDGER.market(a);
        return FixedPointMath.mulDivUp(m.debtShares, m.borrowIndex, RAY);
    }

    // ================================================================== internals: attribution

    /// @dev Volatile assets an account's debt counts against: every enabled volatile collateral with a balance, LP in
    ///      its X (D17).
    function _attrMask(Acc memory c) internal view returns (uint8 mask) {
        for (uint8 a = 1; a < c.n; ++a) {
            if (c.sup[a] != 0 && c.cmask & (uint16(1) << a) != 0) mask |= uint8(1) << a;
        }
        for (uint8 p; p < c.np; ++p) {
            if (c.lp[p] != 0) mask |= uint8(1) << _poolSt(c, p).x;
        }
    }

    /// @dev Replace the account's snapshot by (val, its mask) and move the global usage accordingly.
    function _refreshWith(Acc memory c, uint256 val) internal returns (uint8 mask) {
        mask = val == 0 ? 0 : _attrMask(c);
        Snap memory old = _snap[c.h];
        if (old.val == val && old.mask == mask) return mask;
        for (uint8 x = 1; x < KeelConstants.MAX_ASSETS; ++x) {
            uint8 b = uint8(1) << x;
            bool o = old.mask & b != 0;
            bool nw = mask & b != 0;
            if (o || nw) {
                uint256 u = _used[x];
                if (o) u -= old.val;
                if (nw) u += val;
                _used[x] = u;
            }
        }
        if (val == 0) delete _snap[c.h];
        else _snap[c.h] = Snap(uint128(val), mask);
    }

    // ================================================================== internals: liquidation

    /// @dev Eligibility and size (A8.6, model order): noted >= 30 minutes ago; H_LT < 1 now;
    ///      debt in `debt`; the collateral enabled and non-empty; then r and the seized amount q.
    function _size(Acc memory c, AssetId debt, CollateralRef calldata cr, uint256 maxRepay)
        internal
        view
        returns (Liq memory l)
    {
        l.a = AssetId.unwrap(debt);
        l.id = cr.id;
        l.isPool = cr.isPool;
        if (l.a >= c.n) revert UnknownAsset();
        if (l.isPool) {
            if (l.id >= c.np) revert NoLiquidity();
        } else {
            if (l.id >= c.n) revert UnknownAsset();
        }
        uint256 at = _noted[c.h];
        if (at == 0 || at + KeelConstants.LIQ_FLAG_DELAY > block.timestamp) revert NotLiquidatable();
        RiskLib.LiqIn memory x;
        uint256 lt;
        (, lt, x.dv) = _sums(c, true, false);
        l.hLt = RiskLib.healthBps(lt, x.dv);
        if (l.hLt >= BPS) revert NotLiquidatable();
        l.debtAmt = c.debt[l.a];
        if (l.debtAmt == 0) revert BadAmount();
        if (c.cmask & (uint16(1) << (l.isPool ? 8 + l.id : l.id)) == 0) revert BadAmount();
        x.cvBps = lt;
        x.ltC = l.isPool ? _pp(c, l.id).lpLtBps : _mp(c, l.id).ltBps;
        l.dBps = SALE_COST_BPS;
        x.dBps = l.dBps;
        x.debtUsd = _usd(c, l.a, l.debtAmt, false);
        l.collAmt = l.isPool ? c.lp[l.id] : c.sup[l.id];
        if (l.collAmt == 0) revert BadAmount();
        x.collUsd = l.isPool ? _lpUsdAtPO(c, l.id, l.collAmt) : _usd(c, l.id, l.collAmt, false);
        uint256 refV = l.isPool ? _lpV(c, l.id, l.collAmt, true) : _collV(c, l.id, l.collAmt, true);
        x.smallDebt = KeelConstants.SMALL_DEBT_FULL_FUSD * UNIT;
        l.dust = refV < x.smallDebt;
        x.dust = l.dust;
        x.maxRepay = maxRepay;
        l.r = RiskLib.liqRepay(x);
        if (l.r == 0) revert BadAmount();
        // collateral worth r (1 + d) at pO, rounded down (towards the borrower)
        uint256 seizeUsd = FixedPointMath.mulDiv(l.r, BPS + l.dBps, BPS);
        l.q = l.isPool ? _lpForUsd(c, l.id, seizeUsd) : _amt(c, l.id, seizeUsd, false);
        if (l.dust || l.q > l.collAmt) l.q = l.collAmt;
    }

    /// @dev The pool sale: unwind LP if needed, sell into the pool with minOut = 0.97 x the quote at the liquidation
    ///      reference, pay the keeper max(1% of r, 0.50 fUSD) in the debt asset (rounded down), repay the rest up to
    ///      r (the whole debt under the dust rule).
    function _poolSale(Acc memory c, Liq memory l, address keeper) internal returns (uint256 repaid) {
        address h = c.h;
        uint256 proceeds;
        if (l.isPool) {
            (uint256 ax, uint256 au) = POOLS.liquidationUnwind(h, PoolId.wrap(l.id), l.q);
            uint8 x = _poolSt(c, l.id).x;
            if (l.a == KeelConstants.FUSD) proceeds = au + (ax != 0 ? _sale(h, l.id, true, ax) : 0);
            else if (l.a == x) proceeds = ax + (au != 0 ? _sale(h, l.id, false, au) : 0);
            else revert UnknownAsset();
        } else if (l.id == l.a) {
            proceeds = l.q;
        } else if (l.a == KeelConstants.FUSD) {
            proceeds = _sale(h, _pool(c, l.id), true, l.q);
        } else if (l.id == KeelConstants.FUSD) {
            proceeds = _sale(h, _pool(c, l.a), false, l.q);
        } else {
            revert UnknownAsset();
        }
        uint256 feeUsd = l.r * KeelConstants.KEEPER_FEE_BPS / BPS;
        uint256 minFee = KeelConstants.KEEPER_FEE_MIN_CENTS * UNIT / 100;
        if (feeUsd < minFee) feeUsd = minFee;
        uint256 fee = _amt(c, l.a, feeUsd, false);
        if (fee > proceeds) fee = proceeds;
        uint256 cap = l.debtAmt;
        if (!l.dust) {
            uint256 rAmt = _amt(c, l.a, l.r, true);
            if (rAmt < cap) cap = rAmt;
        }
        uint256 toRepay = proceeds - fee;
        if (toRepay > cap) toRepay = cap;
        AssetId da = AssetId.wrap(l.a);
        if (toRepay != 0) repaid = LEDGER.repay(da, h, h, toRepay);
        if (fee != 0) {
            if (IKeelAccounts(accounts).isOpen(keeper)) LEDGER.transferValue(da, h, keeper, fee);
            else LEDGER.withdrawTo(da, h, keeper, fee);
        }
    }

    /// @dev One pool sale at a fresh liquidation reference (after an unwind the depth changed).
    function _sale(address h, uint8 p, bool sellX, uint256 amountIn) internal returns (uint256) {
        if (p == NONE) revert NoLiquidity();
        OracleView memory o = POOLS.oracle(PoolId.wrap(p));
        (uint256 xr, uint256 yr) = RiskLib.refReserves(o.kNow < o.k6h ? o.kNow : o.k6h, o.pOWad);
        uint256 minOut = RiskLib.saleMinOut(xr, yr, sellX, amountIn, PARAMS.poolParams(PoolId.wrap(p)).feeBps);
        return POOLS.liquidationSale(h, PoolId.wrap(p), sellX, amountIn, minOut);
    }

    // ================================================================== internals: valuation helpers

    /// @dev q of asset a in fUSD: at max(spot, pO) rounded up (atMax: the minimum-debt rule), else at pO rounded down.
    function _usd(Acc memory c, uint8 a, uint256 q, bool atMax) internal view returns (uint256) {
        if (a == KeelConstants.FUSD) return q;
        uint8 p = _pool(c, a);
        if (p == NONE) return 0;
        Px memory o = _px(c, p, false);
        if (!atMax) return FixedPointMath.mulDiv(q, o.pO, WAD);
        return FixedPointMath.mulDivUp(q, o.spot > o.pO ? o.spot : o.pO, WAD);
    }

    /// @dev Amount of asset a worth `usd` at pO, rounded up or down.
    function _amt(Acc memory c, uint8 a, uint256 usd, bool up) internal view returns (uint256) {
        if (a == KeelConstants.FUSD) return usd;
        uint8 p = _pool(c, a);
        if (p == NONE) revert NoLiquidity();
        uint256 pO = _px(c, p, false).pO;
        if (pO == 0) revert NoLiquidity();
        return up ? FixedPointMath.mulDivUp(usd, WAD, pO) : FixedPointMath.mulDiv(usd, WAD, pO);
    }

    /// @dev fUSD value of `units` LP of pool p at pO: (v(sigmaX) pO + v(sigmaU)) units / L, rounded down.
    function _lpUsdAtPO(Acc memory c, uint8 p, uint256 units) internal view returns (uint256) {
        Px memory s = _poolSt(c, p);
        if (s.L == 0) return 0;
        address holder = POOLS.poolHolder(PoolId.wrap(p));
        (, uint256 vX) = LEDGER.supplyOf(AssetId.wrap(s.x), holder);
        (, uint256 vU) = LEDGER.supplyOf(AssetId.wrap(KeelConstants.FUSD), holder);
        uint256 tot = FixedPointMath.mulDiv(vX, _px(c, p, false).pO, WAD) + vU;
        return FixedPointMath.mulDiv(tot, units, s.L);
    }

    /// @dev LP units worth `usd` at pO, rounded down (towards the borrower).
    function _lpForUsd(Acc memory c, uint8 p, uint256 usd) internal view returns (uint256) {
        uint256 L = _poolSt(c, p).L;
        uint256 tot = _lpUsdAtPO(c, p, L);
        return tot == 0 ? 0 : FixedPointMath.mulDiv(usd, L, tot);
    }

    // ================================================================== internals: loading

    /// @dev A context without an account (pools and parameters only).
    function _ctx() internal view returns (Acc memory c) {
        c.n = LEDGER.marketCount();
        c.np = POOLS.poolCount();
    }

    function _acc(address h) internal view returns (Acc memory c) {
        c = _ctx();
        c.h = h;
        c.cmask = LEDGER.collateralMask(h);
        c.dmask = LEDGER.debtMask(h);
        for (uint8 a; a < c.n; ++a) {
            if (c.cmask & (uint16(1) << a) != 0) (, c.sup[a]) = LEDGER.supplyOf(AssetId.wrap(a), h);
            if (c.dmask & (uint8(1) << a) != 0) (, c.debt[a]) = LEDGER.debtOf(AssetId.wrap(a), h);
        }
        for (uint8 p; p < c.np; ++p) {
            if (c.cmask & (uint16(1) << (8 + p)) != 0) c.lp[p] = POOLS.lpOf(PoolId.wrap(p), h);
        }
    }

    /// @dev Pool of asset a (NONE if it has none), cached.
    function _pool(Acc memory c, uint8 a) internal view returns (uint8) {
        uint8 v = c.pid[a];
        if (v == 0) {
            v = NONE;
            for (uint8 p; p < c.np; ++p) {
                if (_poolSt(c, p).x == a) {
                    v = p + 1;
                    break;
                }
            }
            c.pid[a] = v;
        }
        return v == NONE ? NONE : v - 1;
    }

    function _px(Acc memory c, uint8 p, bool ext) internal view returns (Px memory o) {
        o = c.px[p];
        if (!o.loaded) {
            OracleView memory v = POOLS.oracle(PoolId.wrap(p));
            (o.spot, o.pO) = (v.spotWad, v.pOWad);
            o.krB = v.kNow < v.kMin24 ? v.kNow : v.kMin24;
            o.krL = v.kNow < v.k6h ? v.kNow : v.k6h;
            o.loaded = true;
        }
        if (ext && !o.ext) {
            IKeelPoolsOracleExt.OracleExt memory e = IKeelPoolsOracleExt(address(POOLS)).oracleExt(PoolId.wrap(p));
            (o.low7d, o.high7d, o.kMin7d, o.bornAt) = (e.low7dWad, e.high7dWad, e.kMin7d, e.bornAt);
            o.ext = true;
        }
    }

    function _poolSt(Acc memory c, uint8 p) internal view returns (Px memory o) {
        o = c.px[p];
        if (!o.st) {
            PoolState memory s = POOLS.pool(PoolId.wrap(p));
            o.x = AssetId.unwrap(s.x);
            o.L = s.lpTotal;
            o.st = true;
        }
    }

    function _mp(Acc memory c, uint8 a) internal view returns (MarketParams memory) {
        if (c.mpMask & (1 << a) == 0) {
            c.mp[a] = PARAMS.marketParams(AssetId.wrap(a));
            c.mpMask |= 1 << a;
        }
        return c.mp[a];
    }

    function _pp(Acc memory c, uint8 p) internal view returns (PoolParams memory) {
        if (c.ppMask & (1 << p) == 0) {
            c.pp[p] = PARAMS.poolParams(PoolId.wrap(p));
            c.ppMask |= 1 << p;
        }
        return c.pp[p];
    }
}

// File contracts/app/KeelLedger.sol

/// @dev The one getter seal() reads from KeelPolicy, KeelPools and KeelCredit: non-zero once their wire() ran.
interface IWiredModule {
    function accounts() external view returns (address);
}

/// @title KeelLedger
/// @notice Holds every Keel token and is the only place value is accounted (ARCHITECTURE section 5). Per market:
///         internal cash, supply shares S, debt shares D, supply index I, borrow index B, reserve, loss factor LF.
///         Value of s supply shares = s * I * LF / RAY^2; debt of d debt shares = d * B / RAY.
/// @dev Accounting conventions (see the report in test/app/ledger):
///      - `cash` counts every token the market owns, INCLUDING the tokens that back the reserve. The reserve is a
///        junior claim recorded next to the suppliers' claims, so I1 reads cash + floor(D*B) + 2 >= ceil(S*I*LF) +
///        reserve and I2 reads balanceOf(this) >= cash. sweepToReserve adds the unattributed balance
///        balanceOf - cash to BOTH cash and reserve. (Section 5.4 / I2 write "balanceOf - cash - reserve"; with
///        interest accruing into the reserve that formula cannot hold, see the P10 report.)
///      - Rounding (section 5.3): credits round shares down, debits round shares up, borrow rounds debt shares up,
///        repay rounds debt shares burned down (a full repay charges the rounded-up debt), index increments round
///        down, B rounds up.
///      - Share value comes from the indices, never from balanceOf or a ratio of totals, so a donation cannot move it
///        (first-depositor inflation is impossible by construction; the SEED_UNITS shares at DEAD keep S > 0).
///      - Every mutator refuses while a token call is in flight (transient flag, section 12), checks its caller,
///        accrues the market, applies its effects, and makes at most one token call, last.
///      - When D == 0 no interest can accrue, so the accrual timestamp is not written (saves a store on every L1
///        operation); borrow() stamps it before debt first appears.
contract KeelLedger is IKeelLedger {
    using SafeERC20 for IERC20;
    using SafeCast for uint256;

    uint256 internal constant RAY = KeelConstants.RAY;
    uint256 internal constant RAY2 = KeelConstants.RAY * KeelConstants.RAY;
    uint8 internal constant LAUNCH_ASSETS = 4; // ids 0..3 (KeelParams' launch markets), deployer only, before seal
    uint256 internal constant MAX_SYMBOL_BYTES = 16;

    struct Mkt {
        uint128 cash;
        uint128 reserve;
        uint128 supplyShares;
        uint128 debtShares;
        uint256 supplyIndex;
        uint256 borrowIndex;
        uint128 lossFactor;
        uint64 lastAccrual; // 0 = not listed
        uint8 decimals;
        address token;
    }

    /// @notice The address that deployed the ledger; it alone may wire, and list the launch markets before deposits.
    address public immutable deployer;

    /// @notice KeelAccounts (module).
    address public accounts;
    /// @notice KeelPolicy (module).
    address public policy;
    /// @notice KeelPools (module).
    address public pools;
    /// @notice KeelCredit (module; address(0) before M3).
    address public credit;
    /// @notice ClaimDesk (module).
    address public claimDesk;
    /// @notice DepositBoxFactory.
    address public boxFactory;
    /// @notice KeelParams.
    address public params;
    /// @notice True once wire() ran.
    bool public wired;
    /// @notice True once the first deposit was credited; the deployer can no longer list markets.
    bool public live;
    /// @inheritdoc IKeelLedger
    bool public isSealed;

    uint8 internal _count;
    mapping(uint8 => Mkt) internal _m;
    mapping(uint8 => string) internal _symbol;
    mapping(address => bool) internal _tokenListed;
    mapping(bytes32 => bool) internal _symbolListed; // keccak256(symbol) => listed: symbols are unique (C5)
    mapping(uint8 => mapping(address => uint256)) internal _supply;
    mapping(uint8 => mapping(address => uint256)) internal _debt;
    mapping(address => uint16) internal _collateral;
    mapping(address => uint8) internal _debtBits;

    bool transient _inTokenCall;

    constructor() {
        deployer = msg.sender;
    }

    // ------------------------------------------------------------------ guards

    modifier guarded() {
        if (_inTokenCall) revert Reentrancy();
        _;
    }

    function _isModule(address a) internal view returns (bool) {
        return a != address(0)
            && (a == accounts || a == policy || a == pools || a == credit || a == claimDesk);
    }

    function _only(address a) internal view {
        if (msg.sender != a || a == address(0)) revert Unauthorized();
    }

    function _only2(address a, address b) internal view {
        if (msg.sender == address(0) || (msg.sender != a && msg.sender != b)) revert Unauthorized();
    }

    // ------------------------------------------------------------------ deployment

    /// @inheritdoc IKeelLedger
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    function wire(address accounts_, address policy_, address pools_, address credit_, address claimDesk_, address boxFactory_, address params_)
        external
        guarded
    {
        if (wired || msg.sender != deployer) revert AlreadyWired();
        wired = true;
        accounts = accounts_;
        policy = policy_;
        pools = pools_;
        credit = credit_;
        claimDesk = claimDesk_;
        boxFactory = boxFactory_;
        params = params_;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority deployer, before seal (Sealed afterwards)
    function seal() external guarded {
        if (isSealed) revert Sealed();
        if (msg.sender != deployer) revert Unauthorized();
        if (!wired || !_moduleWired(policy) || !_moduleWired(pools) || !_moduleWired(credit)) revert NotWired();
        isSealed = true;
        emit DeploymentSealed(_count);
    }

    /// @dev A module that is wired once with a non-zero accounts address (KeelPolicy, KeelPools, KeelCredit): after
    ///      that its wire() refuses everyone. A zero module address (not deployed in this milestone) is accepted.
    function _moduleWired(address m) private view returns (bool) {
        return m == address(0) || IWiredModule(m).accounts() != address(0);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority deployer during deployment (ids 0..3, before the first deposit and before seal)
    function listMarket(address token, string calldata symbol) external guarded returns (AssetId asset) {
        if (isSealed) revert Sealed();
        uint8 n = _count;
        if (msg.sender != deployer || n >= LAUNCH_ASSETS || live) revert Unauthorized();
        if (_tokenListed[token]) revert OutOfBounds();
        if (token == address(0) || token.code.length == 0) revert BadDestination();
        _checkSymbol(symbol);
        // a symbol already listed is refused: one symbol names one asset (FORMAL_SAFETY C5; the signed texts also
        // print the token address, so they stay injective even without this rule)
        bytes32 sh = keccak256(bytes(symbol));
        if (_symbolListed[sh]) revert BadSymbol();
        _symbolListed[sh] = true;
        uint8 dec = _readDecimals(token);
        if (IERC20(token).balanceOf(address(this)) < KeelConstants.SEED_UNITS) revert BadAmount();

        _tokenListed[token] = true;
        _count = n + 1;
        Mkt storage m = _m[n];
        m.token = token;
        m.decimals = dec;
        m.supplyIndex = RAY;
        m.borrowIndex = RAY;
        m.lossFactor = uint128(RAY);
        m.lastAccrual = uint64(block.timestamp);
        // seed: SEED_UNITS base units at I = LF = RAY give SEED_UNITS shares, owned by DEAD forever
        m.cash = uint128(KeelConstants.SEED_UNITS);
        m.supplyShares = uint128(KeelConstants.SEED_UNITS);
        _supply[n][KeelConstants.DEAD] = KeelConstants.SEED_UNITS;
        _symbol[n] = symbol;
        asset = AssetId.wrap(n);
        emit MarketListed(asset, token, symbol, dec);
    }

    // ------------------------------------------------------------------ deposits

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (credits only the box owner, measured delta)
    function flush(address owner, AssetId asset) external guarded returns (uint256 credited) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        address factory = boxFactory;
        if (factory == address(0)) revert NothingToFlush();
        if (!IKeelAccounts(accounts).isOpen(owner)) revert NotOpen();
        address box = IDepositBoxFactory(factory).deploy(owner);
        IERC20 token = IERC20(m.token);

        uint256 before = token.balanceOf(address(this));
        _inTokenCall = true;
        IDepositBox(box).sweep(address(token));
        _inTokenCall = false;
        uint256 afterBal = token.balanceOf(address(this));
        if (afterBal <= before) revert NothingToFlush();
        credited = afterBal - before;

        uint256 shares = FixedPointMath.mulDiv(credited, RAY2, _ilf(m)); // deposit -> shares: down
        m.cash = (uint256(m.cash) + credited).toUint128();
        m.supplyShares = (uint256(m.supplyShares) + shares).toUint128();
        _supply[a][owner] += shares;
        if (!live) live = true;

        uint256 repaid;
        if (_debtBits[owner] & (uint8(1) << a) != 0 && policy != address(0)) {
            (bool autoRepay,) = IKeelPolicy(policy).flagsOf(owner);
            if (autoRepay) repaid = _autoRepay(a, m, owner, credited);
        }
        emit Deposited(owner, asset, credited, repaid);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY
    function sweepToReserve(AssetId asset) external guarded {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        uint256 bal = IERC20(m.token).balanceOf(address(this));
        uint256 cash = m.cash;
        if (bal <= cash) return; // nothing unattributed (or a negative rebase, excluded by listing policy)
        uint256 surplus = bal - cash;
        // the surplus becomes market-owned cash whose claim is the reserve's: no holder gains anything
        m.cash = bal.toUint128();
        m.reserve = (uint256(m.reserve) + surplus).toUint128();
        emit ReserveSwept(asset, surplus);
    }

    // ------------------------------------------------------------------ module mutators

    /// @inheritdoc IKeelLedger
    /// @custom:authority modules only (KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk)
    function transferValue(AssetId asset, address from, address to, uint256 amount)
        external
        guarded
        returns (uint256 sharesBurned)
    {
        if (!_isModule(msg.sender)) revert Unauthorized();
        if (to == address(0)) revert BadDestination();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        if (amount == 0) return 0;
        uint256 ilf = _ilf(m);
        sharesBurned = FixedPointMath.mulDivUp(amount, RAY2, ilf); // debit: up
        uint256 credit_ = FixedPointMath.mulDiv(amount, RAY2, ilf); // credit: down
        _burn(a, from, sharesBurned);
        _supply[a][to] += credit_;
        // the rounding dust (0 or 1 share) leaves S: it becomes unowned surplus of the market
        m.supplyShares = (uint256(m.supplyShares) - sharesBurned + credit_).toUint128();
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority modules only (KeelAccounts, KeelPolicy, KeelPools, KeelCredit, ClaimDesk)
    function moveShares(AssetId asset, address from, address to, uint256 shares) external guarded {
        if (!_isModule(msg.sender)) revert Unauthorized();
        if (to == address(0)) revert BadDestination();
        uint8 a = AssetId.unwrap(asset);
        _accrue(a);
        if (shares == 0) return;
        _burn(a, from, shares);
        _supply[a][to] += shares;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelPools only
    function toReserve(AssetId asset, address holder, uint256 amount) external guarded {
        _only(pools);
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        if (amount == 0) return;
        uint256 shares = FixedPointMath.mulDivUp(amount, RAY2, _ilf(m)); // debit: up
        _burn(a, holder, shares);
        m.supplyShares = (uint256(m.supplyShares) - shares).toUint128();
        m.reserve = (uint256(m.reserve) + amount).toUint128();
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts, ClaimDesk, KeelCredit (keeper fee as tokens) only
    function withdrawTo(AssetId asset, address from, address to, uint256 amount) external guarded {
        if (msg.sender == address(0) || (msg.sender != accounts && msg.sender != claimDesk && msg.sender != credit)) {
            revert Unauthorized();
        }
        if (amount == 0) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        uint256 shares = FixedPointMath.mulDivUp(amount, RAY2, _ilf(m)); // debit: up
        _withdraw(a, m, from, to, shares, amount);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts, ClaimDesk only
    function withdrawSharesTo(AssetId asset, address from, address to, uint256 shares)
        external
        guarded
        returns (uint256 amount)
    {
        _only2(accounts, claimDesk);
        if (shares == 0) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        amount = FixedPointMath.mulDiv(shares, _ilf(m), RAY2); // value paid out: down
        _withdraw(a, m, from, to, shares, amount);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelCredit only
    function borrow(AssetId asset, address account, uint256 amount) external guarded {
        _only(credit);
        if (amount == 0) revert BadAmount();
        if (account == address(0)) revert BadDestination();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        // debt can appear now: interest runs from this instant (see the contract notes)
        m.lastAccrual = uint64(block.timestamp);
        uint256 dsh = FixedPointMath.mulDivUp(amount, RAY, m.borrowIndex); // borrow -> debt shares: up
        uint256 ssh = FixedPointMath.mulDiv(amount, RAY2, _ilf(m)); // credit: down
        m.debtShares = (uint256(m.debtShares) + dsh).toUint128();
        m.supplyShares = (uint256(m.supplyShares) + ssh).toUint128();
        _debt[a][account] += dsh;
        _supply[a][account] += ssh;
        _debtBits[account] |= uint8(1) << a;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts, KeelCredit only
    function repay(AssetId asset, address payer, address account, uint256 amount)
        external
        guarded
        returns (uint256 repaid)
    {
        _only2(accounts, credit);
        if (amount == 0) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        repaid = _repay(a, m, payer, account, amount);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelCredit only
    function setCollateralBit(address account, uint8 bit, bool on) external guarded {
        _only(credit);
        if (bit >= 16) revert OutOfBounds();
        uint16 mask = _collateral[account];
        _collateral[account] = on ? mask | (uint16(1) << bit) : mask & ~(uint16(1) << bit);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelCredit only (KeelCredit checks that no collateral is left)
    function socialise(AssetId asset, address account) external guarded returns (uint256 socialised) {
        _only(credit);
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _accrue(a);
        uint256 dsh = _debt[a][account];
        if (dsh == 0) return 0;
        uint256 loss = FixedPointMath.mulDivUp(dsh, m.borrowIndex, RAY); // the debt, rounded up
        // assets fall by floor(D*B) - floor((D - dsh)*B) <= loss
        _debt[a][account] = 0;
        _debtBits[account] &= ~(uint8(1) << a);
        m.debtShares = (uint256(m.debtShares) - dsh).toUint128();

        uint256 res = m.reserve;
        uint256 fromReserve = loss < res ? loss : res;
        m.reserve = (res - fromReserve).toUint128();
        socialised = loss - fromReserve;
        uint256 lf = m.lossFactor;
        if (socialised > 0) {
            // claims C = ceil(S*I*LF/RAY^2); LF' = floor(LF * (C - socialised) / (C + 1)) makes the new claims
            // strictly below C - socialised, so I1 keeps its margin exactly.
            uint256 c = FixedPointMath.mulDivUp(m.supplyShares, _ilf(m), RAY2);
            uint256 nlf = socialised >= c ? 0 : FixedPointMath.mulDiv(lf, c - socialised, c + 1);
            if (nlf == 0) nlf = 1; // every claim is (practically) worthless; keep divisions defined
            lf = nlf;
            m.lossFactor = uint128(nlf);
        }
        emit LossSocialised(asset, account, fromReserve, socialised, lf);
        if (socialised > 0 && pools != address(0)) IKeelPools(pools).onLoss(asset);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority KeelAccounts only
    /// @dev Supply shares only, by construction: a source with any debt is refused (Unhealthy), and no collateral bit
    ///      or debt bit of either holder is written, so the destination's debt and collateral mask never change and
    ///      its supply never falls. The source keeps its own (now idle) collateral bits.
    function movePosition(address from, address to) external guarded {
        _only(accounts);
        if (to == address(0) || to == from) revert BadDestination();
        if (_debtBits[from] != 0) revert Unhealthy();
        uint8 n = _count;
        for (uint8 a; a < n; ++a) {
            uint256 s = _supply[a][from];
            if (s == 0) continue;
            _accrue(a);
            _supply[a][from] = 0;
            _supply[a][to] += s;
        }
        emit PositionMoved(from, to);
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function marketCount() external view returns (uint8 n) {
        return _count;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function assetInfo(AssetId asset) external view returns (address token, string memory symbol, uint8 decimals) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        return (m.token, _symbol[a], m.decimals);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function market(AssetId asset) external view returns (MarketState memory s) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        (uint256 bIdx, uint256 sIdx, uint256 res) = _accrued(a, m);
        s = MarketState({
            cash: m.cash,
            supplyShares: m.supplyShares,
            debtShares: m.debtShares,
            supplyIndex: sIdx,
            borrowIndex: bIdx,
            reserve: res,
            lossFactor: m.lossFactor,
            lastAccrual: uint64(block.timestamp)
        });
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function supplyOf(AssetId asset, address holder) external view returns (uint256 shares, uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        shares = _supply[a][holder];
        amount = FixedPointMath.mulDiv(shares, _ilfNow(a), RAY2);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function toShares(AssetId asset, uint256 amount, bool roundUp) external view returns (uint256 shares) {
        uint256 ilf = _ilfNow(AssetId.unwrap(asset));
        return roundUp ? FixedPointMath.mulDivUp(amount, RAY2, ilf) : FixedPointMath.mulDiv(amount, RAY2, ilf);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function toAmount(AssetId asset, uint256 shares) external view returns (uint256 amount) {
        return FixedPointMath.mulDiv(shares, _ilfNow(AssetId.unwrap(asset)), RAY2);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function debtOf(AssetId asset, address account) external view returns (uint256 shares, uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        shares = _debt[a][account];
        if (shares == 0) return (0, 0);
        (uint256 bIdx,,) = _accrued(a, m);
        amount = FixedPointMath.mulDivUp(shares, bIdx, RAY);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function collateralMask(address account) external view returns (uint16 mask) {
        return _collateral[account];
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function debtMask(address account) external view returns (uint8 mask) {
        return _debtBits[account];
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function hasPosition(address holder) external view returns (bool any) {
        if (_debtBits[holder] != 0) return true;
        uint8 n = _count;
        for (uint8 a; a < n; ++a) {
            if (_supply[a][holder] != 0 || _debt[a][holder] != 0) return true;
        }
        return false;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function rates(AssetId asset)
        external
        view
        returns (uint256 supplyRateBps, uint256 borrowRateBps, uint256 utilisationBps)
    {
        uint8 a = AssetId.unwrap(asset);
        Mkt storage m = _listed(a);
        (uint256 bIdx,,) = _accrued(a, m);
        MarketParams memory p = _params(a);
        uint256 debtVal = FixedPointMath.mulDiv(m.debtShares, bIdx, RAY);
        (uint256 rb, uint256 u) = _borrowRate(m.cash, debtVal, p);
        borrowRateBps = rb * KeelConstants.BPS / RAY;
        utilisationBps = u * KeelConstants.BPS / RAY;
        uint256 rs = FixedPointMath.mulDiv(rb, u, RAY) * (KeelConstants.BPS - _rho(p)) / KeelConstants.BPS;
        supplyRateBps = rs * KeelConstants.BPS / RAY;
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function poolOwnedSupply(AssetId asset) external view returns (uint256 amount) {
        uint8 a = AssetId.unwrap(asset);
        uint256 ilf = _ilfNow(a);
        address p = pools;
        if (p == address(0)) return 0;
        uint8 n = IKeelPools(p).poolCount();
        uint256 shares;
        for (uint8 i; i < n; ++i) {
            shares += _supply[a][IKeelPools(p).poolHolder(PoolId.wrap(i))];
        }
        return FixedPointMath.mulDiv(shares, ilf, RAY2);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function marketParams(AssetId asset) external view returns (MarketParams memory p) {
        uint8 a = AssetId.unwrap(asset);
        _listed(a);
        return _params(a);
    }

    /// @inheritdoc IKeelLedger
    /// @custom:authority ANY (view)
    function inTokenCall() external view returns (bool busy) {
        return _inTokenCall;
    }

    // ------------------------------------------------------------------ internals: value movement

    function _burn(uint8 a, address from, uint256 shares) internal {
        uint256 bal = _supply[a][from];
        if (bal < shares) revert InsufficientBalance();
        unchecked {
            _supply[a][from] = bal - shares;
        }
    }

    /// @dev Burns `shares` of `from`, takes `amount` out of cash and transfers it to `to`, last, under the flag.
    function _withdraw(uint8 a, Mkt storage m, address from, address to, uint256 shares, uint256 amount) internal {
        if (to == address(0) || to == address(this)) revert BadDestination();
        _burn(a, from, shares);
        uint256 cash = m.cash;
        if (cash < amount) revert InsufficientCash();
        m.cash = uint128(cash - amount);
        m.supplyShares = (uint256(m.supplyShares) - shares).toUint128();
        if (amount == 0) return;
        _inTokenCall = true;
        IERC20(m.token).safeTransfer(to, amount);
        _inTokenCall = false;
    }

    /// @dev Repay `account`'s debt from `payer`'s supply. amount >= the rounded-up debt (or max) is a full repay that
    ///      charges exactly the rounded-up debt; otherwise floor(amount / B) debt shares are burned for `amount`.
    function _repay(uint8 a, Mkt storage m, address payer, address account, uint256 amount)
        internal
        returns (uint256 repaid)
    {
        uint256 dsh = _debt[a][account];
        if (dsh == 0) revert BadAmount();
        uint256 bIdx = m.borrowIndex;
        uint256 debtUp = FixedPointMath.mulDivUp(dsh, bIdx, RAY);
        uint256 burnDebt;
        if (amount >= debtUp) {
            repaid = debtUp;
            burnDebt = dsh;
        } else {
            repaid = amount;
            burnDebt = FixedPointMath.mulDiv(amount, RAY, bIdx); // repay -> debt shares burned: down
            if (burnDebt == 0) revert BadAmount();
        }
        uint256 ssh = FixedPointMath.mulDivUp(repaid, RAY2, _ilf(m)); // payer's shares: up
        _burn(a, payer, ssh);
        m.supplyShares = (uint256(m.supplyShares) - ssh).toUint128();
        m.debtShares = (uint256(m.debtShares) - burnDebt).toUint128();
        _debt[a][account] = dsh - burnDebt;
        if (dsh == burnDebt) _debtBits[account] &= ~(uint8(1) << a);
        emit Repaid(account, payer, AssetId.wrap(a), repaid);
    }

    /// @dev Auto-repay from a fresh deposit. Never reverts the deposit: the repay is capped by the credited amount
    ///      and by the owner's whole supply value (so the rounded-up share burn always fits). A partial repay never
    ///      leaves debt below MIN_DEBT_FUSD in fUSD; in other assets (which the ledger cannot value) only a repay
    ///      of the whole debt happens automatically.
    function _autoRepay(uint8 a, Mkt storage m, address owner, uint256 credited) internal returns (uint256) {
        uint256 cap = FixedPointMath.mulDiv(_supply[a][owner], _ilf(m), RAY2);
        if (credited < cap) cap = credited;
        uint256 debtUp = FixedPointMath.mulDivUp(_debt[a][owner], m.borrowIndex, RAY);
        uint256 amount;
        if (cap >= debtUp) {
            amount = debtUp;
        } else if (a == KeelConstants.FUSD) {
            uint256 minDebt = KeelConstants.MIN_DEBT_FUSD * 10 ** uint256(m.decimals);
            if (debtUp <= minDebt) return 0;
            amount = debtUp - minDebt;
            if (cap < amount) amount = cap;
            // the floor of the burned debt shares leaves the debt >= minDebt
        } else {
            return 0;
        }
        if (amount == 0 || (amount < debtUp && FixedPointMath.mulDiv(amount, RAY, m.borrowIndex) == 0)) return 0;
        return _repay(a, m, owner, owner, amount);
    }

    // ------------------------------------------------------------------ internals: accrual

    function _listed(uint8 a) internal view returns (Mkt storage m) {
        m = _m[a];
        if (m.lastAccrual == 0) revert UnknownAsset();
    }

    function _ilf(Mkt storage m) internal view returns (uint256) {
        return m.supplyIndex * uint256(m.lossFactor);
    }

    function _ilfNow(uint8 a) internal view returns (uint256) {
        Mkt storage m = _listed(a);
        (, uint256 sIdx,) = _accrued(a, m);
        return sIdx * uint256(m.lossFactor);
    }

    /// @dev Accrue market `a` to now (first touch in a block) and return it.
    function _accrue(uint8 a) internal returns (Mkt storage m) {
        m = _listed(a);
        if (m.lastAccrual == block.timestamp || m.debtShares == 0) return m;
        (uint256 bIdx, uint256 sIdx, uint256 res) = _accrued(a, m);
        m.borrowIndex = bIdx;
        m.supplyIndex = sIdx;
        m.reserve = res.toUint128();
        m.lastAccrual = uint64(block.timestamp);
    }

    /// @dev A5.2 as of now, without writing: returns (B', I', reserve').
    function _accrued(uint8 a, Mkt storage m) internal view returns (uint256 bIdx, uint256 sIdx, uint256 res) {
        bIdx = m.borrowIndex;
        sIdx = m.supplyIndex;
        res = m.reserve;
        uint256 dsh = m.debtShares;
        uint256 dt = block.timestamp - m.lastAccrual;
        if (dt == 0 || dsh == 0) return (bIdx, sIdx, res);
        MarketParams memory p = _params(a);
        uint256 debtOld = FixedPointMath.mulDiv(dsh, bIdx, RAY);
        (uint256 rb,) = _borrowRate(m.cash, debtOld, p);
        if (rb == 0) return (bIdx, sIdx, res);
        bIdx += FixedPointMath.mulDivUp(bIdx, rb * dt, KeelConstants.YEAR * RAY); // B' = B (1 + r_b dt / YEAR), up
        uint256 interest = FixedPointMath.mulDiv(dsh, bIdx, RAY) - debtOld; // down
        uint256 toRes = interest * _rho(p) / KeelConstants.BPS; // down
        res += toRes;
        uint256 lfS = uint256(m.supplyShares) * uint256(m.lossFactor);
        if (lfS != 0) sIdx += FixedPointMath.mulDiv(interest - toRes, RAY2, lfS); // index increment: down
    }

    /// @dev Annual borrow rate (Ray) and utilisation (Ray) for the given cash and debt value (A5.2, R0 = 0).
    function _borrowRate(uint256 cash, uint256 debtVal, MarketParams memory p)
        internal
        pure
        returns (uint256 rb, uint256 u)
    {
        if (debtVal == 0) return (0, 0);
        u = FixedPointMath.mulDiv(debtVal, RAY, cash + debtVal);
        uint256 uStar = p.uStarBps;
        if (uStar == 0 || uStar >= KeelConstants.BPS) return (0, u); // never within KeelParams' bounds; no rate rather than a division by zero
        uint256 uStarRay = uStar * RAY / KeelConstants.BPS;
        if (u <= uStarRay) {
            rb = uint256(p.r1Bps) * u / uStar;
        } else {
            rb = uint256(p.r1Bps) * RAY / KeelConstants.BPS + uint256(p.r2Bps) * (u - uStarRay) / (KeelConstants.BPS - uStar);
        }
    }

    function _rho(MarketParams memory p) internal pure returns (uint256) {
        return p.reserveFactorBps > KeelConstants.BPS ? KeelConstants.BPS : p.reserveFactorBps;
    }

    function _params(uint8 a) internal view returns (MarketParams memory p) {
        address pr = params;
        if (pr != address(0)) p = IKeelParams(pr).marketParams(AssetId.wrap(a));
    }

    // ------------------------------------------------------------------ internals: listing

    function _readDecimals(address token) internal view returns (uint8) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSignature("decimals()"));
        if (!ok || ret.length != 32) revert OutOfBounds();
        uint256 d = abi.decode(ret, (uint256));
        if (d < 6 || d > 18) revert OutOfBounds();
        return uint8(d);
    }

    /// @dev The symbol is printed in signed texts (KeelRender), so it must be 1..16 printable ASCII bytes without a
    ///      space or a line break: a listed symbol can never forge a line of a signed text.
    function _checkSymbol(string calldata symbol) internal pure {
        bytes calldata b = bytes(symbol);
        if (b.length == 0 || b.length > MAX_SYMBOL_BYTES) revert OutOfBounds();
        for (uint256 i; i < b.length; ++i) {
            bytes1 c = b[i];
            if (c < 0x21 || c > 0x7e) revert OutOfBounds();
        }
    }
}

// File contracts/app/interfaces/IKeelLens.sol

/// @title IKeelLens
/// @notice Read-only aggregation for the web app, the Approver's "not part of what you sign" lines and the indexer.
///         Never called inside a transaction and never in a window. Split freely if it outgrows 24,576 bytes.
interface IKeelLens {
    /// @notice Everything the main screen needs about an account.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return v the view.
    function accountView(address account) external view returns (AccountView memory v);

    /// @notice Market state with rates.
    /// @custom:authority ANY (view)
    /// @param asset asset.
    /// @return m state.
    /// @return supplyRateBps r_s.
    /// @return borrowRateBps r_b.
    function marketView(AssetId asset) external view returns (MarketState memory m, uint256 supplyRateBps, uint256 borrowRateBps);

    /// @notice Pool state with the oracle.
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return s state.
    /// @return o oracle.
    function poolView(PoolId p) external view returns (PoolState memory s, OracleView memory o);

    /// @notice Pending held items of an account (paged, newest first).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param offset items to skip.
    /// @param limit max items.
    /// @return ids item ids.
    /// @return items the items.
    function heldOf(address account, uint256 offset, uint256 limit) external view returns (uint256[] memory ids, HeldItem[] memory items);

    /// @notice Exit value of `q` units of X right now at the borrow reference and at the liquidation reference.
    /// @custom:authority ANY (view)
    /// @param x asset.
    /// @param q units.
    /// @return borrowRefUsd value for borrowing.
    /// @return liqRefUsd value for liquidation.
    function exitValue(AssetId x, uint256 q) external view returns (uint256 borrowRefUsd, uint256 liqRefUsd);

    /// @notice What a stolen wallet key could still move today (the "WITHOUT YOUR PHONE, TODAY" box, here
    ///         "WITHOUT YOUR APPROVER"), in fUSD base units.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return toNewPeople remaining eNew today.
    /// @return toPayees remaining ePayee today.
    /// @return swaps remaining eSwap today.
    /// @return borrow remaining wallet-key borrowing.
    function walletKeyToday(address account) external view returns (uint256 toNewPeople, uint256 toPayees, uint256 swaps, uint256 borrow);
}

// File contracts/app/interfaces/IGuardians.sol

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

// File contracts/app/KeelLens.sol

/// @dev The module getters KeelAccounts exposes as public immutables and views (not part of IKeelAccounts).
interface IAccountsModules {
    function LEDGER() external view returns (address);
    function POLICY() external view returns (address);
    function POOLS() external view returns (address);
    function CREDIT() external view returns (address);
    function DESK() external view returns (address);
    function GUARDIANS() external view returns (address);
    function PARAMS() external view returns (address);
    function isOpen(address account) external view returns (bool);
    function pinnedKeyHash(address account) external view returns (bytes32);
    function sessionUntil(address account) external view returns (uint64);
    function frozenUntil(address account) external view returns (uint64);
}

/// @dev Public getters of the merged contracts that their frozen interfaces do not list.
interface IPolicyViews {
    function heldCount() external view returns (uint256);
    function rampLeftOf(address account, address payee) external view returns (uint256);
}

interface ILedgerViews {
    function boxFactory() external view returns (address);
}

interface IDeskViews {
    function claimCount() external view returns (uint256);
}

/// @title KeelLens
/// @notice Read-only aggregation for the web app, the Approver and the indexer. Holds no money, changes no state, and
///         is never a transaction target. The figures it returns are the figures the contracts themselves enforce:
///         every allowance comes from KeelPolicy's own rolling-bucket accounting (the same code that refuses a send),
///         every balance from KeelLedger's accrued share value.
/// @dev Milestone M1 (pools, credit and guardians are not deployed). Their parts return zero or empty through paths
///      that never revert while the module address is zero; each is a clearly marked hook (`_pools`, `_credit`,
///      `_guardians`, search for "M2", "M3", "M4") that fills in when the module exists. Calling any function with an
///      address that is unknown, never opened or closed returns zeros and does not revert. No function writes state
///      (all are `view`).
///      Extra views beyond the frozen IKeelLens (listed in the P45 report with the screen that needs each):
///      depositBoxOf, sessionOf, safetyOf, payeeStatusOf, heldDetailsOf, heldPage, claimsOf.
contract KeelLens is IKeelLens {
    // ------------------------------------------------------------------ extra view types
    /// @notice Wallet-key session and freeze state (the "Logged in, 5 h 41 m left" line and the log-in gate).
    struct SessionInfo {
        bool open; // account is opened and not closed
        bool walletKeyCanAct; // open, not frozen, session running at this block
        uint64 sessionUntilBlock;
        uint64 blocksLeft; // 0 when none
        uint64 frozenUntil; // 0 = not frozen; type(uint64).max = until the owner unfreezes
        bool frozen;
    }

    /// @notice Safe account, recovery sheet and the account flags (Safety screen).
    struct SafetyInfo {
        bool hasSafeAccount;
        address safeAccount;
        uint8 sheetUsesLeft;
        bool autoRepay;
        address agent;
        uint256 walletKeyDebtUsd;
        uint8 guardianK;
        uint8 guardianN;
    }

    /// @notice A saved payee as the policy sees it (Safety and Send screens).
    struct PayeeStatus {
        address payee;
        PayeeInfo info; // activeAt 0 = not saved
        bool active; // usable right now
        bool pending; // saved, activation not yet reached
        bool inRamp; // active and still inside the 7-day ramp
        uint256 rampLeft; // strong-key allowance left to this payee today (meaningful only while inRamp)
    }

    /// @notice A pending held item with what the contracts can tell about its content (Home "waiting" list).
    /// @dev The content bytes themselves exist only in the Held event (the policy stores their hash). For outflows the
    ///      escrowed asset and its value now are stored and returned here.
    struct HeldDetail {
        uint256 id;
        HeldItem item;
        AssetId escrowAsset;
        uint256 escrowAmount; // value now of the escrowed shares (0 for items that escrow nothing)
    }

    /// @notice An unclaimed claimable or link as ClaimDesk records it (Home "money waiting", Send "cancel a link").
    struct ClaimView {
        uint256 id;
        address from;
        address to; // address(0) for a pay link
        AssetId asset;
        uint256 amount;
        uint64 expiresAt;
        bool incoming; // `to` is the queried account
    }

    // ------------------------------------------------------------------ constants
    /// @notice Most ids `heldOf` looks at (newest first) in one call; `heldPage` continues from a cursor.
    uint256 public constant HELD_SCAN_CAP = 5_000;
    /// @notice Most rows any list view returns.
    uint256 public constant MAX_ROWS = 100;

    // ------------------------------------------------------------------ modules (immutable, read from KeelAccounts)
    /// @notice KeelAccounts (the only constructor argument; every other module is read from it).
    address public immutable ACCOUNTS;
    IKeelLedger internal immutable LEDGER;
    IKeelPolicy internal immutable POLICY;
    IClaimDesk internal immutable DESK;
    IKeelParams internal immutable PARAMS;
    /// @notice KeelPools (address(0) before M2).
    address public immutable POOLS;
    /// @notice KeelCredit (address(0) before M3).
    address public immutable CREDIT;
    /// @notice Guardians (address(0) before M4).
    address public immutable GUARDIANS;

    /// @param accounts_ KeelAccounts of this deployment.
    constructor(address accounts_) {
        IAccountsModules a = IAccountsModules(accounts_);
        ACCOUNTS = accounts_;
        LEDGER = IKeelLedger(a.LEDGER());
        POLICY = IKeelPolicy(a.POLICY());
        DESK = IClaimDesk(a.DESK());
        PARAMS = IKeelParams(a.PARAMS());
        POOLS = a.POOLS();
        CREDIT = a.CREDIT();
        GUARDIANS = a.GUARDIANS();
    }

    // ================================================================== IKeelLens

    /// @inheritdoc IKeelLens
    /// @dev A not-opened or closed account gets an all-zero view except `opened`, `closed` and `pinnedKeyHash`.
    function accountView(address account) external view returns (AccountView memory v) {
        IAccountsModules acc = IAccountsModules(ACCOUNTS);
        bytes32 pk = acc.pinnedKeyHash(account);
        bool open = acc.isOpen(account);
        v.opened = open || pk != bytes32(0);
        v.closed = v.opened && !open;
        v.pinnedKeyHash = pk;
        if (!open) return v;

        v.sessionUntilBlock = acc.sessionUntil(account);
        v.frozenUntil = acc.frozenUntil(account);
        v.chainKeyMatches = _chainKeyMatches(account, pk);
        _positions(v, account);
        _credit(v, account);
        v.limits = POLICY.limitsOf(account);
        v.allowances = POLICY.allowancesOf(account);
        (v.safeAccount,, v.sheetUsesLeft) = POLICY.sheetOf(account);
        (v.guardianK, v.guardianN) = _guardians(account);
    }

    /// @inheritdoc IKeelLens
    /// @dev An asset that is not listed returns zeros (no revert).
    function marketView(AssetId asset)
        external
        view
        returns (MarketState memory m, uint256 supplyRateBps, uint256 borrowRateBps)
    {
        if (AssetId.unwrap(asset) >= LEDGER.marketCount()) return (m, 0, 0);
        m = LEDGER.market(asset);
        (supplyRateBps, borrowRateBps,) = LEDGER.rates(asset);
    }

    /// @inheritdoc IKeelLens
    /// @dev M2 hook: zeros until KeelPools exists (or for an unknown pool).
    function poolView(PoolId p) external view returns (PoolState memory s, OracleView memory o) {
        address pools = POOLS;
        if (pools == address(0)) return (s, o);
        if (PoolId.unwrap(p) >= _poolCount()) return (s, o);
        try IKeelPools(pools).pool(p) returns (PoolState memory ps) {
            s = ps;
        } catch {}
        try IKeelPools(pools).oracle(p) returns (OracleView memory ov) {
            o = ov;
        } catch {}
    }

    /// @inheritdoc IKeelLens
    /// @dev Pending items only, newest first, `offset` rows skipped, at most `limit` (capped at MAX_ROWS) rows, looking
    ///      at the newest HELD_SCAN_CAP ids. Older ids are reached with `heldPage`.
    function heldOf(address account, uint256 offset, uint256 limit)
        external
        view
        returns (uint256[] memory ids, HeldItem[] memory items)
    {
        (ids, items,) = _scanHeld(account, IPolicyViews(address(POLICY)).heldCount(), HELD_SCAN_CAP, offset, limit);
    }

    /// @inheritdoc IKeelLens
    /// @dev fUSD at face value. Other assets need KeelPools and KeelCredit's reference prices (M2/M3): zeros until then.
    function exitValue(AssetId x, uint256 q) external view returns (uint256 borrowRefUsd, uint256 liqRefUsd) {
        if (AssetId.unwrap(x) >= LEDGER.marketCount()) return (0, 0);
        if (AssetId.unwrap(x) == KeelConstants.FUSD) return (q, q);
        // M2/M3 hook: V(q) = y_r * q / (x_r + q) at the borrow and liquidation references (ARCHITECTURE 5.6).
        return (0, 0);
    }

    /// @inheritdoc IKeelLens
    /// @dev The figure for each destination class is the most one more wallet-key action of that class could move
    ///      right now: the smaller of its own day and 30-day windows and the all-outflows daily total, all read from
    ///      the policy's own buckets, so a send of exactly this amount is accepted and one base unit more is refused
    ///      (test lens.wallet_key_today_matches_policy). It is a policy figure: it does not look at the balance, the
    ///      session or a freeze (see `sessionOf`). Zeros for an account that is not open. `swaps` is zero while
    ///      KeelPools is absent; `borrow` is zero while KeelCredit is absent.
    function walletKeyToday(address account)
        external
        view
        returns (uint256 toNewPeople, uint256 toPayees, uint256 swaps, uint256 borrow)
    {
        if (!IAccountsModules(ACCOUNTS).isOpen(account)) return (0, 0, 0, 0);
        Allowances memory al = POLICY.allowancesOf(account);
        toNewPeople = _min(_min(al.eNewDay, al.eNewMonth), al.totalDay);
        toPayees = _min(_min(al.ePayeeDay, al.ePayeeMonth), al.totalDay);
        if (POOLS != address(0)) swaps = _min(al.eSwapDay, al.eSwapMonth); // M2: also bounded by eLoss (anchor loss)
        if (CREDIT != address(0)) {
            borrow = al.eBorrowLeft;
            try IKeelCredit(CREDIT).borrowCapacity(account) returns (uint256, uint256 eUsd) {
                borrow = _min(borrow, eUsd);
            } catch {}
        }
    }

    // ================================================================== extra views

    /// @notice The account's deposit box (known before it is deployed: CREATE2) and whether it exists yet.
    /// @dev Screen: "Add money" (the address to show and send to).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return box the box address (address(0) if the factory is not wired).
    /// @return deployed true if the box contract exists.
    function depositBoxOf(address account) external view returns (address box, bool deployed) {
        address f = ILedgerViews(address(LEDGER)).boxFactory();
        if (f == address(0)) return (address(0), false);
        box = IDepositBoxFactory(f).boxOf(account);
        deployed = box.code.length != 0;
    }

    /// @notice Session and freeze state of the wallet key.
    /// @dev Screen: Home header ("Logged in, 5 h 41 m left") and the log-in gate.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return s the state (all zero for an account that is not open).
    function sessionOf(address account) external view returns (SessionInfo memory s) {
        IAccountsModules acc = IAccountsModules(ACCOUNTS);
        if (!acc.isOpen(account)) return s;
        s.open = true;
        s.sessionUntilBlock = acc.sessionUntil(account);
        s.frozenUntil = acc.frozenUntil(account);
        s.frozen = block.timestamp < s.frozenUntil;
        if (s.sessionUntilBlock >= block.number) s.blocksLeft = s.sessionUntilBlock - uint64(block.number) + 1;
        s.walletKeyCanAct = !s.frozen && s.blocksLeft != 0;
    }

    /// @notice Safe account, recovery-sheet uses left, account flags, wallet-key debt stock, guardian set size.
    /// @dev Screen: Safety. A pending safe-account change is a held item (see `heldDetailsOf`, kind SET_SAFE).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return s the info (zeros for an unknown account).
    function safetyOf(address account) external view returns (SafetyInfo memory s) {
        (s.safeAccount,, s.sheetUsesLeft) = POLICY.sheetOf(account);
        s.hasSafeAccount = s.safeAccount != address(0);
        (s.autoRepay, s.agent) = POLICY.flagsOf(account);
        s.walletKeyDebtUsd = POLICY.eDebtOf(account);
        (s.guardianK, s.guardianN) = _guardians(account);
    }

    /// @notice Status of the given payee addresses (the app learns the addresses from PayeeSaved events; KeelPolicy
    ///         has no on-chain list).
    /// @dev Screen: Safety (payee list with activation time and ramp) and Send (is this destination a payee).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param payees the addresses (at most MAX_ROWS are answered).
    /// @return out one entry per answered address, same order.
    function payeeStatusOf(address account, address[] calldata payees) external view returns (PayeeStatus[] memory out) {
        uint256 n = payees.length > MAX_ROWS ? MAX_ROWS : payees.length;
        out = new PayeeStatus[](n);
        for (uint256 i; i < n; ++i) {
            PayeeStatus memory r = out[i];
            r.payee = payees[i];
            r.info = POLICY.payeeOf(account, payees[i]);
            uint64 at = r.info.activeAt;
            r.active = at != 0 && block.timestamp >= at;
            r.pending = at != 0 && !r.active;
            r.inRamp = r.active && block.timestamp < r.info.rampEndsAt;
            if (r.inRamp) r.rampLeft = IPolicyViews(address(POLICY)).rampLeftOf(account, payees[i]);
        }
    }

    /// @notice Pending held items with their escrowed asset and value (same order and paging as `heldOf`).
    /// @dev Screen: Home "waiting" list (ready time, expiry, kind, how much is held). The destination and the other
    ///      content bytes are only in the policy's Held event (it stores a hash), so the app joins them from events.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param offset rows to skip.
    /// @param limit max rows (capped at MAX_ROWS).
    /// @return out the details.
    function heldDetailsOf(address account, uint256 offset, uint256 limit) external view returns (HeldDetail[] memory out) {
        (uint256[] memory ids, HeldItem[] memory items,) =
            _scanHeld(account, IPolicyViews(address(POLICY)).heldCount(), HELD_SCAN_CAP, offset, limit);
        out = new HeldDetail[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            out[i].id = ids[i];
            out[i].item = items[i];
            (AssetId asset, uint256 shares) = POLICY.escrowOf(ids[i]);
            if (shares != 0) {
                out[i].escrowAsset = asset;
                out[i].escrowAmount = LEDGER.toAmount(asset, shares);
            }
        }
    }

    /// @notice Cursor paging over an account's pending held items, newest first, for accounts with long histories.
    /// @dev Screen: Home "waiting" list when `heldOf`'s newest-5,000-ids window is not enough.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param fromId highest id to look at (0 = the newest).
    /// @param maxScan most ids to look at in this call.
    /// @param limit max rows (capped at MAX_ROWS).
    /// @return ids pending ids.
    /// @return items the items.
    /// @return next the id to pass as `fromId` to continue (0 = nothing older).
    function heldPage(address account, uint256 fromId, uint256 maxScan, uint256 limit)
        external
        view
        returns (uint256[] memory ids, HeldItem[] memory items, uint256 next)
    {
        uint256 top = IPolicyViews(address(POLICY)).heldCount();
        if (fromId == 0 || fromId > top) fromId = top;
        return _scanHeld(account, fromId, maxScan, 0, limit);
    }

    /// @notice Open claimables and links the account sent or is owed (newest first, cursor paged).
    /// @dev Screen: Home "money waiting for you" (incoming) and Send (links and claimables you can cancel).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param fromId highest claim id to look at (0 = the newest).
    /// @param maxScan most ids to look at in this call.
    /// @return out open claims that involve the account.
    /// @return next the id to pass as `fromId` to continue (0 = nothing older).
    function claimsOf(address account, uint256 fromId, uint256 maxScan)
        external
        view
        returns (ClaimView[] memory out, uint256 next)
    {
        uint256 top = IDeskViews(address(DESK)).claimCount();
        if (fromId == 0 || fromId > top) fromId = top;
        ClaimView[] memory tmp = new ClaimView[](MAX_ROWS);
        uint256 n;
        uint256 id = fromId;
        uint256 scanned;
        while (id != 0 && scanned < maxScan && n < MAX_ROWS) {
            if (_claimInvolves(account, id, tmp[n])) ++n;
            unchecked {
                --id;
                ++scanned;
            }
        }
        next = id;
        out = new ClaimView[](n);
        for (uint256 i; i < n; ++i) out[i] = tmp[i];
    }

    // ================================================================== internals: account view

    /// @dev Supply, debt, LP units and the collateral mask; the mid-price balance (M1: fUSD, plus any asset the pools
    ///      price; LP units are counted when KeelPools values them, M2).
    function _positions(AccountView memory v, address account) internal view {
        IKeelLedger L = LEDGER;
        uint256 n = L.marketCount();
        if (n > KeelConstants.MAX_ASSETS) n = KeelConstants.MAX_ASSETS;
        uint8 dm = L.debtMask(account);
        uint256 assets;
        uint256 debts;
        for (uint256 a; a < n; ++a) {
            AssetId id = AssetId.wrap(uint8(a));
            (, uint256 amt) = L.supplyOf(id, account);
            v.supply[a] = amt;
            assets += _mid(uint8(a), amt, false);
            if (dm & (1 << a) != 0) {
                (, uint256 d) = L.debtOf(id, account);
                v.debt[a] = d;
                debts += _mid(uint8(a), d, true);
            }
        }
        v.collateralMask = L.collateralMask(account);
        v.balanceUsdMid = assets > debts ? assets - debts : 0;
        _lp(v, account);
    }

    /// @dev M2 hook: LP units per pool. (Their value joins balanceUsdMid when KeelPools exposes it.)
    function _lp(AccountView memory v, address account) internal view {
        address pools = POOLS;
        if (pools == address(0)) return;
        uint256 n = _poolCount();
        if (n > KeelConstants.MAX_POOLS) n = KeelConstants.MAX_POOLS;
        for (uint256 p; p < n; ++p) {
            try IKeelPools(pools).lpOf(PoolId.wrap(uint8(p)), account) returns (uint256 lp) {
                v.lpUnits[p] = lp;
            } catch {}
        }
    }

    /// @dev M3 hook: health and borrow capacity. No debt, or no KeelCredit: health is max, capacity zero.
    function _credit(AccountView memory v, address account) internal view {
        v.health = Health(type(uint256).max, type(uint256).max);
        address credit = CREDIT;
        if (credit == address(0)) return;
        try IKeelCredit(credit).healthOf(account) returns (Health memory h) {
            v.health = h;
        } catch {}
        try IKeelCredit(credit).borrowCapacity(account) returns (uint256 eqUsd, uint256) {
            v.canBorrowUsd = eqUsd;
        } catch {}
    }

    /// @dev M4 hook: guardian threshold and count.
    function _guardians(address account) internal view returns (uint8 k, uint8 n) {
        address g = GUARDIANS;
        if (g == address(0)) return (0, 0);
        try IGuardians(g).guardiansOf(account) returns (address[] memory list, uint8 kk) {
            return (kk, uint8(list.length));
        } catch {}
    }

    /// @dev fUSD value of `amount` of asset `a` at the pool mid (spot) price. fUSD is face value; with no KeelPools, or
    ///      for an asset it cannot price, other assets count 0 (never a guessed price).
    function _mid(uint8 a, uint256 amount, bool up) internal view returns (uint256) {
        if (amount == 0) return 0;
        if (a == KeelConstants.FUSD) return amount;
        address pools = POOLS;
        if (pools == address(0)) return 0;
        try IKeelPools(pools).poolOf(AssetId.wrap(a)) returns (PoolId p) {
            try IKeelPools(pools).oracle(p) returns (OracleView memory o) {
                return up ? FixedPointMath.mulDivUp(amount, o.spotWad, KeelConstants.WAD) : FixedPointMath.mulDiv(amount, o.spotWad, KeelConstants.WAD);
            } catch {}
        } catch {}
        return 0;
    }

    function _poolCount() internal view returns (uint256 n) {
        try IKeelPools(POOLS).poolCount() returns (uint8 c) {
            n = c;
        } catch {}
    }

    /// @dev Whether the key registered on chain for `account` is still the one pinned at open (never reverts: a
    ///      missing, malformed or different answer is "no").
    function _chainKeyMatches(address account, bytes32 pinned) internal view returns (bool) {
        if (pinned == bytes32(0)) return false;
        (bool ok, bytes memory ret) =
            QorePQC.KEY_STATUS.staticcall(abi.encodeWithSelector(QorePQC.KEY_STATUS_SELECTOR, account));
        if (!ok || ret.length < 160) return false;
        (bool registered, uint8 alg, bytes memory k, bool proven) = abi.decode(ret, (bool, uint8, bytes, bool));
        return registered && alg == QorePQC.ALG_ML_DSA_87 && proven && k.length == QorePQC.PK_LEN && keccak256(k) == pinned;
    }

    // ================================================================== internals: held scan

    /// @dev Walk ids from `from` downward looking for PENDING items of `account`; skip `skip` of them, return up to
    ///      `limit` (capped), look at no more than `maxScan` ids. `next` is the id below the last one looked at.
    function _scanHeld(address account, uint256 from, uint256 maxScan, uint256 skip, uint256 limit)
        internal
        view
        returns (uint256[] memory ids, HeldItem[] memory items, uint256 next)
    {
        if (limit > MAX_ROWS) limit = MAX_ROWS;
        ids = new uint256[](limit);
        items = new HeldItem[](limit);
        uint256 n;
        uint256 id = from;
        uint256 scanned;
        while (id != 0 && scanned < maxScan && n < limit) {
            HeldItem memory h = POLICY.heldItem(id);
            if (h.account == account && h.state == HeldState.PENDING) {
                if (skip != 0) {
                    --skip;
                } else {
                    ids[n] = id;
                    items[n] = h;
                    ++n;
                }
            }
            unchecked {
                --id;
                ++scanned;
            }
        }
        next = id;
        assembly ("memory-safe") {
            mstore(ids, n)
            mstore(items, n)
        }
    }

    /// @dev Fill `r` and return true if claim `id` is open and `account` sent it or is owed it.
    function _claimInvolves(address account, uint256 id, ClaimView memory r) internal view returns (bool) {
        (address from, address to, AssetId asset, uint256 amount, uint64 expiresAt, uint8 state) = DESK.claimOf(id);
        if (state != 1 || (from != account && to != account)) return false;
        r.id = id;
        r.from = from;
        r.to = to;
        r.asset = asset;
        r.amount = amount;
        r.expiresAt = expiresAt;
        r.incoming = to == account;
        return true;
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}

// File contracts/app/KeelParams.sol

/// @title KeelParams
/// @notice Every Keel parameter, fixed in code. There is no setter, no pause, no brake and no owner: the contract has
///         no storage at all (only the fUSD unit, an immutable set in the constructor), so no address can change a
///         collateral factor, a liquidation threshold, a rate, a fee, a ceiling or the default limits after deployment
///         (FORMAL_SAFETY C6). A mistake in these values cannot be corrected either: correcting one needs a new
///         deployment.
/// @dev Launch markets: id 0 fUSD, 1 fETH, 2 fBTC, 3 WQOR. Launch pools: ids 0..2, all with the same parameters. Any
///      other id returns the zero struct (not listed: collateralEnabled and borrowEnabled are false). KeelLedger and
///      KeelPools list at most these ids, and only before KeelLedger.seal.
contract KeelParams is IKeelParams {
    uint8 internal constant LAUNCH_ASSETS = 4;
    uint8 internal constant LAUNCH_POOLS = 3;

    uint256 internal immutable _fusdUnit;

    /// @param fusdDecimals decimals of fUSD (scale of every *_FUSD constant), at most 18.
    constructor(uint8 fusdDecimals) {
        if (fusdDecimals > 18) revert OutOfBounds();
        _fusdUnit = 10 ** uint256(fusdDecimals);
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function marketParams(AssetId asset) external pure returns (MarketParams memory p) {
        uint8 id = AssetId.unwrap(asset);
        if (id >= LAUNCH_ASSETS) return p;
        if (id == KeelConstants.FUSD) return _m(600, 8_000, 10_000, 1_000, 8_000, 8_500, 0, 8_500, 3_000); // fUSD
        if (id == 3) return _m(400, 6_000, 20_000, 1_000, 4_000, 5_000, 250, 7_500, 3_000); // WQOR
        return _m(400, 7_000, 15_000, 1_000, 5_000, 6_000, 500, 7_500, 3_000); // fETH, fBTC
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function poolParams(PoolId pool) external pure returns (PoolParams memory p) {
        if (PoolId.unwrap(pool) >= LAUNCH_POOLS) return p;
        return PoolParams({feeBps: 30, protocolFeeBps: 5, lpCfBps: 6_000, lpLtBps: 7_000});
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function defaultLimits() external view returns (Limits memory l) {
        uint256 unit = _fusdUnit;
        return Limits({
            eNewPerDayUsd: uint128(KeelConstants.DEF_E_NEW_FUSD * unit),
            ePayeePerDayUsd: uint128(KeelConstants.DEF_E_PAYEE_FUSD * unit),
            eSwapPerDayUsd: uint128(KeelConstants.DEF_E_SWAP_FUSD * unit),
            eBorrowMaxUsd: uint128(KeelConstants.DEF_BORROW_LIMIT_FUSD * unit),
            dailyTotalUsd: uint128(KeelConstants.DEF_DAILY_TOTAL_FUSD * unit)
        });
    }

    /// @inheritdoc IKeelParams
    /// @custom:authority ANY (view)
    function fusdUnit() external view returns (uint256 unit) {
        return _fusdUnit;
    }

    function _m(
        uint16 r1,
        uint16 uStar,
        uint32 r2,
        uint16 rho,
        uint16 cf,
        uint16 lt,
        uint16 ceiling,
        uint16 capU,
        uint16 buffer
    ) private pure returns (MarketParams memory) {
        return MarketParams({
            r1Bps: r1,
            uStarBps: uStar,
            r2Bps: r2,
            reserveFactorBps: rho,
            cfBps: cf,
            ltBps: lt,
            ceilingBps: ceiling,
            borrowCapUBps: capU,
            bufferBps: buffer,
            collateralEnabled: true,
            borrowEnabled: true
        });
    }
}

// File contracts/app/lib/Buckets.sol

/// @title Buckets
/// @notice Rolling sums of fUSD values for the limits of ARCHITECTURE 6.3: a per-day limit is enforced over the
///         current hour bucket plus the previous 24 (25 hourly buckets), and a per-30-day limit over the current day
///         bucket plus the previous 30 (31 daily buckets).
/// @dev Why this bounds every sliding window (A6.3): a charge at time t with h = floor(t / 3600) is accepted only if
///      the sum over hours [h - 24, h] (which starts at (h - 24) * 3600 <= t - 86,400) plus the charge is <= L. Take
///      any closed window [s, s + 86,400] and its last accepted charge t. Every earlier charge in the window lies in
///      [t - 86,400, t], hence in those 25 hours, so the window's total is <= L. Same with days: 31 daily buckets cover
///      [(d - 30) * 86,400, t] which contains [t - 30 days, t]. Test buckets.no_sliding_window_exceeds_limit.
///
///      Storage (one Rolling per account and bucket id; 21 slots used of 23 reserved; a steady-state charge touches
///      three: head, one hour slot, one day slot):
///        head    : hourSum (84 bits) | monthSum (84) | lastHour (32) | hourMask (25) | dayMask (31)
///        hourAmt : 25 hourly amounts, 3 x 84 bits per slot (index = hour mod 25)
///        dayAmt  : 31 daily amounts, 3 x 84 bits per slot (index = day mod 31)
///      A mask bit is set iff that ring lane holds the amount of a live hour (day). Lanes with a clear bit may hold
///      stale data, which is ignored and overwritten; nothing is ever zeroed, so a long gap costs nothing. Moving the
///      clock from hour L to hour h expires exactly the lanes of hours L+1 .. h (each held hour k - 25), subtracting
///      their amounts from the running sum; a gap of >= 25 hours clears everything. Days work the same way with day
///      = hour / 24. hourSum is the sum of the live hourly lanes, monthSum of the live daily lanes.
///
///      Units and rounding: amounts are fUSD base units, already rounded UP by the caller (A5.3). Sums are exact
///      (no rounding inside). A limit above MAX_SUM (2^84 - 1, about 1.9e25 base units = 19.3 million fUSD at 18
///      decimals, 77x the hard maximum daily total) is treated as MAX_SUM, which can only refuse more, never less.
///
///      Use one mode per Rolling: either always `charge(b, amount, dayLimit, ...)` (day only, buckets 6, 7, 8) or
///      always `charge(b, amount, dayLimit, monthLimit, ...)` (day and 30 days, buckets 1-4). Mixing would leave the
///      30-day ring incomplete. Time is never taken backwards: a `now` before the last recorded hour is treated as
///      that hour (charges then land in the newest bucket, which is conservative).
library Buckets {
    uint256 internal constant HOUR = 3_600;
    uint256 internal constant HOURS_PER_DAY = 24;
    uint256 internal constant NH = KeelConstants.HOUR_BUCKETS; // 25
    uint256 internal constant ND = KeelConstants.DAY_BUCKETS; // 31
    /// @notice Largest sum (and effective limit) a ring can hold.
    uint256 internal constant MAX_SUM = (uint256(1) << 84) - 1;

    uint256 private constant LANE = 84;
    uint256 private constant LANE_MASK = (uint256(1) << 84) - 1;
    uint256 private constant MONTH_SHIFT = 84;
    uint256 private constant LAST_SHIFT = 168;
    uint256 private constant HMASK_SHIFT = 200;
    uint256 private constant DMASK_SHIFT = 225;
    uint256 private constant HMASK_ALL = (uint256(1) << 25) - 1;
    uint256 private constant DMASK_ALL = (uint256(1) << 31) - 1;

    struct Rolling {
        uint256 head;
        uint256[11] hourAmt; // 25 lanes in slots 0..8; slots 9 and 10 are never touched (same type as dayAmt)
        uint256[11] dayAmt; // 31 lanes in slots 0..10
    }

    /// @dev Unpacked head.
    struct Head {
        uint256 hourSum;
        uint256 monthSum;
        uint256 lastHour;
        uint256 hourMask;
        uint256 dayMask;
    }

    // ------------------------------------------------------------------ charge

    /// @notice Charge `amount` against a per-day limit only (25 hourly buckets).
    /// @param b the ring.
    /// @param amount fUSD base units, rounded up by the caller. 0 is a no-op.
    /// @param dayLimit the limit per rolling day.
    /// @param which bucket id reported in LimitExceeded.
    /// @param nowTs block.timestamp (passed in so that callers and tests control the clock).
    function charge(Rolling storage b, uint256 amount, uint256 dayLimit, uint8 which, uint256 nowTs) internal {
        _charge(b, amount, dayLimit, 0, false, which, nowTs);
    }

    /// @notice Charge `amount` against a per-day limit (25 hourly buckets) and a per-30-day limit (31 daily buckets).
    /// @dev Reverts LimitExceeded(which) if either would be exceeded; nothing is recorded then.
    function charge(Rolling storage b, uint256 amount, uint256 dayLimit, uint256 monthLimit, uint8 which, uint256 nowTs)
        internal
    {
        _charge(b, amount, dayLimit, monthLimit, true, which, nowTs);
    }

    function _charge(
        Rolling storage b,
        uint256 amount,
        uint256 dayLimit,
        uint256 monthLimit,
        bool withMonth,
        uint8 which,
        uint256 nowTs
    ) private {
        if (amount == 0) return;
        (Head memory hd, uint256 h) = _advanced(b, nowTs, withMonth);

        if (!_fits(hd.hourSum, amount, dayLimit)) revert LimitExceeded(which);
        if (withMonth && !_fits(hd.monthSum, amount, monthLimit)) revert LimitExceeded(which);

        // Both sums stay <= MAX_SUM (checked by _fits), and each lane is <= its sum, so lanes never overflow 84 bits.
        uint256 i = h % NH;
        hd.hourMask = _add(b.hourAmt, hd.hourMask, i, amount);
        hd.hourSum += amount;
        if (withMonth) {
            uint256 j = (h / HOURS_PER_DAY) % ND;
            hd.dayMask = _add(b.dayAmt, hd.dayMask, j, amount);
            hd.monthSum += amount;
        }
        b.head = _pack(hd);
    }

    // ------------------------------------------------------------------ views

    /// @notice What a day-only charge would still accept right now: min(dayLimit, MAX_SUM) - live day sum, floor 0.
    /// @dev charge(b, x, dayLimit, ...) at the same time succeeds iff x <= this value.
    function remaining(Rolling storage b, uint256 dayLimit, uint256 nowTs) internal view returns (uint256 dayLeft) {
        (Head memory hd,) = _advanced(b, nowTs, false);
        dayLeft = _left(hd.hourSum, dayLimit);
    }

    /// @notice What a day-and-30-day charge would still accept right now, per window.
    /// @dev charge(b, x, dayLimit, monthLimit, ...) succeeds iff x <= min(dayLeft, monthLeft).
    function remaining(Rolling storage b, uint256 dayLimit, uint256 monthLimit, uint256 nowTs)
        internal
        view
        returns (uint256 dayLeft, uint256 monthLeft)
    {
        (Head memory hd,) = _advanced(b, nowTs, true);
        dayLeft = _left(hd.hourSum, dayLimit);
        monthLeft = _left(hd.monthSum, monthLimit);
    }

    /// @notice Live sums right now: over the last 25 hourly buckets and the last 31 daily buckets.
    function used(Rolling storage b, uint256 nowTs) internal view returns (uint256 daySum, uint256 monthSum) {
        (Head memory hd,) = _advanced(b, nowTs, true);
        return (hd.hourSum, hd.monthSum);
    }

    // ------------------------------------------------------------------ internals

    /// @dev The head as it would be at `nowTs` after expiring old lanes (reads only), and the current hour.
    function _advanced(Rolling storage b, uint256 nowTs, bool withMonth)
        private
        view
        returns (Head memory hd, uint256 h)
    {
        hd = _unpack(b.head);
        h = nowTs / HOUR;
        if (h > type(uint32).max) h = type(uint32).max; // year ~490,000; keeps lastHour in 32 bits
        uint256 last = hd.lastHour;
        if (h <= last) return (hd, last);

        // Hours L+1 .. h: lane k % 25 held hour k - 25, which is now older than h - 24.
        if (h - last >= NH) {
            hd.hourSum = 0;
            hd.hourMask = 0;
        } else {
            (hd.hourSum, hd.hourMask) = _expire(b.hourAmt, hd.hourSum, hd.hourMask, last, h, NH);
        }
        if (withMonth) {
            uint256 ld = last / HOURS_PER_DAY;
            uint256 d = h / HOURS_PER_DAY;
            if (d > ld) {
                if (d - ld >= ND) {
                    hd.monthSum = 0;
                    hd.dayMask = 0;
                } else {
                    (hd.monthSum, hd.dayMask) = _expire(b.dayAmt, hd.monthSum, hd.dayMask, ld, d, ND);
                }
            }
        }
        hd.lastHour = h;
    }

    /// @dev Expire the lanes of periods from+1 .. to (to - from < n) of a ring of n lanes: subtract live amounts.
    function _expire(uint256[11] storage ring, uint256 sum, uint256 mask, uint256 from, uint256 to, uint256 n)
        private
        view
        returns (uint256, uint256)
    {
        for (uint256 k = from + 1; k <= to; ++k) {
            uint256 i = k % n;
            uint256 bit = uint256(1) << i;
            if (mask & bit != 0) {
                sum -= (ring[i / 3] >> ((i % 3) * LANE)) & LANE_MASK; // checked: an inconsistent ring fails closed
                mask &= ~bit;
            }
        }
        return (sum, mask);
    }

    /// @dev Add `amount` to lane i (a clear mask bit means the lane is stale and counts as 0). Returns the new mask.
    function _add(uint256[11] storage ring, uint256 mask, uint256 i, uint256 amount) private returns (uint256) {
        uint256 bit = uint256(1) << i;
        uint256 shift = (i % 3) * LANE;
        uint256 word = ring[i / 3];
        uint256 old = mask & bit != 0 ? (word >> shift) & LANE_MASK : 0;
        ring[i / 3] = (word & ~(LANE_MASK << shift)) | ((old + amount) << shift);
        return mask | bit;
    }

    /// @dev True iff sum + amount <= min(limit, MAX_SUM), without overflow.
    function _fits(uint256 sum, uint256 amount, uint256 limit) private pure returns (bool) {
        if (limit > MAX_SUM) limit = MAX_SUM;
        return sum < limit && amount <= limit - sum;
    }

    /// @dev min(limit, MAX_SUM) - sum, floored at 0.
    function _left(uint256 sum, uint256 limit) private pure returns (uint256) {
        if (limit > MAX_SUM) limit = MAX_SUM;
        return sum >= limit ? 0 : limit - sum;
    }

    function _unpack(uint256 w) private pure returns (Head memory hd) {
        hd.hourSum = w & LANE_MASK;
        hd.monthSum = (w >> MONTH_SHIFT) & LANE_MASK;
        hd.lastHour = (w >> LAST_SHIFT) & 0xffffffff;
        hd.hourMask = (w >> HMASK_SHIFT) & HMASK_ALL;
        hd.dayMask = (w >> DMASK_SHIFT) & DMASK_ALL;
    }

    function _pack(Head memory hd) private pure returns (uint256) {
        return hd.hourSum | (hd.monthSum << MONTH_SHIFT) | (hd.lastHour << LAST_SHIFT) | (hd.hourMask << HMASK_SHIFT)
            | (hd.dayMask << DMASK_SHIFT);
    }
}

// File contracts/app/KeelPolicy.sol

/// @title KeelPolicy
/// @notice The cap on what the wallet key (and, for 24 hours, both keys) can take: rolling limits, saved payees and
///         their 24 h activation and 7-day ramp, the held queue with escrow for anything above the instant allowance,
///         the recovery sheet and safe account, the wallet-key cancel quota, the account flags and the wallet-key debt
///         stock (ARCHITECTURE 6.3, 6.4). Holds no tokens; its KeelLedger holder address owns escrowed shares.
/// @dev Rules fixed here (each a tightening, never a loosening, of the architecture; see the P12 report):
///      - Rings: buckets 1-4 always day + 30 days, buckets 6, 7, 8 always day only (Buckets' one-mode rule).
///      - Nothing is ever uncharged. A cancelled or expired held outflow returns its escrow but not its `total`
///        charge (A6.3/6.4 say only that the escrow returns), so cancel-and-requeue cannot exceed any window.
///      - Limits are snapshotted from KeelParams.defaultLimits() at an account's first mutating touch (existing
///        accounts are unaffected by later default changes). KeelAccounts.open should call setLimits(account,
///        limitsOf(account), false) to pin them at open.
///      - Held delays are at least the kind's constant (a shorter `delay` is lengthened, never refused).
///      - At most MAX_PENDING_OUTFLOWS held SEND/WITHDRAW items per account, so clearOnMove (the sheet's rescue
///        path) always has bounded gas.
///      - A held item is ready from readyAt (inclusive) and an outflow is executable up to expiresAt (inclusive);
///        after that anyone may return its escrow with expire().
///      - Who may cancel each kind is re-checked here (A6.2 rows 10-11, 18, 20, 22-25, 27; D66).
contract KeelPolicy is IKeelPolicy {
    using Buckets for Buckets.Rolling;

    // ------------------------------------------------------------------ constants
    uint8 internal constant B_ENEW = 1;
    uint8 internal constant B_EPAYEE = 2;
    uint8 internal constant B_ESWAP = 3;
    uint8 internal constant B_ELOSS = 4;
    uint8 internal constant B_EBORROW = 5;
    uint8 internal constant B_QSTRANGER = 6;
    uint8 internal constant B_RAMP = 7;
    uint8 internal constant B_TOTAL = 8;

    /// @notice Most held outflows (SEND, WITHDRAW) pending at once per account.
    uint256 public constant MAX_PENDING_OUTFLOWS = 8;
    uint256 internal constant CANCEL_WINDOW = 30 days;
    /// @notice Hold of a SET_SAFE on an account past open() that has no safe account yet (replacing one: 14 days).
    uint64 public constant SAFE_FIRST_DELAY = 72 hours;
    bytes13 internal constant SHEET_DOMAIN = "KEEL/SHEET/v1";

    // ------------------------------------------------------------------ storage
    /// @dev Per-account state, packed. Limits fit 80 bits: the hard maximum 250,000 fUSD at 18 decimals is 2.5e23.
    struct Acct {
        // slot 0
        uint80 eNew;
        uint80 ePayee;
        uint80 eSwap;
        bool init; // limits snapshotted
        bool touched; // any mutating call for this account has happened (never cleared): the account is past open()
        // slot 1
        uint80 eBorrow;
        uint80 total;
        uint8 usesLeft;
        uint32 payeeEpoch;
        uint64 raiseBarAt; // a RAISE_LIMITS queued at or before this time never applies (lowering, clearOnMove)
        // slot 2
        address safe;
        bool autoRepay;
        // slot 3
        bytes32 tip;
        // slot 4
        address agent;
        // slot 5
        uint256 eDebt;
        // slot 6: times of the wallet key's last 3 cancels
        uint64[3] cancels;
    }

    struct PayeeRec {
        uint64 activeAt;
        uint64 rampEndsAt;
        uint64 itemId;
        bytes32 label;
    }

    struct Escrow {
        uint8 asset;
        uint248 shares;
    }

    /// @notice KeelLedger (escrow returns on cancel and expiry).
    IKeelLedger public immutable ledger;
    /// @notice KeelParams (default limits, fUSD unit).
    IKeelParams public immutable params;
    /// @notice One fUSD in base units (scale of every *_FUSD constant).
    uint256 public immutable unit;
    /// @notice The deployer, who wires the modules once.
    address public immutable deployer;

    /// @notice KeelAccounts: the only caller of almost every mutator.
    address public accounts;
    /// @notice Guardians: may queue recovery-type items and cancel (as G).
    address public guardians;
    /// @notice KeelCredit: may adjust the wallet-key debt stock.
    address public credit;

    uint256 internal _heldCount;
    mapping(address => Acct) internal _accts;
    mapping(address => mapping(uint256 => Buckets.Rolling)) internal _rings;
    mapping(address => mapping(address => Buckets.Rolling)) internal _ramp;
    mapping(address => mapping(uint32 => mapping(address => PayeeRec))) internal _payees;
    mapping(uint256 => address) internal _itemPayee;
    mapping(uint256 => HeldItem) internal _held;
    mapping(uint256 => Escrow) internal _escrow;
    mapping(address => uint256[]) internal _pendingOut;
    /// @notice Shares escrowed for pending held outflows, per asset (invariant I17: <= ledger shares of this).
    mapping(uint8 => uint256) public escrowTotal;

    /// @param ledger_ KeelLedger (address(0) only in tests that never escrow).
    /// @param params_ KeelParams (read for fusdUnit at deployment and default limits at first touch).
    constructor(address ledger_, address params_) {
        ledger = IKeelLedger(ledger_);
        params = IKeelParams(params_);
        unit = IKeelParams(params_).fusdUnit();
        deployer = msg.sender;
    }

    /// @notice One-time wiring of the modules allowed to mutate (KeelAccounts' constructor takes this contract, so
    ///         this one cannot take KeelAccounts in its own).
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts_ KeelAccounts.
    /// @param guardians_ Guardians (address(0) before M4).
    /// @param credit_ KeelCredit (address(0) before M3).
    function wire(address accounts_, address guardians_, address credit_) external {
        if (msg.sender != deployer || accounts != address(0)) revert AlreadyWired();
        if (accounts_ == address(0)) revert Unauthorized();
        accounts = accounts_;
        guardians = guardians_;
        credit = credit_;
    }

    modifier onlyAccounts() {
        if (msg.sender != accounts) revert Unauthorized();
        _;
    }

    // ================================================================== outflows and swaps

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function recordOutflow(address account, address to, uint256 valueUsd, DestType dest, Authority by, bool allowHold)
        external
        onlyAccounts
        returns (bool hold)
    {
        if (to == address(0) || to == account) revert BadDestination();
        Acct storage a = _acct(account);
        bool toPayee = dest == DestType.SAVED_PAYEE;
        uint64 rampEndsAt;
        if (toPayee) rampEndsAt = _activePayeeRamp(account, a.payeeEpoch, to);

        if (by == Authority.E) {
            if (toPayee) _chargeMonthly(account, B_EPAYEE, valueUsd, a.ePayee);
            else _chargeMonthly(account, B_ENEW, valueUsd, a.eNew);
        } else if (by == Authority.EQ) {
            if (toPayee) {
                if (block.timestamp < rampEndsAt) _chargeRamp(account, to, valueUsd);
            } else {
                hold = _chargeStranger(account, valueUsd, allowHold);
            }
        } else {
            revert Unauthorized();
        }
        _chargeTotal(account, valueUsd, a.total);
    }

    /// @dev Every outflow by any authority, day only (held items at queue time).
    function _chargeTotal(address account, uint256 v, uint256 dayLimit) internal {
        _rings[account][B_TOTAL].charge(v, dayLimit, B_TOTAL, block.timestamp);
    }

    /// @dev Reverts NotSavedPayee unless `to` is an active payee in this epoch; returns its ramp end.
    function _activePayeeRamp(address account, uint32 epoch, address to) internal view returns (uint64) {
        PayeeRec storage p = _payees[account][epoch][to];
        uint64 activeAt = p.activeAt;
        if (activeAt == 0 || block.timestamp < activeAt) revert NotSavedPayee();
        return p.rampEndsAt;
    }

    /// @dev Day + 30-day charge (30-day limit = 5 x daily) on ring `which`.
    function _chargeMonthly(address account, uint8 which, uint256 v, uint256 dayLimit) internal {
        _rings[account][which].charge(v, dayLimit, dayLimit * KeelConstants.MONTH_MULTIPLIER, which, block.timestamp);
    }

    /// @dev EQ to a payee inside its 7-day ramp: 2,000 fUSD per rolling day per payee.
    function _chargeRamp(address account, address to, uint256 v) internal {
        _ramp[account][to].charge(v, KeelConstants.PAYEE_RAMP_PER_DAY_FUSD * unit, B_RAMP, block.timestamp);
    }

    /// @dev EQ to a non-payee: instant within qStranger, else (if allowed) held without charging qStranger.
    function _chargeStranger(address account, uint256 v, bool allowHold) internal returns (bool hold) {
        Buckets.Rolling storage q = _rings[account][B_QSTRANGER];
        uint256 lim = KeelConstants.Q_STRANGER_PER_DAY_FUSD * unit;
        if (allowHold && q.remaining(lim, block.timestamp) < v) return true;
        q.charge(v, lim, B_QSTRANGER, block.timestamp);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev AGENT swaps (M5) are charged like E swaps (conservative).
    /// @custom:authority KeelAccounts only
    function recordSwap(address account, uint256 notionalUsd, uint256 anchorLossUsd, Authority by)
        external
        onlyAccounts
    {
        uint256 t = block.timestamp;
        mapping(uint256 => Buckets.Rolling) storage r = _rings[account];
        if (by == Authority.E || by == Authority.AGENT) {
            uint256 s = _acct(account).eSwap;
            r[B_ESWAP].charge(notionalUsd, s, s * KeelConstants.MONTH_MULTIPLIER, B_ESWAP, t);
            uint256 lossDay = (s * KeelConstants.E_LOSS_OF_SWAP_BPS) / KeelConstants.BPS;
            r[B_ELOSS].charge(anchorLossUsd, lossDay, lossDay * KeelConstants.MONTH_MULTIPLIER, B_ELOSS, t);
        } else if (by == Authority.EQ) {
            r[B_QSTRANGER].charge(anchorLossUsd, KeelConstants.Q_STRANGER_PER_DAY_FUSD * unit, B_QSTRANGER, t);
        } else {
            revert Unauthorized();
        }
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts and KeelCredit only
    function adjustEDebt(address account, uint256 increaseUsd, uint256 decreaseUsd) external {
        if (msg.sender != accounts && msg.sender != credit) revert Unauthorized(); // msg.sender is never address(0)
        Acct storage a = _acct(account);
        uint256 d = a.eDebt;
        d = decreaseUsd >= d ? 0 : d - decreaseUsd;
        if (increaseUsd != 0) {
            d += increaseUsd;
            if (d > a.eBorrow) revert LimitExceeded(B_EBORROW);
        }
        a.eDebt = d;
    }

    /// @inheritdoc IKeelPolicy
    /// @dev A cancel at time c occupies its slot while now <= c + 30 days, so no closed 30-day window holds 4.
    /// @custom:authority KeelAccounts only
    function useECancel(address account) external onlyAccounts {
        _touch(account);
        uint64[3] storage c = _accts[account].cancels;
        for (uint256 i; i < 3; ++i) {
            uint256 at = c[i];
            if (at == 0 || at + CANCEL_WINDOW < block.timestamp) {
                c[i] = uint64(block.timestamp);
                return;
            }
        }
        revert CancelQuotaUsed();
    }

    // ================================================================== payees

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function queuePayee(address account, address payee, bytes32 sealedLabelRef)
        external
        onlyAccounts
        returns (uint256 heldId)
    {
        if (payee == address(0) || payee == account) revert BadDestination();
        _touch(account);
        PayeeRec storage p = _payees[account][_accts[account].payeeEpoch][payee];
        if (p.activeAt != 0) revert PayeeExists();
        heldId = _queue(account, HeldKind.SAVE_PAYEE, abi.encode(payee, sealedLabelRef), KeelConstants.HOLD_PAYEE);
        uint64 activeAt = _held[heldId].readyAt;
        p.activeAt = activeAt;
        p.rampEndsAt = activeAt + KeelConstants.PAYEE_RAMP;
        p.itemId = uint64(heldId);
        p.label = sealedLabelRef;
        _itemPayee[heldId] = payee;
        emit PayeeSaved(account, payee, activeAt, sealedLabelRef);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Reverts NotSavedPayee if `payee` is neither pending nor active.
    /// @custom:authority KeelAccounts only
    function removePayee(address account, address payee) external onlyAccounts {
        PayeeRec storage p = _payees[account][_accts[account].payeeEpoch][payee];
        if (p.activeAt == 0) revert NotSavedPayee();
        uint256 id = p.itemId;
        HeldItem storage h = _held[id];
        if (h.state == HeldState.PENDING) {
            h.state = HeldState.CANCELLED;
            emit HeldCancelled(id, account, Authority.NONE);
        }
        delete _payees[account][_accts[account].payeeEpoch][payee];
        emit PayeeRemoved(account, payee);
    }

    // ================================================================== limits

    /// @inheritdoc IKeelPolicy
    /// @dev Applied now if no field increases (whatever `raise` says); applying voids every pending raise of the
    ///      account (it can no longer be executed, so a pending raise never overwrites a later lowering). An increase with raise == false reverts
    ///      BadLimits; with raise == true the whole new set is queued (RAISE_LIMITS, 48 h).
    /// @custom:authority KeelAccounts only (KeelAccounts decides E vs EQ)
    function setLimits(address account, Limits calldata l, bool raise)
        external
        onlyAccounts
        returns (uint256 heldId)
    {
        uint256 u = unit;
        if (
            l.eNewPerDayUsd > KeelConstants.MAX_E_NEW_FUSD * u || l.ePayeePerDayUsd > KeelConstants.MAX_E_PAYEE_FUSD * u
                || l.eSwapPerDayUsd > KeelConstants.MAX_E_SWAP_FUSD * u || l.eBorrowMaxUsd > KeelConstants.MAX_BORROW_LIMIT_FUSD * u
                || l.dailyTotalUsd > KeelConstants.MAX_DAILY_TOTAL_FUSD * u
        ) revert BadLimits();
        Acct storage a = _acct(account);
        bool up = l.eNewPerDayUsd > a.eNew || l.ePayeePerDayUsd > a.ePayee || l.eSwapPerDayUsd > a.eSwap
            || l.eBorrowMaxUsd > a.eBorrow || l.dailyTotalUsd > a.total;
        if (!up) {
            _writeLimits(a, l);
            a.raiseBarAt = uint64(block.timestamp); // a lowering voids every raise queued until now
            emit LimitsChanged(account, l);
            return 0;
        }
        if (!raise) revert BadLimits();
        heldId = _queue(account, HeldKind.RAISE_LIMITS, abi.encode(l), KeelConstants.HOLD_RAISE);
    }

    // ================================================================== held queue

    /// @inheritdoc IKeelPolicy
    /// @dev KeelAccounts may queue every kind except SAVE_PAYEE, RAISE_LIMITS and SET_SAFE (those are created only by
    ///      queuePayee, setLimits and setSafe, whose content this contract builds); Guardians only RECOVERY_GUARDIANS,
    ///      RECOVERY_LOST_KEY and ADOPT_KEY_GUARDIANS. `delay` below the kind's minimum is raised to it.
    /// @custom:authority KeelAccounts or Guardians only
    function queue(address account, HeldKind kind, bytes calldata content, uint64 delay)
        external
        returns (uint256 heldId)
    {
        if (msg.sender == accounts) {
            if (
                kind == HeldKind.NONE || kind == HeldKind.SAVE_PAYEE || kind == HeldKind.RAISE_LIMITS
                    || kind == HeldKind.SET_SAFE
            ) revert Unauthorized();
        } else if (msg.sender == guardians) {
            if (
                kind != HeldKind.RECOVERY_GUARDIANS && kind != HeldKind.RECOVERY_LOST_KEY
                    && kind != HeldKind.ADOPT_KEY_GUARDIANS
            ) revert Unauthorized();
        } else {
            revert Unauthorized();
        }
        if (account == address(0)) revert BadDestination();
        _touch(account);
        heldId = _queue(account, kind, content, delay);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Only in the block the item was queued, once, for a pending SEND/WITHDRAW, and only if this contract's
    ///      ledger shares of `asset` cover every pending escrow including this one.
    /// @custom:authority KeelAccounts only
    function setEscrow(uint256 heldId, AssetId asset, uint256 shares) external onlyAccounts {
        HeldItem storage h = _held[heldId];
        if (
            h.state != HeldState.PENDING || !_isOutflow(h.kind) || h.queuedAt != block.timestamp
                || _escrow[heldId].shares != 0
        ) revert HeldNotExecutable();
        if (shares == 0 || shares > type(uint248).max) revert BadAmount();
        uint8 a = AssetId.unwrap(asset);
        uint256 tot = escrowTotal[a] + shares;
        (uint256 have,) = ledger.supplyOf(asset, address(this));
        if (have < tot) revert InsufficientBalance();
        escrowTotal[a] = tot;
        _escrow[heldId] = Escrow(a, uint248(shares));
    }

    /// @inheritdoc IKeelPolicy
    /// @dev SEND/WITHDRAW: the escrow record stays readable through escrowOf; the shares stay with escrowHolder()
    ///      for KeelAccounts to deliver in the same transaction. RAISE_LIMITS and SET_SAFE apply their content here.
    ///      SAVE_PAYEE has no effect (the payee is usable from activeAt). A RAISE_LIMITS queued before a
    ///      clearOnMove of the account is refused.
    /// @custom:authority KeelAccounts only
    function consume(uint256 heldId, bytes calldata content) external onlyAccounts returns (HeldItem memory item) {
        HeldItem storage h = _held[heldId];
        item = h;
        if (
            item.state != HeldState.PENDING || block.timestamp < item.readyAt
                || (item.expiresAt != 0 && block.timestamp > item.expiresAt) || keccak256(content) != item.contentHash
        ) revert HeldNotExecutable();
        h.state = HeldState.EXECUTED;
        address account = item.account;
        if (_isOutflow(item.kind)) {
            Escrow memory e = _escrow[heldId];
            if (e.shares == 0) revert HeldNotExecutable();
            escrowTotal[e.asset] -= e.shares;
            _removePending(account, heldId);
        } else if (item.kind == HeldKind.RAISE_LIMITS) {
            Acct storage a = _accts[account];
            if (item.queuedAt <= a.raiseBarAt) revert HeldNotExecutable();
            Limits memory l = abi.decode(content, (Limits));
            _writeLimits(a, l);
            emit LimitsChanged(account, l);
        } else if (item.kind == HeldKind.SET_SAFE) {
            // a 72 h item (queued while unset) may not REPLACE a safe account committed meanwhile before 14 days
            if (_accts[account].safe != address(0) && block.timestamp < uint256(item.queuedAt) + KeelConstants.HOLD_SAFE) {
                revert HeldNotExecutable();
            }
            (address s, bytes32 tip) = abi.decode(content, (address, bytes32));
            _applySafe(account, s, tip);
        }
        emit HeldExecuted(heldId, account, item.kind);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Re-checks the cancel table: E any kind up to SET_SAFE; EQ and QR every kind; G (only from Guardians)
    ///      every kind except RECOVERY_GUARDIANS; ANY only an expired outflow. KeelAccounts must have charged
    ///      useECancel before an E cancel.
    /// @custom:authority KeelAccounts or Guardians only
    function cancel(uint256 heldId, Authority by) external returns (HeldItem memory item) {
        if (msg.sender == accounts) {
            if (by == Authority.G) revert CannotCancel();
        } else if (msg.sender == guardians) {
            if (by != Authority.G) revert CannotCancel();
        } else {
            revert Unauthorized();
        }
        HeldItem storage h = _held[heldId];
        item = h;
        if (item.state != HeldState.PENDING) revert HeldNotExecutable();
        if (!_mayCancel(item.kind, by, item.expiresAt)) revert CannotCancel();
        _cancel(heldId, h, by);
    }

    /// @notice Return the escrow of a held outflow that expired (7 days after readyAt) unexecuted.
    /// @custom:authority ANY
    /// @param heldId the item.
    function expire(uint256 heldId) external {
        HeldItem storage h = _held[heldId];
        if (h.state != HeldState.PENDING || h.expiresAt == 0 || block.timestamp <= h.expiresAt) {
            revert HeldNotExecutable();
        }
        _cancel(heldId, h, Authority.ANY);
    }

    // ================================================================== sheet and safe account

    /// @inheritdoc IKeelPolicy
    /// @dev Instant ONLY at open: on the account's very first mutating call (KeelAccounts.open calls setSafe before
    ///      anything else). Every later set or change is a SET_SAFE item: 72 h while no safe account is set, 14 days
    ///      when one is. The sheet always uses the committed safe account, so a pending item cannot be used by the
    ///      sheet before its delay. Refuses safe == 0 or the account itself (BadDestination) and a zero tip (BadSheet).
    ///      Applying resets the uses to 8.
    /// @custom:authority KeelAccounts only
    function setSafe(address account, address safeAccount, bytes32 sheetTip)
        external
        onlyAccounts
        returns (uint256 heldId)
    {
        if (safeAccount == address(0) || safeAccount == account) revert BadDestination();
        if (sheetTip == bytes32(0)) revert BadSheet();
        Acct storage a = _accts[account];
        if (!a.touched) {
            a.touched = true;
            _applySafe(account, safeAccount, sheetTip);
            return 0;
        }
        uint64 delay = a.safe == address(0) ? SAFE_FIRST_DELAY : KeelConstants.HOLD_SAFE;
        heldId = _queue(account, HeldKind.SET_SAFE, abi.encode(safeAccount, sheetTip), delay);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev keccak256(abi.encodePacked("KEEL/SHEET/v1", account, preimage)) must equal the tip.
    /// @custom:authority KeelAccounts only
    function consumeSheet(address account, bytes32 preimage) external onlyAccounts returns (address safeAccount) {
        Acct storage a = _accts[account];
        safeAccount = a.safe;
        if (safeAccount == address(0)) revert NoSafeAccount();
        if (a.usesLeft == 0 || keccak256(abi.encodePacked(SHEET_DOMAIN, account, preimage)) != a.tip) revert BadSheet();
        a.tip = preimage;
        a.usesLeft -= 1;
    }

    /// @inheritdoc IKeelPolicy
    /// @dev Cancels every pending held outflow of `from` (escrow back to `from`), clears payees (new epoch) and the
    ///      agent, and voids every pending raise. Limits are KEPT (never reset to the defaults, which could be higher
    ///      than the owner's own lowered limits). Buckets, eDebt, the cancel quota and the sheet stay. Only `from` is
    ///      written: nothing of the safe account's policy state changes.
    /// @custom:authority KeelAccounts only
    function clearOnMove(address from) external onlyAccounts {
        uint256[] storage list = _pendingOut[from];
        while (list.length != 0) {
            uint256 id = list[list.length - 1];
            _cancel(id, _held[id], Authority.NONE);
        }
        Acct storage a = _accts[from];
        a.payeeEpoch += 1;
        a.agent = address(0);
        a.raiseBarAt = uint64(block.timestamp);
    }

    // ================================================================== flags

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function setAutoRepay(address account, bool on) external onlyAccounts {
        _touch(account);
        _accts[account].autoRepay = on;
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority KeelAccounts only
    function setAgent(address account, address agent) external onlyAccounts {
        _touch(account);
        _accts[account].agent = agent;
    }

    // ================================================================== views

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function limitsOf(address account) public view returns (Limits memory l) {
        Acct storage a = _accts[account];
        if (!a.init) return params.defaultLimits();
        l = Limits(a.eNew, a.ePayee, a.eSwap, a.eBorrow, a.total);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function allowancesOf(address account) external view returns (Allowances memory al) {
        Limits memory l = limitsOf(account);
        uint256 t = block.timestamp;
        mapping(uint256 => Buckets.Rolling) storage r = _rings[account];
        uint256 m = KeelConstants.MONTH_MULTIPLIER;
        (al.eNewDay, al.eNewMonth) = r[B_ENEW].remaining(l.eNewPerDayUsd, l.eNewPerDayUsd * m, t);
        (al.ePayeeDay, al.ePayeeMonth) = r[B_EPAYEE].remaining(l.ePayeePerDayUsd, l.ePayeePerDayUsd * m, t);
        (al.eSwapDay, al.eSwapMonth) = r[B_ESWAP].remaining(l.eSwapPerDayUsd, l.eSwapPerDayUsd * m, t);
        uint256 lossDay = (uint256(l.eSwapPerDayUsd) * KeelConstants.E_LOSS_OF_SWAP_BPS) / KeelConstants.BPS;
        (al.eLossDay, al.eLossMonth) = r[B_ELOSS].remaining(lossDay, lossDay * m, t);
        uint256 d = _accts[account].eDebt;
        al.eBorrowLeft = d >= l.eBorrowMaxUsd ? 0 : l.eBorrowMaxUsd - d;
        al.qStrangerDay = r[B_QSTRANGER].remaining(KeelConstants.Q_STRANGER_PER_DAY_FUSD * unit, t);
        al.totalDay = r[B_TOTAL].remaining(l.dailyTotalUsd, t);
    }

    /// @notice What the payee's ramp ring would still accept today. Only EQ sends inside the ramp (before
    ///         rampEndsAt) are charged to it; after the ramp only the daily total applies.
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @param payee the payee.
    /// @return left remaining ramp allowance.
    function rampLeftOf(address account, address payee) external view returns (uint256 left) {
        left = _ramp[account][payee].remaining(KeelConstants.PAYEE_RAMP_PER_DAY_FUSD * unit, block.timestamp);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function payeeOf(address account, address payee) external view returns (PayeeInfo memory info) {
        PayeeRec storage p = _payees[account][_accts[account].payeeEpoch][payee];
        info = PayeeInfo(p.activeAt, p.rampEndsAt, p.label);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function isActivePayee(address account, address payee) external view returns (bool active) {
        uint64 at = _payees[account][_accts[account].payeeEpoch][payee].activeAt;
        active = at != 0 && block.timestamp >= at;
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function heldItem(uint256 heldId) external view returns (HeldItem memory item) {
        item = _held[heldId];
    }

    /// @notice Number of held items ever queued (ids are 1..heldCount).
    /// @custom:authority ANY (view)
    /// @return n count.
    function heldCount() external view returns (uint256 n) {
        n = _heldCount;
    }

    /// @notice Pending held outflow ids of an account (at most MAX_PENDING_OUTFLOWS).
    /// @custom:authority ANY (view)
    /// @param account the account.
    /// @return ids the ids.
    function pendingOutflowsOf(address account) external view returns (uint256[] memory ids) {
        ids = _pendingOut[account];
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function sheetOf(address account) external view returns (address safeAccount, bytes32 sheetTip, uint8 usesLeft) {
        Acct storage a = _accts[account];
        return (a.safe, a.tip, a.usesLeft);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function flagsOf(address account) external view returns (bool autoRepay, address agent) {
        Acct storage a = _accts[account];
        return (a.autoRepay, a.agent);
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function eDebtOf(address account) external view returns (uint256 eDebtUsd) {
        eDebtUsd = _accts[account].eDebt;
    }

    /// @inheritdoc IKeelPolicy
    /// @custom:authority ANY (view)
    function escrowHolder() external view returns (address holder) {
        holder = address(this);
    }

    /// @inheritdoc IKeelPolicy
    /// @dev The record stays after execution or cancellation; it is live only while the item is PENDING.
    /// @custom:authority ANY (view)
    function escrowOf(uint256 heldId) external view returns (AssetId asset, uint256 shares) {
        Escrow memory e = _escrow[heldId];
        return (AssetId.wrap(e.asset), e.shares);
    }

    /// @notice Outflow value for limits (A6.3, D10): amount x max(spot, pO, high24) / 1e18, rounded up. fUSD
    ///         (price 1e18 per base unit scaled) counts at face value.
    /// @custom:authority ANY (pure)
    /// @param amount amount in the asset's base units.
    /// @param spotWad pre-trade spot.
    /// @param pOWad speed-limited oracle price.
    /// @param high24Wad 24-hour high of pO.
    /// @return valueUsd value in fUSD base units.
    function outflowValueUsd(uint256 amount, uint256 spotWad, uint256 pOWad, uint256 high24Wad)
        external
        pure
        returns (uint256)
    {
        uint256 p = spotWad > pOWad ? spotWad : pOWad;
        if (high24Wad > p) p = high24Wad;
        return FixedPointMath.mulDivUp(amount, p, KeelConstants.WAD);
    }

    // ================================================================== internals

    /// @dev The account's state with its limits snapshotted from the defaults on first touch.
    function _acct(address account) internal returns (Acct storage a) {
        a = _accts[account];
        if (!a.init) _writeLimits(a, params.defaultLimits());
        if (!a.touched) a.touched = true;
    }

    /// @dev The account is past open(): from now on setSafe is always held.
    function _touch(address account) internal {
        Acct storage a = _accts[account];
        if (!a.touched) a.touched = true;
    }

    function _writeLimits(Acct storage a, Limits memory l) internal {
        uint256 cap = type(uint80).max;
        if (
            l.eNewPerDayUsd > cap || l.ePayeePerDayUsd > cap || l.eSwapPerDayUsd > cap || l.eBorrowMaxUsd > cap
                || l.dailyTotalUsd > cap
        ) revert BadLimits();
        a.eNew = uint80(l.eNewPerDayUsd);
        a.ePayee = uint80(l.ePayeePerDayUsd);
        a.eSwap = uint80(l.eSwapPerDayUsd);
        a.init = true;
        a.eBorrow = uint80(l.eBorrowMaxUsd);
        a.total = uint80(l.dailyTotalUsd);
    }

    function _applySafe(address account, address s, bytes32 tip) internal {
        Acct storage a = _accts[account];
        a.safe = s;
        a.tip = tip;
        a.usesLeft = KeelConstants.SHEET_USES;
        emit SafeAccountSet(account, s, tip);
    }

    function _queue(address account, HeldKind kind, bytes memory content, uint64 delay)
        internal
        returns (uint256 heldId)
    {
        uint64 minDelay = _minDelay(kind);
        if (delay < minDelay) delay = minDelay;
        uint64 nowT = uint64(block.timestamp);
        uint64 readyAt = nowT + delay;
        bool outflow = _isOutflow(kind);
        uint64 expiresAt = outflow ? readyAt + KeelConstants.HOLD_OUTFLOW_EXPIRY : 0;
        heldId = ++_heldCount;
        _held[heldId] = HeldItem(account, kind, HeldState.PENDING, nowT, readyAt, expiresAt, keccak256(content));
        if (outflow) {
            uint256[] storage list = _pendingOut[account];
            if (list.length >= MAX_PENDING_OUTFLOWS) revert LimitExceeded(B_TOTAL);
            list.push(heldId);
        }
        emit Held(heldId, account, kind, readyAt, expiresAt, content);
    }

    function _cancel(uint256 heldId, HeldItem storage h, Authority by) internal {
        h.state = HeldState.CANCELLED;
        address account = h.account;
        HeldKind kind = h.kind;
        if (_isOutflow(kind)) {
            _removePending(account, heldId);
            Escrow memory e = _escrow[heldId];
            if (e.shares != 0) {
                escrowTotal[e.asset] -= e.shares;
                ledger.moveShares(AssetId.wrap(e.asset), address(this), account, e.shares);
            }
        } else if (kind == HeldKind.SAVE_PAYEE) {
            address payee = _itemPayee[heldId];
            mapping(address => PayeeRec) storage ps = _payees[account][_accts[account].payeeEpoch];
            if (ps[payee].itemId == heldId) {
                delete ps[payee];
                emit PayeeRemoved(account, payee);
            }
        }
        emit HeldCancelled(heldId, account, by);
    }

    function _removePending(address account, uint256 heldId) internal {
        uint256[] storage list = _pendingOut[account];
        uint256 n = list.length;
        for (uint256 i; i < n; ++i) {
            if (list[i] == heldId) {
                list[i] = list[n - 1];
                list.pop();
                return;
            }
        }
    }

    function _mayCancel(HeldKind kind, Authority by, uint64 expiresAt) internal view returns (bool) {
        if (by == Authority.EQ || by == Authority.QR) return true;
        if (by == Authority.E) return kind <= HeldKind.SET_SAFE;
        if (by == Authority.G) return kind != HeldKind.RECOVERY_GUARDIANS;
        if (by == Authority.ANY) return _isOutflow(kind) && block.timestamp > expiresAt;
        return false;
    }

    function _isOutflow(HeldKind kind) internal pure returns (bool) {
        return kind == HeldKind.SEND || kind == HeldKind.WITHDRAW;
    }

    function _minDelay(HeldKind kind) internal pure returns (uint64) {
        if (kind == HeldKind.SEND || kind == HeldKind.WITHDRAW) return KeelConstants.HOLD_OUTFLOW;
        if (kind == HeldKind.SAVE_PAYEE) return KeelConstants.HOLD_PAYEE;
        if (kind == HeldKind.RAISE_LIMITS) return KeelConstants.HOLD_RAISE;
        if (kind == HeldKind.SET_GUARDIANS) return KeelConstants.HOLD_GUARDIANS;
        if (kind == HeldKind.SET_SAFE) return SAFE_FIRST_DELAY;
        if (kind == HeldKind.RECOVERY_GUARDIANS) return KeelConstants.HOLD_RECOVERY_G;
        if (kind == HeldKind.RECOVERY_LOST_KEY) return KeelConstants.HOLD_LOST_KEY_G;
        if (kind == HeldKind.ADOPT_KEY_OLD) return KeelConstants.HOLD_ADOPT_OLD;
        return KeelConstants.HOLD_ADOPT_G; // ADOPT_KEY_GUARDIANS
    }
}

// File contracts/app/lib/OracleLib.sol

/// @title OracleLib
/// @notice Per-pool price oracle of KeelPools (ARCHITECTURE 8.1): cumulative ln p and ln k, a 64-slot observation
///         ring written at most every OBS_SPACING seconds, the 30-minute TWAP, the speed-limited price pO, the 6-hour
///         geometric depth k6h, 25 hourly anchor buckets (min pO, max pO, min k: low24, high24, kMin24) and, beyond
///         the architecture (coordinator request, see the P20 report), 8 daily buckets of the same three values
///         (low7d, high7d, kMin7d: a longer anchor for valuation and a trailing minimum depth for ceilings).
/// @dev Internal library (compiled into KeelPools, no linking).
///
///      Representation. The canonical state is in the log domain: `lnPO` = ln(pO_real) in Wad, where pO_real is fUSD
///      base units per one base unit of X (A8.2). "P36" is a real price scaled by 1e36 (Wad x 1e18): 1e-22 relative
///      resolution at the smallest supported price, so the speed limit can never stall on an integer step (a Wad
///      price of 1e4 has only 1e-4 resolution). Views report Wad = P36 / 1e18 (floor).
///
///      Speed limit (I15). On each poke, lnPO' = clamp(lnTwap, lnPO - lnf, lnPO + lnf) with
///      lnf = floor(ln(1.1) * dt / 1800) - LNF_GUARD, dt = seconds since the previous poke. The guard (1e3 wei of ln,
///      1e-15 relative) absorbs the expWad error (< 1e-17 relative per conversion), so P36 values satisfy
///      pO' / pO <= 1.1^(dt/1800): slightly tighter than exact, never looser (the direction of
///      FixedPointMath.powBpsTime, which rounds down). Movement over any interval is a sum over pokes, so it never
///      exceeds 1.1^(T/1800). Only pokes move pO, and a poke uses the TWAP from the ring, so a same-block push never
///      enters it (the first touch of a block records the state as of the end of the previous touched block).
///
///      Buckets. A lane holds ticks of 1e-4 in ln (about 1 bp): min pO as floor(lnPO / 1e14), max pO as
///      ceil(lnPO / 1e14), min k as floor(ln k / 1e14). Lows are therefore at most 1 bp below the true minimum and
///      highs at most 1 bp above the true maximum (anchors widened: every fill check is stricter), depth minima at
///      most 1 bp below. Hourly lane = hour mod 25, live iff its stamp is in [h - 24, h] (25 buckets: a stamp
///      >= h - 24 covers every instant of the last 24 h, the same boundary argument as the limits, A6.3/D10). Daily
///      lane = day mod 8, live iff stamp in [d - 7, d] (covers at least the last 7 days). Every value always includes
///      the current computed one. An aggregate over the live lanes is cached per hour and per day (rebuilt by the
///      first poke of the period), so a swap reads two slots instead of scanning.
///
///      Units: x, y are curve reserves in base units, each at most MAX_RESERVE (2^112), so k <= 2^224 and every
///      product below fits through mulDiv. Supported spot: P36 in [MIN_P36, MAX_P36] = real [1e-14, 1e20]
///      (Wad [1e4, 1e38]); KeelPools refuses trades and deposits that would leave it.
library OracleLib {
    // ------------------------------------------------------------------ constants
    uint256 internal constant MAX_RESERVE = 2 ** 112;
    /// @dev Smallest supported spot, real 1e-14 (Wad 1e4), as P36.
    uint256 internal constant MIN_P36 = 1e22;
    /// @dev Largest supported spot, real 1e20 (Wad 1e38), as P36.
    uint256 internal constant MAX_P36 = 1e56;
    /// @dev floor(ln(1.1) * 1e18).
    int256 internal constant LN_1_1 = 95_310_179_804_324_860;
    /// @dev floor(ln(1e18) * 1e18): exp(ln + LN_1E18) = real * 1e36 = P36.
    int256 internal constant LN_1E18 = 41_446_531_673_892_822_312;
    /// @dev Downward guard on the speed-limit step, in ln wei.
    int256 internal constant LNF_GUARD = 1_000;
    /// @dev Bucket tick: 1e-4 in ln.
    int256 internal constant TICK = 1e14;
    uint256 internal constant HOUR = 3600;
    uint256 internal constant DAY = 86_400;
    uint256 internal constant RING = KeelConstants.OBS_RING; // 64
    /// @dev Daily buckets: current day + 7 previous.
    uint256 internal constant DAY_BUCKETS = 8;
    /// @dev Global lane index of daily lane 0 (hourly lanes are 0..24; lane 25 is unused).
    uint256 internal constant DAILY_BASE = 26;

    // ------------------------------------------------------------------ storage
    /// @dev One ring slot (248 bits). cum values are |ln| <= 156e18 per second: ~1e9 years before int104 overflow.
    struct Obs {
        uint40 ts;
        int104 cumP;
        int104 cumK;
    }

    /// @dev Cached aggregate over live lanes, valid for period `at` (hour or day number).
    struct Agg {
        uint32 at;
        int24 lowT;
        int24 highT;
        int24 minKT;
    }

    struct State {
        // slot 0
        uint40 lastTs; // last poke (pO last updated); 0 = not born
        uint40 lastObsTs; // newest ring write
        uint40 bornAt; // first liquidity
        uint8 obsIndex; // newest ring slot
        uint8 obsCount; // written ring slots (<= 64)
        int96 lnPO; // ln(pO_real), Wad
        uint8 twapHint; // ring slot the last TWAP started from (the next one is at or after it)
        // slot 1
        int128 cumP; // sum ln(p) dt, Wad-seconds
        int128 cumK; // sum ln(k) dt
        // slot 2: both cached aggregates, packed like two lanes (hourly in bits 0..127, daily in 128..255); written
        // once per poke and only when changed
        uint256 ag;
        // slot 3
        int96 lnPeak; // highest pO since listing (ln)
        int96 lnFloor; // lowest pO since listing (ln)
        // lanes, two per slot, 128 bits each: stamp (32) | minT (24) | maxT (24) | minKT (24). 0..24 hourly, 26..33 daily
        uint256[17] lanes;
        Obs[64] ring;
    }

    /// @dev The extended view (beyond OracleView).
    struct Ext {
        uint256 low7dWad;
        uint256 high7dWad;
        uint256 kMin7d;
        uint256 peakWad;
        uint256 floorWad;
    }

    /// @dev Prices after a poke, P36.
    struct Anchors {
        uint256 pO36;
        uint256 low36; // low24
        uint256 high36; // high24
        uint256 low7; // low7d
        uint256 high7; // high7d
        uint256 peak; // highest pO since listing
        uint256 floor; // lowest pO since listing
    }

    // ------------------------------------------------------------------ writes

    /// @notice Start the oracle at the first liquidity: pO = spot, empty history at `nowTs`.
    function init(State storage s, uint256 x, uint256 y, uint256 nowTs) internal {
        (int256 lnP, int256 lnK) = lnPK(x, y);
        s.lastTs = uint40(nowTs);
        s.lastObsTs = uint40(nowTs);
        s.bornAt = uint40(nowTs);
        s.obsIndex = 0;
        s.obsCount = 1;
        s.lnPO = int96(lnP);
        s.cumP = 0;
        s.cumK = 0;
        s.ring[0] = Obs(uint40(nowTs), 0, 0);
        s.lnPeak = int96(lnP);
        s.lnFloor = int96(lnP);
        _record(s, nowTs, lnP, lnK);
    }

    /// @notice First touch at `nowTs` (before any trade): accumulate the price held since the last touch, write the
    ///         ring if due, move pO towards the TWAP within the speed limit, record the buckets. No-op if already
    ///         poked at this timestamp, not born, or the curve is degenerate (x or y zero).
    function poke(State storage s, uint256 x, uint256 y, uint256 nowTs) internal {
        uint256 last = s.lastTs;
        if (last == 0 || nowTs <= last || x == 0 || y == 0) return;
        (int256 lnP, int256 lnK) = lnPK(x, y);
        uint256 dt = nowTs - last;
        int256 cumP = int256(s.cumP) + lnP * int256(dt);
        int256 cumK = int256(s.cumK) + lnK * int256(dt);
        s.cumP = int128(cumP);
        s.cumK = int128(cumK);
        if (nowTs - s.lastObsTs >= KeelConstants.OBS_SPACING) {
            uint256 idx = (uint256(s.obsIndex) + 1) % RING;
            s.ring[idx] = Obs(uint40(nowTs), int104(cumP), int104(cumK));
            s.obsIndex = uint8(idx);
            if (s.obsCount < RING) s.obsCount += 1;
            s.lastObsTs = uint40(nowTs);
        }
        int256 lnPO = _limit(s.lnPO, _twapPoke(s, cumP, nowTs, lnP), dt);
        s.lnPO = int96(lnPO);
        s.lastTs = uint40(nowTs);
        if (lnPO > s.lnPeak) s.lnPeak = int96(lnPO);
        else if (lnPO < s.lnFloor) s.lnFloor = int96(lnPO);
        _record(s, nowTs, lnPO, lnK);
    }

    /// @notice Record a lower depth after a liquidity removal or a loss rescale (k fell inside a block).
    function noteK(State storage s, uint256 x, uint256 y, uint256 nowTs) internal {
        if (s.lastTs == 0 || x == 0 || y == 0) return;
        (, int256 lnK) = lnPK(x, y);
        int24 kT = int24(_floorDiv(lnK, TICK));
        uint256 h = nowTs / HOUR;
        uint256 d = nowTs / DAY;
        _lowerK(s, h % KeelConstants.ANCHOR_BUCKETS, h, kT);
        _lowerK(s, DAILY_BASE + d % DAY_BUCKETS, d, kT);
        uint256 w = s.ag;
        Agg memory ah = _agg(w, false);
        Agg memory ad = _agg(w, true);
        if (ah.at == uint32(h) && kT < ah.minKT) ah.minKT = kT;
        if (ad.at == uint32(d) && kT < ad.minKT) ad.minKT = kT;
        uint256 nw = _aggPack(ah, ad);
        if (nw != w) s.ag = nw;
    }

    // ------------------------------------------------------------------ reads

    /// @notice Everything "as of now", as if poked at `nowTs` (pure function of storage and nowTs).
    /// @return o the view (Wad prices).
    /// @return lnPO the speed-limited price, ln.
    function view_(State storage s, uint256 x, uint256 y, uint256 nowTs)
        internal
        view
        returns (OracleView memory o, int256 lnPO)
    {
        if (s.lastTs == 0 || x == 0 || y == 0) return (o, 0);
        (int256 lnP, int256 lnK) = lnPK(x, y);
        int256 lnTwap;
        int256 lnK6;
        (lnPO, lnTwap, lnK6) = _asOf(s, lnP, lnK, nowTs);
        o.spotWad = FixedPointMath.mulDiv(y, KeelConstants.WAD, x);
        o.twapWad = p36(lnTwap) / KeelConstants.WAD;
        o.pOWad = p36(lnPO) / KeelConstants.WAD;
        o.kNow = x * y;
        o.k6h = kFromLn(lnK6);
        (int256 lo, int256 hi, int256 mk) = _withCurrent(s, false, nowTs / HOUR, lnPO, lnK);
        o.low24Wad = p36(lo) / KeelConstants.WAD;
        o.high24Wad = p36(hi) / KeelConstants.WAD;
        uint256 kb = kFromLn(mk);
        o.kMin24 = kb < o.kNow ? kb : o.kNow;
    }

    /// @notice The 8-daily-bucket values as of now (low and high of pO, minimum depth), including the current values,
    ///         and the peak and floor; `lnPO` is the current speed-limited price from view_.
    function ext(State storage s, uint256 x, uint256 y, uint256 nowTs, int256 lnPO) internal view returns (Ext memory e) {
        if (s.lastTs == 0 || x == 0 || y == 0) return e;
        (, int256 lnK) = lnPK(x, y);
        (int256 lo, int256 hi, int256 mk) = _withCurrent(s, true, nowTs / DAY, lnPO, lnK);
        e.low7dWad = p36(lo) / KeelConstants.WAD;
        e.high7dWad = p36(hi) / KeelConstants.WAD;
        uint256 kb = kFromLn(mk);
        uint256 kNow = x * y;
        e.kMin7d = kb < kNow ? kb : kNow;
        int256 pk = s.lnPeak;
        int256 fl = s.lnFloor;
        e.peakWad = p36(lnPO > pk ? lnPO : pk) / KeelConstants.WAD;
        e.floorWad = p36(lnPO < fl ? lnPO : fl) / KeelConstants.WAD;
    }

    /// @notice After a poke in this timestamp: pO, low24, high24, low7d, high7d, peak and floor as P36 (the
    ///         aggregates are current; the poke put the current pO into both, tick-quantized and widened, so
    ///         low <= pO <= high, and into the peak and floor).
    function anchors(State storage s) internal view returns (Anchors memory a) {
        a.pO36 = p36(s.lnPO);
        uint256 w = s.ag;
        Agg memory g = _agg(w, false);
        a.low36 = p36(int256(g.lowT) * TICK - 2);
        a.high36 = p36(int256(g.highT) * TICK + 2);
        g = _agg(w, true);
        a.low7 = p36(int256(g.lowT) * TICK - 2);
        a.high7 = p36(int256(g.highT) * TICK + 2);
        a.peak = p36(s.lnPeak);
        a.floor = p36(s.lnFloor);
    }

    // ------------------------------------------------------------------ maths helpers

    /// @notice ln(y/x) and ln(x*y), Wad (x, y > 0, each <= 2^112).
    function lnPK(uint256 x, uint256 y) internal pure returns (int256 lnP, int256 lnK) {
        int256 lx = FixedPointMath.lnWad(int256(x * KeelConstants.WAD));
        int256 ly = FixedPointMath.lnWad(int256(y * KeelConstants.WAD));
        lnP = ly - lx;
        lnK = lx + ly;
    }

    /// @notice Real price e^ln scaled by 1e36 (ln within the supported range plus margin).
    function p36(int256 ln) internal pure returns (uint256) {
        return uint256(FixedPointMath.expWad(ln + LN_1E18));
    }

    /// @notice k from its natural log (k up to 2^224): (e^(ln/2) * 1e18)^2 / 1e36.
    function kFromLn(int256 lnK) internal pure returns (uint256) {
        if (lnK < 0) lnK = 0;
        uint256 e = uint256(FixedPointMath.expWad(lnK / 2));
        return FixedPointMath.mulDiv(e, e, 1e36);
    }

    // ------------------------------------------------------------------ internals: price and time

    /// @dev pO, TWAP and the 6-hour mean of ln k as a poke at nowTs would compute them (no writes).
    function _asOf(State storage s, int256 lnP, int256 lnK, uint256 nowTs)
        private
        view
        returns (int256 lnPO, int256 lnTwap, int256 lnK6)
    {
        uint256 last = s.lastTs;
        int256 cumP = s.cumP;
        int256 cumK = s.cumK;
        lnPO = s.lnPO;
        if (nowTs > last) {
            cumP += lnP * int256(nowTs - last);
            cumK += lnK * int256(nowTs - last);
        }
        lnTwap = _avg(s, cumP, nowTs, KeelConstants.TWAP_WINDOW, true, lnP);
        if (nowTs > last) lnPO = _limit(lnPO, lnTwap, nowTs - last);
        lnK6 = _avg(s, cumK, nowTs, KeelConstants.K_WINDOW, false, lnK);
    }

    /// @dev The speed-limited step from `lnPO` towards `lnTwap` after `dt` seconds.
    function _limit(int256 lnPO, int256 lnTwap, uint256 dt) private pure returns (int256) {
        uint256 dtc = dt > 1e12 ? 1e12 : dt; // 1e12 s saturates every price range anyway
        int256 lnf = (LN_1_1 * int256(dtc)) / int256(uint256(KeelConstants.TWAP_WINDOW)) - LNF_GUARD;
        if (lnf <= 0) return lnPO;
        if (lnTwap > lnPO + lnf) return lnPO + lnf;
        if (lnTwap < lnPO - lnf) return lnPO - lnf;
        return lnTwap;
    }

    /// @dev Time-average of a cumulative since the newest observation with ts <= now - window (else the oldest).
    ///      `cumNow` is the cumulative as of now. If the chosen observation is at `nowTs`, `cur` is returned.
    function _avg(State storage s, int256 cumNow, uint256 nowTs, uint256 window, bool price, int256 cur)
        private
        view
        returns (int256)
    {
        Obs memory o = _select(s, nowTs >= window ? nowTs - window : 0);
        if (o.ts >= nowTs) return cur;
        int256 c = price ? int256(o.cumP) : int256(o.cumK);
        return (cumNow - c) / int256(nowTs - o.ts);
    }

    /// @dev Binary search of the ring (sorted by ts from the oldest slot): newest with ts <= target, else oldest.
    function _select(State storage s, uint256 target) private view returns (Obs memory o) {
        (o,) = _selectIdx(s, target);
    }

    function _selectIdx(State storage s, uint256 target) private view returns (Obs memory, uint256) {
        uint256 n = s.obsCount;
        uint256 oldest = (uint256(s.obsIndex) + RING + 1 - n) % RING;
        Obs memory first = s.ring[oldest];
        if (first.ts > target) return (first, oldest);
        uint256 lo = 0;
        uint256 hi = n - 1;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) / 2;
            if (s.ring[(oldest + mid) % RING].ts <= target) lo = mid;
            else hi = mid - 1;
        }
        uint256 i = (oldest + lo) % RING;
        return (s.ring[i], i);
    }

    /// @dev The TWAP of a poke, selecting the same observation as _select (newest with ts <= now - 1800, else the
    ///      oldest) but starting from the slot used last time: targets only move forward, so the answer is that slot
    ///      or a later one (usually 1-2 reads instead of a 6-read search). Falls back to the search if the hinted slot
    ///      is no longer valid (overwritten by the ring, or newer than the target).
    function _twapPoke(State storage s, int256 cumNow, uint256 nowTs, int256 cur) private returns (int256) {
        uint256 target = nowTs >= KeelConstants.TWAP_WINDOW ? nowTs - KeelConstants.TWAP_WINDOW : 0;
        uint256 i = s.twapHint;
        Obs memory o = s.ring[i];
        uint256 end = (uint256(s.obsIndex) + 1) % RING; // one past the newest
        if (o.ts == 0 || o.ts > target) {
            (o, i) = _selectIdx(s, target);
        } else {
            // ring order from any slot is time order up to the newest; stop at the first newer than the target or
            // at the first older one (the stale region beyond the newest)
            for (uint256 j = (i + 1) % RING; j != end; j = (j + 1) % RING) {
                Obs memory nx = s.ring[j];
                if (nx.ts > target || nx.ts < o.ts) break;
                (o, i) = (nx, j);
            }
        }
        if (i != s.twapHint) s.twapHint = uint8(i);
        if (o.ts >= nowTs) return cur;
        return (cumNow - int256(o.cumP)) / int256(nowTs - o.ts);
    }

    // ------------------------------------------------------------------ internals: buckets

    /// @dev Write pO and k into the current hourly and daily lanes and keep both cached aggregates current.
    function _record(State storage s, uint256 nowTs, int256 lnPO, int256 lnK) private {
        int24 lo = int24(_floorDiv(lnPO, TICK));
        int24 hi = int24(_ceilDiv(lnPO, TICK));
        int24 kT = int24(_floorDiv(lnK, TICK));
        uint256 h = nowTs / HOUR;
        uint256 d = nowTs / DAY;
        _writeLane(s, h % KeelConstants.ANCHOR_BUCKETS, h, lo, hi, kT);
        _writeLane(s, DAILY_BASE + d % DAY_BUCKETS, d, lo, hi, kT);
        uint256 w = s.ag;
        uint256 nw = _aggPack(_merge(s, _agg(w, false), false, h, lo, hi, kT), _merge(s, _agg(w, true), true, d, lo, hi, kT));
        if (nw != w) s.ag = nw; // one slot, written only on change
    }

    function _agg(uint256 w, bool daily) private pure returns (Agg memory a) {
        (a.at, a.lowT, a.highT, a.minKT) = _unpack((w >> (daily ? 128 : 0)) & type(uint128).max);
    }

    function _aggPack(Agg memory h, Agg memory d) private pure returns (uint256) {
        return _pack(h.at, h.lowT, h.highT, h.minKT) | (_pack(d.at, d.lowT, d.highT, d.minKT) << 128);
    }

    function _pack(uint32 at, int24 lo, int24 hi, int24 k) private pure returns (uint256) {
        return uint256(at) | (uint256(uint24(lo)) << 32) | (uint256(uint24(hi)) << 56) | (uint256(uint24(k)) << 80);
    }

    function _unpack(uint256 v) private pure returns (uint32 at, int24 lo, int24 hi, int24 k) {
        at = uint32(v);
        lo = int24(uint24(v >> 32));
        hi = int24(uint24(v >> 56));
        k = int24(uint24(v >> 80));
    }

    /// @dev The aggregate for period `at` after adding (lo, hi, kT): rebuilt by a scan in a new period (the scan
    ///      already includes the lane just written), else widened.
    function _merge(State storage s, Agg memory a, bool daily, uint256 at, int24 lo, int24 hi, int24 kT)
        private
        view
        returns (Agg memory)
    {
        if (a.at != uint32(at)) {
            (a,) = _scan(s, daily, at);
            return a;
        }
        if (lo < a.lowT) a.lowT = lo;
        if (hi > a.highT) a.highT = hi;
        if (kT < a.minKT) a.minKT = kT;
        return a;
    }

    /// @dev min low / max high / min k ticks over the live lanes of period `at`.
    function _scan(State storage s, bool daily, uint256 at) private view returns (Agg memory a, bool any) {
        a = Agg(uint32(at), type(int24).max, type(int24).min, type(int24).max);
        uint256 span = daily ? DAY_BUCKETS - 1 : KeelConstants.ANCHOR_BUCKETS - 1;
        uint256 base = daily ? DAILY_BASE : 0;
        uint256 from = at >= span ? at - span : 0;
        for (uint256 i; i <= span; ++i) {
            (uint32 st, int24 blo, int24 bhi, int24 bk) = _readLane(s, base + i);
            if (st < from || st > at || st == 0) continue; // stale, or never written
            any = true;
            if (blo < a.lowT) a.lowT = blo;
            if (bhi > a.highT) a.highT = bhi;
            if (bk < a.minKT) a.minKT = bk;
        }
    }

    /// @dev Live extremes as ln for a view, including the current values exactly as a poke would record them
    ///      (tick-quantized and widened), so a view equals the state after a poke. Ticks decode widened by 2 wei.
    function _withCurrent(State storage s, bool daily, uint256 at, int256 lnPO, int256 lnK)
        private
        view
        returns (int256 lo, int256 hi, int256 mk)
    {
        Agg memory a = _agg(s.ag, daily);
        bool any = true;
        if (a.at != uint32(at)) (a, any) = _scan(s, daily, at);
        int24 clo = int24(_floorDiv(lnPO, TICK));
        int24 chi = int24(_ceilDiv(lnPO, TICK));
        int24 ck = int24(_floorDiv(lnK, TICK));
        if (!any || clo < a.lowT) a.lowT = clo;
        if (!any || chi > a.highT) a.highT = chi;
        if (!any || ck < a.minKT) a.minKT = ck;
        lo = int256(a.lowT) * TICK - 2;
        hi = int256(a.highT) * TICK + 2;
        mk = int256(a.minKT) * TICK - 2;
    }

    /// @dev Merge ticks into global lane `l` stamped `at` (a lane stamped otherwise is stale and is overwritten).
    function _writeLane(State storage s, uint256 l, uint256 at, int24 lo, int24 hi, int24 kT) private {
        (uint32 st, int24 blo, int24 bhi, int24 bk) = _readLane(s, l);
        if (st == uint32(at)) {
            if (lo > blo) lo = blo;
            if (hi < bhi) hi = bhi;
            if (kT > bk) kT = bk;
        }
        _storeLane(s, l, _pack(uint32(at), lo, hi, kT));
    }

    /// @dev Lower the min-k tick of lane `l` if it is stamped `at`.
    function _lowerK(State storage s, uint256 l, uint256 at, int24 kT) private {
        (uint32 st, int24 blo, int24 bhi, int24 bk) = _readLane(s, l);
        if (st != uint32(at) || kT >= bk) return;
        _storeLane(s, l, _pack(st, blo, bhi, kT));
    }

    function _readLane(State storage s, uint256 l) private view returns (uint32, int24, int24, int24) {
        return _unpack((s.lanes[l / 2] >> ((l % 2) * 128)) & type(uint128).max);
    }

    function _storeLane(State storage s, uint256 l, uint256 v) private {
        uint256 shift = (l % 2) * 128;
        uint256 w = s.lanes[l / 2];
        uint256 nw = (w & ~(uint256(type(uint128).max) << shift)) | (v << shift);
        if (nw != w) s.lanes[l / 2] = nw;
    }

    function _floorDiv(int256 a, int256 b) private pure returns (int256 q) {
        q = a / b;
        if (a % b != 0 && a < 0) q -= 1;
    }

    function _ceilDiv(int256 a, int256 b) private pure returns (int256 q) {
        q = a / b;
        if (a % b != 0 && a > 0) q += 1;
    }
}

// File contracts/app/KeelPools.sol

/// @title KeelPools
/// @notice Constant-product pools (X, fUSD) whose reserves are supply shares held in KeelLedger by a pseudo-address
///         per pool (`poolHolder`), so liquidity earns the lenders' interest as well as swap fees; plus Keel's own
///         oracle (OracleLib: TWAP, speed-limited pO, 24-hour and 7-day anchors, depth). ARCHITECTURE 5.5, 8.1, 8.4.
/// @dev Accounting (A5.3 rounding, always against the actor):
///      - Swap, input side: the account pays ceil(toPool / v) shares to the pool and the protocol fee through
///        KeelLedger.toReserve (shares burned rounded up), so it pays at least ceil(amountIn / v) shares. toPool =
///        amountIn - floor(amountIn * protocolFeeBps / BPS) enters the curve; the output uses the input net of the
///        whole fee, inEff = floor(amountIn * (BPS - feeBps) / BPS): out = floor(rOut * inEff / (rIn + inEff)). The
///        account receives floor(out / v) shares; `amountOut` is the value of those shares (rounded down), which is
///        what the minimum and the fill rule are checked against. No token moves (I11).
///      - The curve reserves satisfy x <= v(sigmaX), y <= v(sigmaU) after every step (I5), and x*y never falls on a
///        swap. Pool-owned share counts are tracked here; only this contract moves the pool holder's shares.
///      - LP mint/burn is pro rata on everything the pool owns, after a fold (D43): mint takes ceil(sigma * lp / L)
///        shares of each side and grows the curve by floor(c * lp / L); burn returns floor(sigma * lp / L) and shrinks
///        the curve by ceil(c * lp / L). The first mint (EQ only) burns MIN_LP_BURN units to DEAD.
///      - Share values come from KeelLedger.toAmount(asset, RAY^2), which is exactly I * LF accrued to now; the
///        ledger's formulas are mirrored (mulDiv floor / mulDivUp ceil with RAY^2).
///      Limits figures (coordinator's 2026-11-28 rules, beyond A8.4; see the P20 report): pHi = max(spot, pO, high24,
///      high7d, peak) values X given away; pLo = min(spot, pO, low24, low7d, floor) is reported for X received (peak / floor =
///      highest / lowest pO since listing). Swap anchorLossUsd is fee-inclusive, against the 24 h anchor for EVERYDAY
///      and AGENT and the listing extremes widened by the 24 h ones for STRONG; notionalUsd is the fUSD leg for a buy and max(fUSD out,
///      X in x pHi) for a sell. The everyday fill rule is unchanged (99% of the 24 h anchor output net of the fee).
///      Every mutator refuses while KeelLedger.inTokenCall() (Reentrancy) and pokes the oracle before any trade.
///      Supported ranges: curve reserves <= 2^112 base units; spot real 1e-14 .. 1e20 (Wad 1e4 .. 1e38); a trade or
///      deposit that would leave them reverts OutOfBounds.
contract KeelPools is IKeelPools {
    using OracleLib for OracleLib.State;

    uint256 internal constant RAY2 = KeelConstants.RAY * KeelConstants.RAY;
    uint256 internal constant BPS = KeelConstants.BPS;
    uint256 internal constant E36 = 1e36;
    uint8 internal constant LAUNCH_POOLS = 3;
    bytes32 internal constant HOLDER_TAG = "KEEL/POOL/v1";

    struct Pool {
        uint128 x; // curve reserve of X
        uint128 y; // curve reserve of fUSD
        uint128 lpTotal; // L
        uint8 asset; // X
        bool listed;
        uint128 sharesX; // sigma X (ledger supply shares at poolHolder)
        uint128 sharesU; // sigma U
        OracleLib.State o;
    }

    /// @dev Prices after this block's poke, P36 (real price x 1e36).
    struct Px {
        uint256 s36; // spot (0 on a degenerate curve)
        uint256 pO36;
        uint256 low36; // low24
        uint256 high36; // high24
        uint256 loS; // strong-key buy anchor: min(low24, floor)
        uint256 hiS; // strong-key sell anchor: max(high24, peak)
        uint256 pHi; // max(spot, pO, high24, high7d, peak)
    }

    /// @dev Share values (I * LF) of both sides.
    struct Ilf {
        uint256 x;
        uint256 u;
    }

    /// @dev One swap.
    struct Trade {
        address account;
        uint8 id;
        bool buyX;
        SwapMode mode;
        uint256 amountIn;
        uint256 inEff; // input net of the whole fee: drives the output
        uint256 proto; // protocol part of the fee: burned into the input market's reserve
        Px px;
    }

    /// @notice The 7-day anchor, the trailing minimum depth and the conservative prices of a pool, as of now.
    /// @dev Beyond the frozen OracleView (coordinator's rules): low7dWad / high7dWad = min / max of pO over the
    ///      current and the previous 7 daily buckets plus the current value; kMin7d likewise for k; peakWad /
    ///      floorWad = highest / lowest pO since listing; pHiWad = max(spot, pO, high24, high7d, peak) values X given
    ///      away; pLoWad = min(spot, pO, low24, low7d, floor) values X received.
    struct OracleExt {
        uint256 low7dWad;
        uint256 high7dWad;
        uint256 kMin7d;
        uint256 peakWad;
        uint256 floorWad;
        uint256 pHiWad;
        uint256 pLoWad;
        int256 lnPO; // ln of the speed-limited real price, Wad (the canonical oracle state; exact, for I15 checks)
        uint256 bornAt; // first-liquidity time (0 = none yet)
        uint256 lastTs; // last poke
    }

    /// @notice KeelLedger (immutable).
    IKeelLedger public immutable LEDGER;
    /// @notice KeelParams (immutable).
    IKeelParams public immutable PARAMS;
    /// @notice Deployer: wires once and lists the launch pools, both only before KeelLedger.seal.
    address public immutable deployer;

    /// @notice KeelAccounts (swap, liquidity, moveLP).
    address public accounts;
    /// @notice KeelCredit (liquidation sale, unwind, transferLP); address(0) before M3.
    address public credit;

    uint8 internal _count;
    mapping(uint8 => Pool) internal _pools;
    mapping(uint8 => uint8) internal _poolOfAsset; // asset -> pool id + 1 (0 = none)
    mapping(uint8 => mapping(address => uint256)) internal _lp;

    /// @param ledger_ KeelLedger.
    /// @param params_ KeelParams.
    constructor(address ledger_, address params_) {
        if (ledger_ == address(0) || params_ == address(0)) revert BadDestination();
        LEDGER = IKeelLedger(ledger_);
        PARAMS = IKeelParams(params_);
        deployer = msg.sender;
    }

    // ------------------------------------------------------------------ guards

    function _guard() internal view {
        if (LEDGER.inTokenCall()) revert Reentrancy();
    }

    function _only(address a) internal view {
        if (msg.sender != a || a == address(0)) revert Unauthorized();
    }

    // ------------------------------------------------------------------ deployment

    /// @notice One-time wiring of the calling modules by the deployer. Frozen afterwards.
    /// @custom:authority deployer, once (AlreadyWired afterwards)
    /// @param accounts_ KeelAccounts.
    /// @param credit_ KeelCredit (address(0) in M2 deployments; the KeelCredit-only functions then refuse everyone).
    function wire(address accounts_, address credit_) external {
        if (accounts != address(0) || msg.sender != deployer) revert AlreadyWired(); // wired once: accounts is never zero after
        if (accounts_ == address(0)) revert BadDestination();
        accounts = accounts_;
        credit = credit_;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority deployer, launch pools only (ids 0..2), before KeelLedger.seal (Sealed afterwards, FORMAL_SAFETY C10)
    function listPool(AssetId x) external returns (PoolId p) {
        _guard();
        if (LEDGER.isSealed()) revert Sealed();
        uint8 n = _count;
        if (msg.sender != deployer || n >= LAUNCH_POOLS) revert Unauthorized();
        uint8 a = AssetId.unwrap(x);
        if (n >= KeelConstants.MAX_POOLS || a == KeelConstants.FUSD || _poolOfAsset[a] != 0) revert OutOfBounds();
        LEDGER.assetInfo(x); // UnknownAsset if the market is not listed
        Pool storage P = _pools[n];
        P.asset = a;
        P.listed = true;
        _poolOfAsset[a] = n + 1;
        _count = n + 1;
        p = PoolId.wrap(n);
        emit PoolListed(p, x);
    }

    // ------------------------------------------------------------------ KeelAccounts

    /// @inheritdoc IKeelPools
    /// @dev anchorLossUsd is fee-inclusive: max(0, anchorOutGross - out) with anchorOutGross = amountIn / lowA for a
    ///      buy (valued at lowA) and amountIn * highA for a sell, where (lowA, highA) = (low24, high24) for EVERYDAY /
    ///      AGENT and (min(low24, floor), max(high24, peak)) for STRONG. notionalUsd = amountIn for a buy, max(out,
    ///      amountIn x pHi) rounded up for a sell.
    /// @custom:authority KeelAccounts only (modes EVERYDAY, STRONG, AGENT)
    function swap(address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut, SwapMode mode)
        external
        returns (SwapResult memory r)
    {
        _guard();
        _only(accounts);
        if (mode == SwapMode.LIQUIDATION) revert Unauthorized();
        r = _swap(account, p, buyX, amountIn, minOut, mode);
    }

    /// @inheritdoc IKeelPools
    /// @dev notionalUsd = X leg x pHi + fUSD leg, rounded up. The impermanent-loss figure is returned only by
    ///      {addLiquidityEx}.
    /// @custom:authority KeelAccounts only
    function addLiquidity(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd)
    {
        (lp, amountX, amountU, notionalUsd,) = _addChecked(account, p, maxX, maxU, minLP, mode);
    }

    /// @notice addLiquidity plus the anchor loss of the deposit: the impermanent loss if the price returns to either
    ///         anchor, max over q in {min(low24, floor), max(high24, peak)} (STRONG; {low24, high24} for EVERYDAY)
    ///         of (a*q + b - 2*sqrt(a*b*q)) with a = X in, b = fUSD in, rounded up. Same guards and effects as
    ///         addLiquidity.
    /// @custom:authority KeelAccounts only
    /// @param account the account.
    /// @param p pool.
    /// @param maxX most X.
    /// @param maxU most fUSD.
    /// @param minLP minimum LP units.
    /// @param mode EVERYDAY or STRONG.
    /// @return lp LP units minted (rounded down).
    /// @return amountX X taken (rounded up).
    /// @return amountU fUSD taken (rounded up).
    /// @return notionalUsd X leg x pHi + fUSD leg, rounded up.
    /// @return anchorLossUsd impermanent loss at the farther anchor, rounded up (0 for the first mint).
    function addLiquidityEx(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        external
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd, uint256 anchorLossUsd)
    {
        return _addChecked(account, p, maxX, maxU, minLP, mode);
    }

    /// @inheritdoc IKeelPools
    /// @dev notionalUsd = X leg x pHi, rounded up.
    /// @custom:authority KeelAccounts only
    function removeLiquidity(address account, PoolId p, uint256 lp, uint256 minX, uint256 minU, SwapMode mode)
        external
        returns (uint256 amountX, uint256 amountU, uint256 notionalUsd)
    {
        _guard();
        _only(accounts);
        if (mode != SwapMode.EVERYDAY && mode != SwapMode.STRONG) revert Unauthorized();
        (amountX, amountU, notionalUsd) = _remove(account, PoolId.unwrap(p), lp, mode);
        if (amountX < minX || amountU < minU) revert InsufficientOutput();
        emit LiquidityChanged(account, p, false, lp, amountX, amountU);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelAccounts only
    function moveLP(address from, address to) external {
        _guard();
        _only(accounts);
        if (to == address(0) || to == from) revert BadDestination();
        uint8 n = _count;
        for (uint8 i; i < n; ++i) {
            uint256 u = _lp[i][from];
            if (u == 0) continue;
            _lp[i][from] = 0;
            _lp[i][to] += u;
        }
    }

    // ------------------------------------------------------------------ KeelCredit

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelCredit only
    function liquidationSale(address account, PoolId p, bool sellX, uint256 amountIn, uint256 minOut)
        external
        returns (uint256 amountOut)
    {
        _guard();
        _only(credit);
        amountOut = _swap(account, p, !sellX, amountIn, minOut, SwapMode.LIQUIDATION).amountOut;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelCredit only
    function liquidationUnwind(address account, PoolId p, uint256 lp)
        external
        returns (uint256 amountX, uint256 amountU)
    {
        _guard();
        _only(credit);
        (amountX, amountU,) = _remove(account, PoolId.unwrap(p), lp, SwapMode.LIQUIDATION);
        emit LiquidityChanged(account, p, false, lp, amountX, amountU);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelCredit only
    function transferLP(PoolId p, address from, address to, uint256 lp) external {
        _guard();
        _only(credit);
        uint8 id = PoolId.unwrap(p);
        _listed(id);
        if (to == address(0) || to == from) revert BadDestination();
        uint256 bal = _lp[id][from];
        if (bal < lp) revert InsufficientBalance();
        _lp[id][from] = bal - lp;
        _lp[id][to] += lp;
    }

    // ------------------------------------------------------------------ KeelLedger

    /// @inheritdoc IKeelPools
    /// @custom:authority KeelLedger only
    function onLoss(AssetId asset) external {
        if (msg.sender != address(LEDGER)) revert Unauthorized();
        uint8 a = AssetId.unwrap(asset);
        uint8 n = _count;
        for (uint8 i; i < n; ++i) {
            Pool storage P = _pools[i];
            if (P.lpTotal == 0 || P.x == 0 || P.y == 0 || (a != KeelConstants.FUSD && a != P.asset)) continue;
            P.o.poke(P.x, P.y, block.timestamp);
            _rescale(P, _ilfs(P.asset));
        }
    }

    // ------------------------------------------------------------------ permissionless

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY
    function poke(PoolId p) external {
        _guard();
        Pool storage P = _listed(PoolId.unwrap(p));
        P.o.poke(P.x, P.y, block.timestamp);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY
    function fold(PoolId p) external {
        _guard();
        uint8 id = PoolId.unwrap(p);
        Pool storage P = _live(id);
        P.o.poke(P.x, P.y, block.timestamp);
        _fold(P, id, _ilfs(P.asset));
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function poolCount() external view returns (uint8 n) {
        return _count;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function pool(PoolId p) external view returns (PoolState memory s) {
        Pool storage P = _listed(PoolId.unwrap(p));
        s = PoolState({
            x: AssetId.wrap(P.asset),
            curveX: P.x,
            curveU: P.y,
            lpTotal: P.lpTotal,
            sharesX: P.sharesX,
            sharesU: P.sharesU
        });
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function poolOf(AssetId x) external view returns (PoolId p) {
        uint8 v = _poolOfAsset[AssetId.unwrap(x)];
        if (v == 0) revert NoLiquidity();
        return PoolId.wrap(v - 1);
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function poolHolder(PoolId p) public view returns (address holder) {
        return address(uint160(uint256(keccak256(abi.encode(HOLDER_TAG, address(this), PoolId.unwrap(p))))));
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function oracle(PoolId p) external view returns (OracleView memory o) {
        Pool storage P = _listed(PoolId.unwrap(p));
        (o,) = P.o.view_(P.x, P.y, block.timestamp);
    }

    /// @notice The 7-day anchor (low7d, high7d), the trailing 7-day minimum depth, the all-time peak and floor of pO,
    ///         the conservative prices pHi / pLo, and the canonical ln(pO), as of now (as if poked). Prices are zero
    ///         for a pool without a priced curve (bornAt / lastTs / lnPO then show the stored state).
    /// @custom:authority ANY (view)
    /// @param p pool.
    /// @return e the extended oracle values (Wad prices).
    function oracleExt(PoolId p) external view returns (OracleExt memory e) {
        Pool storage P = _listed(PoolId.unwrap(p));
        e.bornAt = P.o.bornAt;
        e.lastTs = P.o.lastTs;
        e.lnPO = P.o.lnPO;
        if (P.x == 0 || P.y == 0) return e;
        OracleView memory o;
        (o, e.lnPO) = P.o.view_(P.x, P.y, block.timestamp);
        OracleLib.Ext memory x7 = P.o.ext(P.x, P.y, block.timestamp, e.lnPO);
        e.low7dWad = x7.low7dWad;
        e.high7dWad = x7.high7dWad;
        e.kMin7d = x7.kMin7d;
        e.peakWad = x7.peakWad;
        e.floorWad = x7.floorWad;
        uint256 hi = o.spotWad > x7.peakWad ? o.spotWad : x7.peakWad;
        if (o.high24Wad > hi) hi = o.high24Wad;
        if (x7.high7dWad > hi) hi = x7.high7dWad;
        uint256 lo = o.spotWad < x7.floorWad ? o.spotWad : x7.floorWad;
        if (o.low24Wad < lo) lo = o.low24Wad;
        if (x7.low7dWad < lo) lo = x7.low7dWad;
        e.pHiWad = hi;
        e.pLoWad = lo;
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function lpOf(PoolId p, address account) external view returns (uint256 lp) {
        return _lp[PoolId.unwrap(p)][account];
    }

    /// @inheritdoc IKeelPools
    /// @custom:authority ANY (view)
    function quote(PoolId p, bool buyX, uint256 amountIn) external view returns (uint256 amountOut) {
        Pool storage P = _listed(PoolId.unwrap(p));
        if (P.x == 0 || P.y == 0 || amountIn > OracleLib.MAX_RESERVE) return 0;
        uint256 inEff = amountIn * (BPS - _params(PoolId.unwrap(p)).feeBps) / BPS;
        (uint256 rIn, uint256 rOut) = buyX ? (uint256(P.y), uint256(P.x)) : (uint256(P.x), uint256(P.y));
        return FixedPointMath.mulDiv(rOut, inEff, rIn + inEff);
    }

    // ================================================================== internals: swap

    function _swap(address account, PoolId p, bool buyX, uint256 amountIn, uint256 minOut, SwapMode mode)
        internal
        returns (SwapResult memory r)
    {
        Trade memory t = _prepare(account, PoolId.unwrap(p), buyX, amountIn, mode);
        r.amountOut = _settle(_pools[t.id], t);
        if (mode != SwapMode.LIQUIDATION) _anchor(t, r);
        if (r.amountOut < minOut) revert InsufficientOutput();
        emit Swapped(account, p, buyX, amountIn, r.amountOut, mode, r.anchorLossUsd);
    }

    /// @dev Poke, then the pre-trade guards of `mode` (A8.4): EVERYDAY and AGENT need a warm pool, the spot within
    ///      E_BAND of pO and amountIn <= 2% of the input reserve; STRONG needs
    ///      amountIn <= 10% of the input reserve; LIQUIDATION has no pre-trade guard.
    function _prepare(address account, uint8 id, bool buyX, uint256 amountIn, SwapMode mode)
        internal
        returns (Trade memory t)
    {
        Pool storage P = _live(id);
        if (amountIn == 0 || amountIn > OracleLib.MAX_RESERVE) revert BadAmount();
        if (account == address(0)) revert BadDestination();
        P.o.poke(P.x, P.y, block.timestamp);
        PoolParams memory pp = _params(id);
        t.account = account;
        t.id = id;
        t.buyX = buyX;
        t.mode = mode;
        t.amountIn = amountIn;
        t.inEff = amountIn * (BPS - pp.feeBps) / BPS;
        t.proto = amountIn * pp.protocolFeeBps / BPS;
        t.px = _px(P);
        uint256 rIn = buyX ? P.y : P.x;
        if (mode == SwapMode.EVERYDAY || mode == SwapMode.AGENT) {
            _warm(P);
            _inBand(t.px.s36, t.px.pO36);
            if (amountIn * BPS > rIn * KeelConstants.E_MAX_DEPTH_BPS) revert TooDeep();
        } else if (mode == SwapMode.STRONG) {
            if (amountIn * BPS > rIn * KeelConstants.Q_MAX_DEPTH_BPS) revert TooDeep();
        }
    }

    /// @dev Fill rule (EVERYDAY / AGENT, unchanged from A8.4): out >= 99% of the 24 h anchor output net of the fee
    ///      (buy: inEff / low24; sell: inEff * high24). Counted figures (fee-inclusive), against (lowA, highA) =
    ///      (low24, high24) for EVERYDAY / AGENT and (min(low24, floor), max(high24, peak)) for STRONG (the listing
    ///      extremes: a manipulation already held longer than any window cannot hide a strong-key loss):
    ///      buy : gross = amountIn / lowA (X); loss = (gross - out) x lowA, up; notional = amountIn (the fUSD leg: a
    ///            buy loses at most what it pays).
    ///      sell: gross = amountIn * highA; loss = gross - out; notional = max(out, amountIn x pHi), up.
    function _anchor(Trade memory t, SwapResult memory r) internal pure {
        Px memory q = t.px;
        uint256 out = r.amountOut;
        uint256 fillAnchor;
        bool strong = t.mode == SwapMode.STRONG;
        if (t.buyX) {
            fillAnchor = FixedPointMath.mulDiv(t.inEff, E36, q.low36);
            uint256 lo = strong ? q.loS : q.low36;
            uint256 gross = FixedPointMath.mulDiv(t.amountIn, E36, lo);
            if (gross > out) r.anchorLossUsd = FixedPointMath.mulDivUp(gross - out, lo, E36);
            r.notionalUsd = t.amountIn;
        } else {
            fillAnchor = FixedPointMath.mulDiv(t.inEff, q.high36, E36);
            uint256 hi = strong ? q.hiS : q.high36;
            uint256 gross = FixedPointMath.mulDiv(t.amountIn, hi, E36);
            if (gross > out) r.anchorLossUsd = gross - out;
            uint256 xv = FixedPointMath.mulDivUp(t.amountIn, q.pHi, E36);
            r.notionalUsd = xv > out ? xv : out;
        }
        if ((t.mode == SwapMode.EVERYDAY || t.mode == SwapMode.AGENT) && out * BPS < fillAnchor * KeelConstants.E_FILL_BPS) {
            revert PriceProtection();
        }
    }

    /// @dev Move the shares and update the curve. Returns the value credited to the account (rounded down).
    function _settle(Pool storage P, Trade memory t) internal returns (uint256 amountOut) {
        address holder = poolHolder(PoolId.wrap(t.id));
        (AssetId aIn, AssetId aOut) =
            t.buyX ? (AssetId.wrap(KeelConstants.FUSD), AssetId.wrap(P.asset)) : (AssetId.wrap(P.asset), AssetId.wrap(KeelConstants.FUSD));
        uint256 ilfOut = LEDGER.toAmount(aOut, RAY2);
        uint256 toPool = t.amountIn - t.proto;
        uint256 rIn = t.buyX ? P.y : P.x;
        uint256 rOut = t.buyX ? P.x : P.y;
        uint256 dOut = FixedPointMath.mulDiv(rOut, t.inEff, rIn + t.inEff); // < rOut
        uint256 sIn = FixedPointMath.mulDivUp(toPool, RAY2, LEDGER.toAmount(aIn, RAY2)); // debit: up
        uint256 sOut = FixedPointMath.mulDiv(dOut, RAY2, ilfOut); // credit: down
        LEDGER.moveShares(aIn, t.account, holder, sIn);
        if (t.proto != 0) LEDGER.toReserve(aIn, t.account, t.proto);
        if (sOut != 0) LEDGER.moveShares(aOut, holder, t.account, sOut);
        amountOut = FixedPointMath.mulDiv(sOut, ilfOut, RAY2);
        if (t.buyX) {
            _setCurve(P, rOut - dOut, rIn + toPool);
            P.sharesU = uint128(uint256(P.sharesU) + sIn);
            P.sharesX = uint128(uint256(P.sharesX) - sOut);
        } else {
            _setCurve(P, rIn + toPool, rOut - dOut);
            P.sharesX = uint128(uint256(P.sharesX) + sIn);
            P.sharesU = uint128(uint256(P.sharesU) - sOut);
        }
    }

    // ================================================================== internals: liquidity

    function _addChecked(address account, PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, SwapMode mode)
        internal
        returns (uint256 lp, uint256 amountX, uint256 amountU, uint256 notionalUsd, uint256 anchorLossUsd)
    {
        _guard();
        _only(accounts);
        if (mode != SwapMode.EVERYDAY && mode != SwapMode.STRONG) revert Unauthorized();
        if (account == address(0)) revert BadDestination();
        AddOut memory a = _add(account, PoolId.unwrap(p), maxX, maxU, mode);
        if (a.lp < minLP) revert InsufficientOutput();
        emit LiquidityChanged(account, p, true, a.lp, a.amountX, a.amountU);
        return (a.lp, a.amountX, a.amountU, a.notionalUsd, a.anchorLossUsd);
    }

    struct AddOut {
        uint256 lp;
        uint256 amountX;
        uint256 amountU;
        uint256 notionalUsd;
        uint256 anchorLossUsd;
    }

    function _add(address account, uint8 id, uint256 maxX, uint256 maxU, SwapMode mode)
        internal
        returns (AddOut memory a)
    {
        Pool storage P = _listed(id);
        Ilf memory f = _ilfs(P.asset);
        if (P.lpTotal == 0) {
            if (mode != SwapMode.STRONG) revert PriceProtection(); // no price exists to guard an everyday add
            a.lp = _firstMint(P, id, account, maxX, maxU, f);
            (a.amountX, a.amountU) = (maxX, maxU);
        } else {
            if (P.x == 0 || P.y == 0) revert NoLiquidity();
            P.o.poke(P.x, P.y, block.timestamp);
            _fold(P, id, f);
            Px memory q = _lpGuard(P, mode, true);
            (a.lp, a.amountX, a.amountU) = _mint(P, id, account, maxX, maxU, f);
            a.notionalUsd = FixedPointMath.mulDivUp(a.amountX, q.pHi, E36) + a.amountU;
            a.anchorLossUsd = _ilAtAnchors(a.amountX, a.amountU, q, mode == SwapMode.STRONG);
        }
    }

    function _firstMint(Pool storage P, uint8 id, address account, uint256 maxX, uint256 maxU, Ilf memory f)
        internal
        returns (uint256 lp)
    {
        if (maxX == 0 || maxU == 0) revert BadAmount();
        if (maxX > OracleLib.MAX_RESERVE || maxU > OracleLib.MAX_RESERVE) revert OutOfBounds();
        uint256 total = FixedPointMath.sqrt(maxX * maxU);
        if (total <= KeelConstants.MIN_LP_BURN) revert BadAmount();
        uint256 sX = FixedPointMath.mulDivUp(maxX, RAY2, f.x); // taken: up, so the curve (maxX, maxU) is covered (I5)
        uint256 sU = FixedPointMath.mulDivUp(maxU, RAY2, f.u);
        _take(P, id, account, sX, sU);
        _setCurve(P, maxX, maxU);
        P.sharesX = uint128(sX);
        P.sharesU = uint128(sU);
        P.lpTotal = uint128(total);
        lp = total - KeelConstants.MIN_LP_BURN;
        _lp[id][KeelConstants.DEAD] += KeelConstants.MIN_LP_BURN;
        _lp[id][account] += lp;
        P.o.init(maxX, maxU, block.timestamp);
    }

    /// @dev Move LP deposit shares from the account to the pool holder.
    function _take(Pool storage P, uint8 id, address account, uint256 sX, uint256 sU) internal {
        address holder = poolHolder(PoolId.wrap(id));
        LEDGER.moveShares(AssetId.wrap(P.asset), account, holder, sX);
        LEDGER.moveShares(AssetId.wrap(KeelConstants.FUSD), account, holder, sU);
    }

    function _mint(Pool storage P, uint8 id, address account, uint256 maxX, uint256 maxU, Ilf memory f)
        internal
        returns (uint256 lp, uint256 amountX, uint256 amountU)
    {
        uint256 L = P.lpTotal;
        lp = _lpFor(P, maxX, maxU, f);
        uint256 sX = FixedPointMath.mulDivUp(P.sharesX, lp, L); // taken: up
        uint256 sU = FixedPointMath.mulDivUp(P.sharesU, lp, L);
        _take(P, id, account, sX, sU);
        amountX = FixedPointMath.mulDivUp(sX, f.x, RAY2);
        amountU = FixedPointMath.mulDivUp(sU, f.u, RAY2);
        _setCurve(P, P.x + FixedPointMath.mulDiv(P.x, lp, L), P.y + FixedPointMath.mulDiv(P.y, lp, L)); // curve grows: down
        P.sharesX = uint128(uint256(P.sharesX) + sX);
        P.sharesU = uint128(uint256(P.sharesU) + sU);
        P.lpTotal = uint128(L + lp);
        _lp[id][account] += lp;
    }

    /// @dev Units a deposit of at most (maxX, maxU) buys: min over sides of floor(floor(max / v) * L / sigma), so
    ///      the shares taken, ceil(sigma * lp / L), never exceed floor(max / v) and their value never exceeds max.
    function _lpFor(Pool storage P, uint256 maxX, uint256 maxU, Ilf memory f) internal view returns (uint256 lp) {
        uint256 L = P.lpTotal;
        uint256 sigX = P.sharesX;
        uint256 sigU = P.sharesU;
        if (sigX == 0 || sigU == 0) revert NoLiquidity();
        uint256 lx = FixedPointMath.mulDiv(FixedPointMath.mulDiv(maxX, RAY2, f.x), L, sigX);
        uint256 lu = FixedPointMath.mulDiv(FixedPointMath.mulDiv(maxU, RAY2, f.u), L, sigU);
        lp = lx < lu ? lx : lu;
        if (lp == 0) revert BadAmount();
    }

    /// @dev Remove (EVERYDAY / STRONG from KeelAccounts; LIQUIDATION = KeelCredit's unwind, no price rule).
    function _remove(address account, uint8 id, uint256 lp, SwapMode mode)
        internal
        returns (uint256 amountX, uint256 amountU, uint256 notionalUsd)
    {
        Pool storage P = _withLp(id);
        Ilf memory f = _ilfs(P.asset);
        P.o.poke(P.x, P.y, block.timestamp);
        _fold(P, id, f);
        Px memory q = _lpGuard(P, mode, false);
        (uint256 sX, uint256 sU) = _burnUnits(P, id, account, lp);
        _give(P, id, account, sX, sU);
        amountX = FixedPointMath.mulDiv(sX, f.x, RAY2);
        amountU = FixedPointMath.mulDiv(sU, f.u, RAY2);
        notionalUsd = FixedPointMath.mulDivUp(amountX, q.pHi, E36);
    }

    /// @dev Move LP withdrawal shares from the pool holder to the account.
    function _give(Pool storage P, uint8 id, address account, uint256 sX, uint256 sU) internal {
        address holder = poolHolder(PoolId.wrap(id));
        if (sX != 0) LEDGER.moveShares(AssetId.wrap(P.asset), holder, account, sX);
        if (sU != 0) LEDGER.moveShares(AssetId.wrap(KeelConstants.FUSD), holder, account, sU);
    }

    /// @dev Burn `lp` units of `account`: returns floor(sigma * lp / L) shares of each side and shrinks the curve by
    ///      ceil(c * lp / L) (A5.5), then records the lower depth in the buckets.
    function _burnUnits(Pool storage P, uint8 id, address account, uint256 lp) internal returns (uint256 sX, uint256 sU) {
        if (lp == 0) revert BadAmount();
        uint256 bal = _lp[id][account];
        if (bal < lp) revert InsufficientBalance();
        uint256 L = P.lpTotal; // > lp, since DEAD's units are never burned
        sX = FixedPointMath.mulDiv(P.sharesX, lp, L); // returned: down
        sU = FixedPointMath.mulDiv(P.sharesU, lp, L);
        _lp[id][account] = bal - lp;
        P.lpTotal = uint128(L - lp);
        P.sharesX = uint128(uint256(P.sharesX) - sX);
        P.sharesU = uint128(uint256(P.sharesU) - sU);
        uint256 nx = P.x - FixedPointMath.mulDivUp(P.x, lp, L); // curve shrinks: up
        uint256 ny = P.y - FixedPointMath.mulDivUp(P.y, lp, L);
        P.x = uint128(nx);
        P.y = uint128(ny);
        P.o.noteK(nx, ny, block.timestamp);
    }

    /// @dev Fold interest surplus into the curve at the curve's own price (A5.5): fx = min(sX, sU * x / y), fu =
    ///      fx * y / x, both rounded down, so the price never rises and falls by less than one unit of y.
    function _fold(Pool storage P, uint8 id, Ilf memory f) internal {
        uint256 x = P.x;
        uint256 y = P.y;
        if (x == 0 || y == 0) return;
        uint256 vX = FixedPointMath.mulDiv(P.sharesX, f.x, RAY2);
        uint256 vU = FixedPointMath.mulDiv(P.sharesU, f.u, RAY2);
        if (vX <= x || vU <= y) return;
        uint256 fx = vX - x;
        uint256 cap = FixedPointMath.mulDiv(vU - y, x, y);
        if (cap < fx) fx = cap;
        uint256 fu = FixedPointMath.mulDiv(fx, y, x);
        if (fx == 0 || fu == 0) return;
        if (x + fx > OracleLib.MAX_RESERVE || y + fu > OracleLib.MAX_RESERVE) return; // stays as unfolded surplus
        P.x = uint128(x + fx);
        P.y = uint128(y + fu);
        emit Folded(PoolId.wrap(id), fx, fu);
    }

    /// @dev After a loss: scale x and y by min(v(sigmaX) / x, v(sigmaU) / y) if either exceeds its owned value
    ///      (price kept up to one unit of rounding; I5 restored), then record the lower depth.
    function _rescale(Pool storage P, Ilf memory f) internal {
        uint256 x = P.x;
        uint256 y = P.y;
        uint256 vX = FixedPointMath.mulDiv(P.sharesX, f.x, RAY2);
        uint256 vU = FixedPointMath.mulDiv(P.sharesU, f.u, RAY2);
        if (x <= vX && y <= vU) return;
        uint256 nx;
        uint256 ny;
        if (vX * y <= vU * x) {
            // (values and curve reserves are <= 2^112, so the products fit)
            nx = vX;
            ny = FixedPointMath.mulDiv(y, vX, x);
        } else {
            ny = vU;
            nx = FixedPointMath.mulDiv(x, vU, y);
        }
        P.x = uint128(nx);
        P.y = uint128(ny);
        P.o.noteK(nx, ny, block.timestamp);
    }

    // ================================================================== internals: guards and helpers

    function _listed(uint8 id) internal view returns (Pool storage P) {
        P = _pools[id];
        if (!P.listed) revert NoLiquidity();
    }

    function _withLp(uint8 id) internal view returns (Pool storage P) {
        P = _listed(id);
        if (P.lpTotal == 0) revert NoLiquidity();
    }

    function _live(uint8 id) internal view returns (Pool storage P) {
        P = _withLp(id);
        if (P.x == 0 || P.y == 0) revert NoLiquidity();
    }

    function _params(uint8 id) internal view returns (PoolParams memory pp) {
        pp = PARAMS.poolParams(PoolId.wrap(id));
        // KeelParams' fixed pool values (fee 30 Bps, protocol share 5 Bps) keep inEff and toPool positive
    }

    function _ilfs(uint8 asset) internal view returns (Ilf memory f) {
        f.x = LEDGER.toAmount(AssetId.wrap(asset), RAY2);
        f.u = LEDGER.toAmount(AssetId.wrap(KeelConstants.FUSD), RAY2);
    }

    /// @dev Prices after this block's poke (spot 0 on a degenerate curve).
    function _px(Pool storage P) internal view returns (Px memory q) {
        if (P.x != 0 && P.y != 0) q.s36 = FixedPointMath.mulDiv(P.y, E36, P.x);
        OracleLib.Anchors memory a = P.o.anchors();
        (q.pO36, q.low36, q.high36) = (a.pO36, a.low36, a.high36);
        // strong-key anchors: the listing extremes widened by the 24 h ones (the 24 h values carry the 1-tick widening)
        q.loS = a.floor < a.low36 ? a.floor : a.low36;
        q.hiS = a.peak > a.high36 ? a.peak : a.high36;
        uint256 hi = q.s36 > q.hiS ? q.s36 : q.hiS;
        if (a.high7 > hi) hi = a.high7;
        q.pHi = hi;
    }

    /// @dev Liquidity price rules (after this block's poke and fold). Add (E and EQ, D14): spot within E_BAND of pO
    ///      and within [low24, high24] widened by 1%; E also needs the pool warm. Remove: E
    ///      needs the pool warm and spot within the widened [low24, high24]; EQ and KeelCredit's unwind have no price
    ///      rule and work even on a degenerate curve.
    function _lpGuard(Pool storage P, SwapMode mode, bool add) internal view returns (Px memory q) {
        q = _px(P);
        bool everyday = mode == SwapMode.EVERYDAY;
        if (!add && !everyday) return q;
        if (q.s36 == 0) revert NoLiquidity();
        if (everyday) _warm(P);
        if (add) _inBand(q.s36, q.pO36);
        if (q.s36 * BPS < q.low36 * (BPS - KeelConstants.E_LP_BAND_BPS) || q.s36 * BPS > q.high36 * (BPS + KeelConstants.E_LP_BAND_BPS)) {
            revert PriceProtection();
        }
    }

    /// @dev Impermanent loss of a deposit (a X, b fUSD) if the price returns to q: a*q + b - 2*sqrt(a*b*q) =
    ///      (sqrt(a*q) - sqrt(b))^2, maximised over q in {low24, high24} (EVERYDAY) or {min(low24, floor),
    ///      max(high24, peak)} (STRONG, the listing extremes). Rounded up: with u = sqrt(a*q) in [floor sqrt(floor(a*q)),
    ///      ceil sqrt(ceil(a*q))] and v = sqrt(b) likewise, |u - v| is at most the larger of the two cross
    ///      differences, which is then squared.
    function _ilAtAnchors(uint256 a, uint256 b, Px memory q, bool strong) internal pure returns (uint256) {
        uint256 lo = strong ? q.loS : q.low36;
        uint256 hi = strong ? q.hiS : q.high36;
        uint256 l1 = _ilAt(a, b, lo);
        uint256 l2 = _ilAt(a, b, hi);
        return l1 > l2 ? l1 : l2;
    }

    function _ilAt(uint256 a, uint256 b, uint256 q36) internal pure returns (uint256) {
        uint256 uLo = FixedPointMath.sqrt(FixedPointMath.mulDiv(a, q36, E36));
        uint256 uHi = _sqrtUp(FixedPointMath.mulDivUp(a, q36, E36));
        uint256 vLo = FixedPointMath.sqrt(b);
        uint256 vHi = _sqrtUp(b);
        uint256 d1 = uHi > vLo ? uHi - vLo : 0;
        uint256 d2 = vHi > uLo ? vHi - uLo : 0;
        uint256 d = d1 > d2 ? d1 : d2;
        return d * d;
    }

    function _sqrtUp(uint256 v) internal pure returns (uint256 r) {
        r = FixedPointMath.sqrt(v);
        if (r * r < v) r += 1;
    }

    function _warm(Pool storage P) internal view {
        if (block.timestamp < uint256(P.o.bornAt) + KeelConstants.TWAP_WINDOW) revert PriceProtection();
    }

    /// @dev |spot - pO| <= 0.5% of pO.
    function _inBand(uint256 s36, uint256 pO36) internal pure {
        uint256 d = s36 > pO36 ? s36 - pO36 : pO36 - s36;
        if (d * BPS > pO36 * KeelConstants.E_BAND_BPS) revert PriceProtection();
    }

    /// @dev Write the curve, enforcing the supported ranges (reserves <= 2^112, spot real 1e-14 .. 1e20).
    function _setCurve(Pool storage P, uint256 x, uint256 y) internal {
        if (x == 0 || y == 0 || x > OracleLib.MAX_RESERVE || y > OracleLib.MAX_RESERVE) revert OutOfBounds();
        uint256 s36 = FixedPointMath.mulDiv(y, E36, x);
        if (s36 < OracleLib.MIN_P36 || s36 > OracleLib.MAX_P36) revert OutOfBounds();
        P.x = uint128(x);
        P.y = uint128(y);
    }
}

// File contracts/app/lib/ClearText.sol

/// @title ClearText
/// @notice Builder for the human-readable ASCII text every Keel strong-key signature covers (ARCHITECTURE 7.3).
///         The JavaScript mirror is sdk/keel/cleartext.js; both must produce identical bytes (test
///         cleartext.parity_10000_random).
/// @dev Grammar (frozen): ASCII 0x20-0x7E only, lines separated by LF (0x0A), no trailing LF, at most
///      MAX_TEXT_BYTES bytes. Every writer here emits only printable ASCII; the one input that is not a constant of
///      the renderer, an asset symbol, is checked by {putSymbol}. Line 1 "KEEL v1 <TAG>", line 2
///      "Chain <id> (<name>)", line 3 "App <EIP-55>", line 4 "Account <EIP-55>", then fields, then "Nonce <n>" and
///      "Valid until block <b>" (written by {finish}).
///      Memory: {empty} allocates one buffer of CAP + 32 bytes and every writer checks CAP before writing, so no
///      write leaves the allocation. A single write is at most 512 bytes (the longest is an amount with 255 decimals:
///      78 + 1 + 255 = 334 bytes), so "len + n > CAP" can only happen once the text is already longer than
///      MAX_TEXT_BYTES: the library reverts {TextTooLong} exactly when the finished text would exceed
///      MAX_TEXT_BYTES, which is what the JS mirror checks.
library ClearText {
    /// @dev Longest text (bytes) a signature may cover (KeelConstants.MAX_TEXT_BYTES).
    uint256 internal constant MAX_TEXT_BYTES = 1_024;
    /// @dev Scratch capacity of the buffer (MAX_TEXT_BYTES + the longest single write, rounded up).
    uint256 internal constant CAP = 1_536;
    /// @dev Longest asset symbol accepted.
    uint256 internal constant MAX_SYMBOL_BYTES = 32;

    /// @notice The rendered text would be longer than MAX_TEXT_BYTES.
    error TextTooLong();
    /// @notice An asset symbol is empty, longer than MAX_SYMBOL_BYTES, or contains a byte outside 0x21-0x7E.
    error BadSymbol();

    /// @notice A text under construction: `buf` has CAP + 32 bytes of memory, `len` bytes are written.
    struct Text {
        bytes buf;
        uint256 len;
    }

    // ------------------------------------------------------------------ framing

    /// @notice A new empty text (no header). Use {begin} for a signing text.
    /// @return t the empty text.
    function empty() internal pure returns (Text memory t) {
        t.buf = new bytes(CAP + 32);
    }

    /// @notice A new signing text with lines 1-4 written.
    /// @param tag the action tag (ASCII, from the renderer's constants).
    /// @param chainId 9800 or 31337; anything else reverts WrongChain.
    /// @param app the verifying contract.
    /// @param account the account the action is for.
    /// @return t the text.
    function begin(string memory tag, uint256 chainId, address app, address account) internal pure returns (Text memory t) {
        t = empty();
        putW(t, "KEEL v1 ", 8);
        put(t, bytes(tag));
        // "Chain <id> (<name>)" as one constant word per chain (the same bytes chainName composes)
        if (chainId == 9800) lineW(t, "Chain 9800 (QoreChain Diana)", 28);
        else if (chainId == 31337) lineW(t, "Chain 31337 (Local test chain)", 30);
        else revert WrongChain();
        lineW(t, "App ", 4);
        putAddr(t, app);
        lineW(t, "Account ", 8);
        putAddr(t, account);
    }

    /// @notice Write the last two lines ("Nonce <n>", "Valid until block <b>"), check the length and return the bytes.
    /// @param t the text.
    /// @param nonce the bitmap nonce.
    /// @param deadlineBlock the last block in which the signature is valid.
    /// @return out the finished text.
    function finish(Text memory t, uint256 nonce, uint64 deadlineBlock) internal pure returns (bytes memory out) {
        lineW(t, "Nonce ", 6);
        putUint(t, nonce);
        lineW(t, "Valid until block ", 18);
        putUint(t, deadlineBlock);
        return seal(t);
    }

    /// @notice Check the length and return the bytes written so far (no footer).
    /// @param t the text.
    /// @return out the bytes.
    function seal(Text memory t) internal pure returns (bytes memory out) {
        uint256 n = t.len;
        if (n > MAX_TEXT_BYTES) revert TextTooLong();
        out = t.buf;
        assembly ("memory-safe") {
            mstore(add(add(out, 32), n), 0) // clean the word after the end (inside the allocation)
            mstore(out, n)
        }
    }

    /// @notice Printed chain name: "QoreChain Diana" (9800) or "Local test chain" (31337, DECISIONS D6).
    /// @param chainId the chain id.
    /// @return name the name; reverts WrongChain for any other id.
    function chainName(uint256 chainId) internal pure returns (string memory name) {
        if (chainId == 9800) return "QoreChain Diana";
        if (chainId == 31337) return "Local test chain";
        revert WrongChain();
    }

    // ------------------------------------------------------------------ writers

    /// @notice Start a new line: write LF, then `label` (labels carry their own trailing space).
    /// @param t the text.
    /// @param label constant ASCII label.
    function line(Text memory t, bytes memory label) internal pure {
        _reserve(t, 1);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            mstore8(add(add(mload(t), 32), l), 10)
            mstore(add(t, 32), add(l, 1))
        }
        put(t, label);
    }

    /// @notice Append raw bytes. Callers pass only constant printable ASCII (symbols go through {putSymbol}).
    /// @param t the text.
    /// @param s the bytes.
    function put(Text memory t, bytes memory s) internal pure {
        uint256 n = s.length;
        _reserve(t, n);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let dst := add(add(mload(t), 32), l)
            let src := add(s, 32)
            for { let i := 0 } lt(i, n) { i := add(i, 32) } { mstore(add(dst, i), mload(add(src, i))) }
            mstore(add(t, 32), add(l, n))
        }
    }

    /// @notice Append the first `n` bytes of a constant word (a label of at most 32 bytes; cheaper than {put}).
    /// @param t the text.
    /// @param w the label, left-aligned (a string literal converted to bytes32).
    /// @param n its length (1-32).
    function putW(Text memory t, bytes32 w, uint256 n) internal pure {
        _reserve(t, n);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            mstore(add(add(mload(t), 32), l), w)
            mstore(add(t, 32), add(l, n))
        }
    }

    /// @notice Start a new line with a constant label of at most 32 bytes: LF, then the first `n` bytes of `w`.
    /// @param t the text.
    /// @param w the label, left-aligned.
    /// @param n its length (1-32).
    function lineW(Text memory t, bytes32 w, uint256 n) internal pure {
        _reserve(t, n + 1);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let p := add(add(mload(t), 32), l)
            mstore8(p, 10)
            mstore(add(p, 1), w)
            mstore(add(t, 32), add(l, add(n, 1)))
        }
    }

    /// @notice Append an unsigned integer in decimal (no separators, no leading zeros, "0" for zero).
    /// @param t the text.
    /// @param v the value.
    function putUint(Text memory t, uint256 v) internal pure {
        uint256 d = _digits(v);
        _reserve(t, d);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let p := add(add(add(mload(t), 32), l), d)
            for {} 1 {} {
                p := sub(p, 1)
                mstore8(p, add(48, mod(v, 10)))
                v := div(v, 10)
                if iszero(v) { break }
            }
            mstore(add(t, 32), add(l, d))
        }
    }

    /// @notice Append an amount: integer part, ".", fraction with trailing zeros trimmed but at least two digits,
    ///         one space, the symbol. Every significant digit is printed; nothing is rounded.
    /// @param t the text.
    /// @param v amount in base units.
    /// @param decimals token decimals (0-255).
    /// @param symbol asset symbol (checked by {putSymbol}).
    function putAmount(Text memory t, uint256 v, uint8 decimals, string memory symbol) internal pure {
        uint256 dec = decimals;
        uint256 d = _digits(v);
        uint256 intLen = d > dec ? d - dec : 1;
        uint256 fLen = dec < 2 ? 2 : dec;
        _reserve(t, intLen + 1 + fLen);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let base := add(add(mload(t), 32), l)
            let fracStart := add(base, add(intLen, 1))
            // fraction digits, least significant first
            for { let q := add(fracStart, dec) } gt(q, fracStart) {} {
                q := sub(q, 1)
                mstore8(q, add(48, mod(v, 10)))
                v := div(v, 10)
            }
            // integer digits (at least one: "0" when v < 10**dec)
            let p := add(base, intLen)
            for {} 1 {} {
                p := sub(p, 1)
                mstore8(p, add(48, mod(v, 10)))
                v := div(v, 10)
                if iszero(v) { break }
            }
            mstore8(add(base, intLen), 46) // "."
            for { let k := dec } lt(k, 2) { k := add(k, 1) } { mstore8(add(fracStart, k), 48) }
            // trim trailing zeros, keep at least two fraction digits
            let f := fLen
            for {} gt(f, 2) {} {
                if iszero(eq(byte(0, mload(add(fracStart, sub(f, 1)))), 48)) { break }
                f := sub(f, 1)
            }
            mstore(add(t, 32), add(l, add(add(intLen, 1), f)))
        }
        putW(t, " ", 1);
        putSymbol(t, symbol);
    }

    /// @notice Append an asset symbol after checking it: 1-32 bytes, each in 0x21-0x7E (no space, no LF, no
    ///         non-ASCII), so a listed symbol can never forge a line or a field.
    /// @param t the text.
    /// @param symbol the symbol.
    function putSymbol(Text memory t, string memory symbol) internal pure {
        uint256 n = bytes(symbol).length;
        if (n == 0 || n > MAX_SYMBOL_BYTES) revert BadSymbol();
        bytes32 w;
        bool bad;
        assembly ("memory-safe") {
            w := mload(add(symbol, 32))
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                let c := byte(i, w)
                bad := or(bad, or(lt(c, 0x21), gt(c, 0x7e)))
            }
        }
        if (bad) revert BadSymbol();
        putW(t, w, n);
    }

    /// @notice Append an address as "0x" + 40 hex digits in EIP-55 mixed case.
    /// @param t the text.
    /// @param a the address.
    function putAddr(Text memory t, address a) internal pure {
        _reserve(t, 42);
        assembly ("memory-safe") {
            let fmp := mload(0x40)
            let l := mload(add(t, 32))
            let p := add(add(mload(t), 32), l)
            mstore8(p, 48) // "0"
            mstore8(add(p, 1), 120) // "x"
            let o := add(p, 2)
            _hex(o, shl(96, a), 20)
            // EIP-55, after Solady LibString.toHexStringChecksummed (MIT): a letter (bit 0x40 set) whose nibble of
            // keccak256(lowercase hex) is >= 8 is upper-cased (bit 0x20 cleared). Scratch 0x00-0x45 holds one
            // marker byte (0x40) per character; the bytes written over 0x40-0x45 are the free memory pointer's
            // zero high bytes, and the pointer is restored anyway.
            let mask := shl(6, div(not(0), 255))
            let hashed := and(keccak256(o, 40), mul(34, mask))
            let m := shl(240, 136)
            for { let i := 0 } 1 {} {
                mstore(add(i, i), mul(m, byte(i, hashed)))
                i := add(i, 1)
                if eq(i, 20) { break }
            }
            mstore(o, xor(mload(o), shr(1, and(mload(0x00), and(mload(o), mask)))))
            let o2 := add(o, 0x20)
            mstore(o2, xor(mload(o2), shr(1, and(mload(0x20), and(mload(o2), mask)))))
            mstore(0x40, fmp)
            mstore(add(t, 32), add(l, 42))

            // lowercase hex of the first n bytes of the left-aligned word v, written at dst (2n characters)
            function _hex(dst, v, n) {
                mstore(0x0f, 0x30313233343536373839616263646566) // "0123456789abcdef" at 0x1f-0x2e
                for { let i := 0 } 1 {} {
                    let q := add(dst, add(i, i))
                    let b := byte(i, v)
                    mstore8(add(q, 1), mload(and(b, 15)))
                    mstore8(q, mload(shr(4, b)))
                    i := add(i, 1)
                    if eq(i, n) { break }
                }
            }
        }
    }

    /// @notice Append "none" for address(0), else the EIP-55 address.
    /// @param t the text.
    /// @param a the address.
    function putAddrOrNone(Text memory t, address a) internal pure {
        if (a == address(0)) putW(t, "none", 4);
        else putAddr(t, a);
    }

    /// @notice Append a 32-byte value as "0x" + 64 lowercase hex digits.
    /// @param t the text.
    /// @param v the value.
    function putHash(Text memory t, bytes32 v) internal pure {
        _reserve(t, 66);
        assembly ("memory-safe") {
            let l := mload(add(t, 32))
            let p := add(add(mload(t), 32), l)
            mstore8(p, 48)
            mstore8(add(p, 1), 120)
            let h := add(p, 2)
            mstore(0x0f, 0x30313233343536373839616263646566) // "0123456789abcdef" at 0x1f-0x2e (scratch)
            for { let i := 0 } 1 {} {
                let q := add(h, add(i, i))
                let b := byte(i, v)
                mstore8(add(q, 1), mload(and(b, 15)))
                mstore8(q, mload(shr(4, b)))
                i := add(i, 1)
                if eq(i, 32) { break }
            }
            mstore(add(t, 32), add(l, 66))
        }
    }

    /// @notice Append "none" for bytes32(0), else the hash.
    /// @param t the text.
    /// @param v the value.
    function putHashOrNone(Text memory t, bytes32 v) internal pure {
        if (v == bytes32(0)) putW(t, "none", 4);
        else putHash(t, v);
    }

    /// @notice Append "YES" or "NO".
    /// @param t the text.
    /// @param b the value.
    function putBool(Text memory t, bool b) internal pure {
        if (b) putW(t, "YES", 3);
        else putW(t, "NO", 2);
    }

    // ------------------------------------------------------------------ internals

    function _reserve(Text memory t, uint256 n) private pure {
        if (t.len + n > CAP) revert TextTooLong();
    }

    function _digits(uint256 v) private pure returns (uint256 d) {
        assembly ("memory-safe") {
            d := 1
            for {} gt(v, 9) {} {
                v := div(v, 10)
                d := add(d, 1)
            }
        }
    }
}

// File contracts/app/KeelRender.sol

// Layout, so later phases add templates without touching R1 code:
//   KeelRenderBase  immutables, calldata readers, shared lines (header, amount + token, destination type)
//   KeelRenderR1    M1 templates and their selector table (_renderR1)
//   KeelRenderR2..4 (later) one abstract contract per phase with its own _renderRn, added to the inheritance list
//   KeelRender      the dispatcher: tries each phase's table in turn, else UnknownSelector
// If the contract outgrows EIP-170, the phases split into KeelRenderMoney / KeelRenderPeople behind a dispatcher
// (ARCHITECTURE 11) without changing any template function.

/// @title KeelRenderBase
/// @notice Shared state and helpers of the renderer. Reads only immutables and KeelLedger's append-only asset
///         registry; the one exception is OPEN ACCOUNT, whose Key line is the hash of the key registered on chain
///         (pqcKeyStatus) that open() pins, so this contract also holds the PQC addresses (PQCRefs).
abstract contract KeelRenderBase is PQCRefs {
    using ClearText for ClearText.Text;

    /// @notice The selector is not a signed function of a Keel verifying contract (or not rendered in this phase).
    error UnknownSelector(bytes4 selector);
    /// @notice The calldata is shorter than its ABI head, or a head word is not a clean value of its type.
    error BadCalldata();

    uint256 internal immutable CHAIN_ID;
    IKeelLedger internal immutable LEDGER;

    constructor(IKeelLedger ledger_) {
        uint256 id = _chainId();
        if (id != 9800 && id != 31337) revert WrongChain();
        CHAIN_ID = id;
        LEDGER = ledger_;
    }

    /// @dev Chain id at deployment; a test harness overrides it to render Diana texts locally.
    function _chainId() internal view virtual returns (uint256) {
        return block.chainid;
    }

    // ---------------------------------------------------------------- calldata readers
    // `c` is the full calldata (selector + arguments); word i is the i-th 32-byte head word after the selector.
    // Every reader refuses what Solidity's own ABI decoder refuses in the verifying contract (dirty high bits,
    // out-of-range enums, offsets outside the data), so both read the same values from the same bytes.

    function _w(bytes calldata c, uint256 i) internal pure returns (uint256 v) {
        uint256 o = 4 + 32 * i;
        if (c.length < o + 32) revert BadCalldata();
        assembly ("memory-safe") {
            v := calldataload(add(c.offset, o))
        }
    }

    function _addr(bytes calldata c, uint256 i) internal pure returns (address) {
        uint256 v = _w(c, i);
        if (v >> 160 != 0) revert BadCalldata();
        return address(uint160(v));
    }

    function _u8(bytes calldata c, uint256 i) internal pure returns (uint8) {
        uint256 v = _w(c, i);
        if (v > type(uint8).max) revert BadCalldata();
        return uint8(v);
    }

    function _u64(bytes calldata c, uint256 i) internal pure returns (uint64) {
        uint256 v = _w(c, i);
        if (v > type(uint64).max) revert BadCalldata();
        return uint64(v);
    }

    function _u128(bytes calldata c, uint256 i) internal pure returns (uint256) {
        uint256 v = _w(c, i);
        if (v > type(uint128).max) revert BadCalldata();
        return v;
    }

    function _dest(bytes calldata c, uint256 i) internal pure returns (DestType) {
        uint256 v = _w(c, i);
        if (v > uint256(type(DestType).max)) revert BadCalldata();
        return DestType(v);
    }

    /// @dev PQAuth (nonce, deadlineBlock, sig) whose offset is head word i. Reads nonce and deadline only; the
    ///      signature bytes are never read, so the text is the same with an empty and with a real signature.
    function _auth(bytes calldata c, uint256 i) internal pure returns (uint256 nonce, uint64 deadline) {
        uint256 off = _w(c, i);
        uint256 len = c.length - 4;
        if (off > len || len - off < 96) revert BadCalldata(); // the tuple's three head words must be present
        uint256 d;
        assembly ("memory-safe") {
            let p := add(add(c.offset, 4), off)
            nonce := calldataload(p)
            d := calldataload(add(p, 32))
        }
        if (d > type(uint64).max) revert BadCalldata();
        deadline = uint64(d);
    }

    // ---------------------------------------------------------------- shared lines

    function _begin(string memory tag, address app, address account) internal view returns (ClearText.Text memory) {
        return ClearText.begin(tag, CHAIN_ID, app, account);
    }

    /// @dev Symbol, decimals, token of an asset from the append-only registry (UnknownAsset if not listed).
    function _asset(uint8 id) internal view returns (string memory symbol, uint8 decimals, address token) {
        (token, symbol, decimals) = LEDGER.assetInfo(AssetId.wrap(id));
    }

    /// @dev "Amount <amt>" and "Token <addr>".
    function _amountToken(ClearText.Text memory t, uint8 asset, uint256 amount) internal view {
        (string memory sym, uint8 dec, address token) = _asset(asset);
        t.lineW("Amount ", 7);
        t.putAmount(amount, dec, sym);
        t.lineW("Token ", 6);
        t.putAddr(token);
    }

    /// @dev "Destination type SAVED PAYEE" or the NEW line with its rule.
    function _destLine(ClearText.Text memory t, DestType d) internal pure {
        if (d == DestType.SAVED_PAYEE) t.lineW("Destination type SAVED PAYEE", 28);
        else t.line("Destination type NEW (over 1000.00 fUSD a day to new people waits 24 hours, cancellable)");
    }

    /// @dev For relayed (QR) calls the account is an argument: it must be the account rendered.
    function _sameAccount(bytes calldata c, uint256 i, address account) internal pure {
        if (_addr(c, i) != account) revert Unauthorized();
    }
}

/// @title KeelRenderR1
/// @notice M1 templates (ARCHITECTURE 7.4): OPEN ACCOUNT, START SESSION, FREEZE, UNFREEZE, SEND, WITHDRAW,
///         CREATE PAY LINK, SAVE PAYEE, SET LIMITS, CANCEL, SET SAFE ACCOUNT.
abstract contract KeelRenderR1 is KeelRenderBase {
    using ClearText for ClearText.Text;

    /// @dev Selector table of phase R1. found = false means "not an R1 selector".
    function _renderR1(bytes4 s, address app, address account, bytes calldata c) internal view returns (bool found, bytes memory text) {
        if (s == IKeelAccounts.send.selector) return (true, _send(app, account, c));
        if (s == IKeelAccounts.withdraw.selector) return (true, _withdraw(app, account, c));
        if (s == IKeelAccounts.startSession.selector) return (true, _startSession(app, account, c));
        if (s == IKeelAccounts.createLink.selector) return (true, _createLink(app, account, c));
        if (s == IKeelAccounts.cancel.selector) return (true, _cancel(app, account, c, 0));
        if (s == IKeelAccounts.cancelFor.selector) {
            _sameAccount(c, 0, account);
            return (true, _cancel(app, account, c, 1));
        }
        if (s == IKeelAccounts.freezeFor.selector) {
            _sameAccount(c, 0, account);
            return (true, _noFields("FREEZE", app, account, c, 1));
        }
        if (s == IKeelAccounts.unfreeze.selector) return (true, _noFields("UNFREEZE", app, account, c, 0));
        if (s == IKeelAccounts.savePayee.selector) return (true, _savePayee(app, account, c));
        if (s == IKeelAccounts.setLimits.selector) return (true, _setLimits(app, account, c));
        if (s == IKeelAccounts.setSafeAccount.selector) return (true, _setSafeAccount(app, account, c));
        if (s == IKeelAccounts.open.selector) return (true, _open(app, account, c));
        return (false, "");
    }

    /// open(bytes32 sheetTip, address safeAccount, PQAuth a)
    function _open(address app, address account, bytes calldata c) private view returns (bytes memory) {
        bytes32 tip = bytes32(_w(c, 0));
        address safe = _addr(c, 1);
        (uint256 n, uint64 dl) = _auth(c, 2);
        bytes32 keyHash = keccak256(QorePQC.registeredKey(account)); // the key open() pins (fail-closed read)
        ClearText.Text memory t = _begin("OPEN ACCOUNT", app, account);
        t.lineW("Key ", 4);
        t.putHash(keyHash);
        t.lineW("Recovery sheet tip ", 19);
        t.putHashOrNone(tip);
        t.lineW("Safe account ", 13);
        t.putAddrOrNone(safe);
        return t.finish(n, dl);
    }

    /// startSession(uint64 untilBlock, PQAuth a)
    function _startSession(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint64 until = _u64(c, 0);
        (uint256 n, uint64 dl) = _auth(c, 1);
        ClearText.Text memory t = _begin("START SESSION", app, account);
        t.lineW("Wallet key may act until block ", 31);
        t.putUint(until);
        return t.finish(n, dl);
    }

    /// freezeFor(address account, PQAuth a) and unfreeze(PQAuth a): no fields.
    function _noFields(string memory tag, address app, address account, bytes calldata c, uint256 authWord) private view returns (bytes memory) {
        (uint256 n, uint64 dl) = _auth(c, authWord);
        return _begin(tag, app, account).finish(n, dl);
    }

    /// send(address to, AssetId asset, uint256 amount, DestType dest, bytes32 memoHash, PQAuth a)
    function _send(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address to = _addr(c, 0);
        uint8 asset = _u8(c, 1);
        uint256 amount = _w(c, 2);
        DestType d = _dest(c, 3);
        bytes32 memo = bytes32(_w(c, 4));
        (uint256 n, uint64 dl) = _auth(c, 5);
        ClearText.Text memory t = _begin("SEND", app, account);
        _amountToken(t, asset, amount);
        t.lineW("To ", 3);
        t.putAddr(to);
        _destLine(t, d);
        t.lineW("Memo ", 5);
        t.putHashOrNone(memo);
        return t.finish(n, dl);
    }

    /// withdraw(address to, AssetId asset, uint256 amount, DestType dest, PQAuth a)
    function _withdraw(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address to = _addr(c, 0);
        uint8 asset = _u8(c, 1);
        uint256 amount = _w(c, 2);
        DestType d = _dest(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("WITHDRAW", app, account);
        _amountToken(t, asset, amount);
        t.lineW("To ", 3);
        t.putAddr(to);
        _destLine(t, d);
        t.line("Leaves Keel to an outside address");
        return t.finish(n, dl);
    }

    /// createLink(AssetId asset, uint256 amount, bytes32 secretHash, PQAuth a)
    function _createLink(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 asset = _u8(c, 0);
        uint256 amount = _w(c, 1);
        bytes32 secretHash = bytes32(_w(c, 2));
        (uint256 n, uint64 dl) = _auth(c, 3);
        ClearText.Text memory t = _begin("CREATE PAY LINK", app, account);
        _amountToken(t, asset, amount);
        t.lineW("Link ", 5);
        t.putHash(secretHash);
        return t.finish(n, dl);
    }

    /// savePayee(address payee, bytes32 sealedLabelRef, PQAuth a)
    function _savePayee(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address payee = _addr(c, 0);
        bytes32 label = bytes32(_w(c, 1));
        (uint256 n, uint64 dl) = _auth(c, 2);
        ClearText.Text memory t = _begin("SAVE PAYEE", app, account);
        t.lineW("Payee ", 6);
        t.putAddr(payee);
        t.lineW("Label ", 6);
        t.putHashOrNone(label);
        t.line("Usable 24 hours after this is included; first 7 days at most 2000.00 fUSD a day");
        return t.finish(n, dl);
    }

    /// setLimits(Limits l, PQAuth a); Limits = five uint128 fUSD amounts, inline in the head.
    function _setLimits(address app, address account, bytes calldata c) private view returns (bytes memory) {
        (uint256 n, uint64 dl) = _auth(c, 5);
        (string memory sym, uint8 dec, ) = _asset(0); // fUSD
        ClearText.Text memory t = _begin("SET LIMITS", app, account);
        _limit(t, "To new people per day ", 22, _u128(c, 0), dec, sym);
        _limit(t, "To saved payees per day ", 24, _u128(c, 1), dec, sym);
        _limit(t, "Swaps per day ", 14, _u128(c, 2), dec, sym);
        _limit(t, "Borrowing limit (all debt) ", 27, _u128(c, 3), dec, sym);
        _limit(t, "All sending per day ", 20, _u128(c, 4), dec, sym);
        t.line("Any raise takes effect only after 48 hours, cancellable");
        return t.finish(n, dl);
    }

    function _limit(ClearText.Text memory t, bytes32 label, uint256 n, uint256 v, uint8 dec, string memory sym) private pure {
        t.lineW(label, n);
        t.putAmount(v, dec, sym);
    }

    /// cancel(uint256 heldId, PQAuth a) (first = 0) and cancelFor(address account, uint256 heldId, PQAuth a) (first = 1)
    function _cancel(address app, address account, bytes calldata c, uint256 first) private view returns (bytes memory) {
        uint256 id = _w(c, first);
        (uint256 n, uint64 dl) = _auth(c, first + 1);
        ClearText.Text memory t = _begin("CANCEL", app, account);
        t.lineW("Cancel held item ", 17);
        t.putUint(id);
        return t.finish(n, dl);
    }

    /// setSafeAccount(address safeAccount, bytes32 sheetTip, PQAuth a)
    function _setSafeAccount(address app, address account, bytes calldata c) private view returns (bytes memory) {
        address safe = _addr(c, 0);
        bytes32 tip = bytes32(_w(c, 1));
        (uint256 n, uint64 dl) = _auth(c, 2);
        ClearText.Text memory t = _begin("SET SAFE ACCOUNT", app, account);
        t.lineW("Safe account ", 13);
        t.putAddr(safe);
        t.lineW("Recovery sheet tip ", 19);
        t.putHash(tip);
        t.line("Replacing an existing safe account waits 14 days");
        return t.finish(n, dl);
    }
}

/// @dev KeelLedger's wired KeelPools (a public variable of KeelLedger, set once at wire; not in the frozen IKeelLedger).
interface ILedgerPools {
    function pools() external view returns (address);
}

/// @title KeelRenderR2
/// @notice M2 templates (ARCHITECTURE 7.4): SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL. The pool's X asset
///         is read from KeelPools (the pool KeelLedger was wired with, once), whose pool -> asset mapping is fixed at
///         listing and never changes, like the asset registry; so the text still depends only on the calldata.
abstract contract KeelRenderR2 is KeelRenderBase {
    using ClearText for ClearText.Text;

    /// @dev Selector table of phase R2. found = false means "not an R2 selector".
    function _renderR2(bytes4 s, address app, address account, bytes calldata c) internal view returns (bool found, bytes memory text) {
        if (s == IKeelAccounts.swap.selector) return (true, _swapText(app, account, c));
        if (s == IKeelAccounts.addLiquidity.selector) return (true, _addText(app, account, c));
        if (s == IKeelAccounts.removeLiquidity.selector) return (true, _removeText(app, account, c));
        if (s == IKeelAccounts.zapIn.selector) return (true, _zapText(app, account, c));
        return (false, "");
    }

    function _bool(bytes calldata c, uint256 i) private pure returns (bool) {
        uint256 v = _w(c, i);
        if (v > 1) revert BadCalldata();
        return v == 1;
    }

    /// @dev "Pool <SYM>/<fUSD symbol>" and "Pool token <X token address>" for pool id p; returns the X asset id.
    ///      The token address makes the text injective in the pool: each pool has exactly one X asset, each asset
    ///      one token address, and the fUSD side is always asset 0 (FORMAL_SAFETY C5).
    function _poolLine(ClearText.Text memory t, uint8 p) private view returns (uint8 x) {
        x = AssetId.unwrap(IKeelPools(ILedgerPools(address(LEDGER)).pools()).pool(PoolId.wrap(p)).x);
        (string memory sx,, address tx_) = _asset(x);
        (string memory su,,) = _asset(0);
        t.lineW("Pool ", 5);
        t.putSymbol(sx);
        t.put("/");
        t.putSymbol(su);
        t.lineW("Pool token ", 11);
        t.putAddr(tx_);
    }

    function _amountLine(ClearText.Text memory t, bytes32 label, uint256 n, uint8 asset, uint256 amount) private view {
        (string memory sym, uint8 dec,) = _asset(asset);
        t.lineW(label, n);
        t.putAmount(amount, dec, sym);
    }

    /// swap(PoolId p, bool buyX, uint256 amountIn, uint256 minOut, PQAuth a)
    function _swapText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        bool buyX = _bool(c, 1);
        uint256 amountIn = _w(c, 2);
        uint256 minOut = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("SWAP", app, account);
        uint8 x = _poolLine(t, p);
        _amountLine(t, "Pay ", 4, buyX ? 0 : x, amountIn);
        _amountLine(t, "Receive at least ", 17, buyX ? x : 0, minOut);
        return t.finish(n, dl);
    }

    /// addLiquidity(PoolId p, uint256 maxX, uint256 maxU, uint256 minLP, PQAuth a)
    function _addText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        uint256 maxX = _w(c, 1);
        uint256 maxU = _w(c, 2);
        uint256 minLP = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("ADD LIQUIDITY", app, account);
        uint8 x = _poolLine(t, p);
        _amountLine(t, "Add at most ", 12, x, maxX);
        _amountLine(t, "Add at most ", 12, 0, maxU);
        t.lineW("Receive at least ", 17);
        t.putUint(minLP);
        t.put(" pool units");
        return t.finish(n, dl);
    }

    /// removeLiquidity(PoolId p, uint256 lp, uint256 minX, uint256 minU, PQAuth a)
    function _removeText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        uint256 lp = _w(c, 1);
        uint256 minX = _w(c, 2);
        uint256 minU = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("REMOVE LIQUIDITY", app, account);
        uint8 x = _poolLine(t, p);
        t.lineW("Remove ", 7);
        t.putUint(lp);
        t.put(" pool units");
        _amountLine(t, "Receive at least ", 17, x, minX);
        _amountLine(t, "Receive at least ", 17, 0, minU);
        return t.finish(n, dl);
    }

    /// zapIn(PoolId p, bool fromX, uint256 amountIn, uint256 minLP, PQAuth a)
    function _zapText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 p = _u8(c, 0);
        bool fromX = _bool(c, 1);
        uint256 amountIn = _w(c, 2);
        uint256 minLP = _w(c, 3);
        (uint256 n, uint64 dl) = _auth(c, 4);
        ClearText.Text memory t = _begin("ZAP INTO POOL", app, account);
        uint8 x = _poolLine(t, p);
        _amountLine(t, "Pay ", 4, fromX ? x : 0, amountIn);
        t.lineW("Receive at least ", 17);
        t.putUint(minLP);
        t.put(" pool units");
        return t.finish(n, dl);
    }
}

/// @title KeelRenderR3
/// @notice M3 templates (ARCHITECTURE 7.4, with the plain risk lines P13 A3 adds): BORROW and COLLATERAL, the two
///         strong-key A3 actions (repay, setAutoRepay and liquidate take no signature). Pool symbols
///         come from the same KeelPools registry as R2 (fixed at listing), so the text depends only on the calldata.
abstract contract KeelRenderR3 is KeelRenderBase {
    using ClearText for ClearText.Text;

    /// @dev Selector table of phase R3. found = false means "not an R3 selector".
    function _renderR3(bytes4 s, address app, address account, bytes calldata c) internal view returns (bool found, bytes memory text) {
        if (s == IKeelAccounts.borrow.selector) return (true, _borrowText(app, account, c));
        if (s == IKeelAccounts.setCollateral.selector) return (true, _collateralText(app, account, c));
        return (false, "");
    }

    function _flag(bytes calldata c, uint256 i) private pure returns (bool) {
        uint256 v = _w(c, i);
        if (v > 1) revert BadCalldata();
        return v == 1;
    }

    /// borrow(AssetId asset, uint256 amount, PQAuth a)
    function _borrowText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 asset = _u8(c, 0);
        uint256 amount = _w(c, 1);
        (uint256 n, uint64 dl) = _auth(c, 2);
        (string memory sym, uint8 dec, address token) = _asset(asset);
        ClearText.Text memory t = _begin("BORROW", app, account);
        t.lineW("Borrow ", 7);
        t.putAmount(amount, dec, sym);
        t.lineW("Token ", 6);
        t.putAddr(token);
        t.line("If this account's health falls below 1.00, its collateral can be sold to repay the debt");
        return t.finish(n, dl);
    }

    /// setCollateral(CollateralRef c, bool on, PQAuth a); CollateralRef = (uint8 id, bool isPool), inline in the head.
    function _collateralText(address app, address account, bytes calldata c) private view returns (bytes memory) {
        uint8 id = _u8(c, 0);
        bool isPool = _flag(c, 1);
        bool on = _flag(c, 2);
        (uint256 n, uint64 dl) = _auth(c, 3);
        ClearText.Text memory t = _begin("COLLATERAL", app, account);
        t.lineW("Collateral ", 11);
        if (isPool) {
            (string memory sx,, address tx_) = _asset(AssetId.unwrap(IKeelPools(ILedgerPools(address(LEDGER)).pools()).pool(PoolId.wrap(id)).x));
            (string memory su,,) = _asset(0);
            t.putSymbol(sx);
            t.put("/");
            t.putSymbol(su);
            t.put(" pool units");
            t.lineW("Pool token ", 11);
            t.putAddr(tx_);
        } else {
            (string memory sym,, address token) = _asset(id);
            t.putSymbol(sym);
            t.lineW("Token ", 6);
            t.putAddr(token);
        }
        t.lineW("Use as collateral ", 18);
        t.putBool(on);
        if (on) t.line("If this account's health falls below 1.00, this collateral can be sold to repay its debt");
        return t.finish(n, dl);
    }

}

/// @title KeelRender
/// @notice Renders the ClearText of every signed Keel call (ARCHITECTURE 7). KeelAccounts verifies signatures over
///         render(address(this), account, msg.data), the same function the Approver queries by eth_call, so text
///         and verified bytes cannot diverge. The JS mirror is sdk/keel/render.js (parity test L6).
contract KeelRender is IKeelRender, KeelRenderR1, KeelRenderR2, KeelRenderR3 {
    using ClearText for ClearText.Text;

    /// @param ledger_ KeelLedger (append-only asset registry).
    constructor(IKeelLedger ledger_) KeelRenderBase(ledger_) {}

    /// @inheritdoc IKeelRender
    /// @custom:authority ANY (view, pure function of the arguments, immutables and the append-only registry)
    function render(address app, address account, bytes calldata call) external view returns (bytes memory text) {
        if (call.length < 4) revert BadCalldata();
        bytes4 s = bytes4(call[:4]);
        bool found;
        (found, text) = _renderR1(s, app, account, call);
        if (!found) (found, text) = _renderR2(s, app, account, call);
        if (!found) (found, text) = _renderR3(s, app, account, call);
        // R4: if (!found) (found, text) = _renderR4(s, app, account, call); ...
        if (!found) revert UnknownSelector(s);
    }

    /// @inheritdoc IKeelRender
    /// @custom:authority ANY (view)
    function renderNewKey(address app, address account, bytes32 oldKeyHash, bytes32 newKeyHash, uint256 nonce, uint64 deadlineBlock)
        external
        view
        returns (bytes memory text)
    {
        ClearText.Text memory t = _begin("NEW KEY POSSESSION", app, account);
        t.lineW("Old key ", 8);
        t.putHash(oldKeyHash);
        t.lineW("New key ", 8);
        t.putHash(newKeyHash);
        return t.finish(nonce, deadlineBlock);
    }

    /// @inheritdoc IKeelRender
    /// @custom:authority ANY (view)
    function assetInfo(uint8 asset) external view returns (string memory symbol, uint8 decimals, address token) {
        return _asset(asset);
    }

    /// @notice The chain id printed on line 2 (fixed at deployment).
    /// @custom:authority ANY (view)
    /// @return id 9800 or 31337.
    function chainId() external view returns (uint256 id) {
        return CHAIN_ID;
    }

    /// @notice The KeelLedger whose registry supplies symbols, decimals and token addresses.
    /// @custom:authority ANY (view)
    /// @return ledger the address.
    function ledger() external view returns (address) {
        return address(LEDGER);
    }
}

// File contracts/app/interfaces/IKeelMover7702.sol

/// @title IKeelMover7702
/// @notice (M5, only if W16 works) Delegation target for "move in everything": an old wallet authorises this code
///         once through MsgAuthorizeEVMDelegation (hybrid consent, so a leaked old key cannot delegate to a
///         drainer) and a type-4 transaction, then moves every listed token balance into the user's Keel deposit
///         box in one call.
/// @dev Runs as the old wallet's code (address(this) == the old wallet). Callable only by the wallet itself
///      (msg.sender == address(this)); the destination is always DepositBoxFactory.boxOf(keelAccount), never an
///      arbitrary address. Stores nothing in the delegating account.
interface IKeelMover7702 {
    /// @notice Tokens moved into a box.
    event MovedIn(address indexed wallet, address indexed keelAccount, address token, uint256 amount);

    /// @notice Transfer the whole balance of each token to the deposit box of `keelAccount`.
    /// @custom:authority the delegating wallet itself (self-call in its type-4 transaction)
    /// @param keelAccount the Keel account whose box receives the tokens.
    /// @param tokens tokens to move.
    function moveAllInto(address keelAccount, address[] calldata tokens) external;
}

// File contracts/app/tokens/WQOR.sol

/// @title WQOR
/// @notice Wrapped native QOR, 1:1, for listing in KeelLedger (market 3 from M2). Deposit native QOR, receive WQOR;
///         burn WQOR, receive native QOR.
/// @dev Deliberately WITHOUT approve / allowance / transferFrom: Keel never uses token approvals (I12, claim C16), and
///      leaving them out keeps the transferFrom selector out of every Keel bytecode (test
///      ledger.no_transferFrom_selector_in_any_keel_bytecode). balanceOf / transfer / totalSupply / decimals follow
///      ERC-20, so wallets display and send it normally.
contract WQOR {
    /// @notice Token name.
    string public constant name = "Wrapped QOR";
    /// @notice Token symbol.
    string public constant symbol = "WQOR";
    /// @notice Decimals (as native QOR).
    uint8 public constant decimals = 18;

    /// @notice Balances.
    mapping(address => uint256) public balanceOf;
    /// @notice Total WQOR in existence (== native QOR held by this contract, barring forced sends).
    uint256 public totalSupply;

    /// @notice ERC-20 transfer event (mint: from = 0; burn: to = 0).
    event Transfer(address indexed from, address indexed to, uint256 value);
    /// @notice Native QOR wrapped.
    event Deposit(address indexed account, uint256 amount);
    /// @notice WQOR unwrapped.
    event Withdrawal(address indexed account, uint256 amount);

    /// @notice Wrap native QOR sent without calldata.
    /// @custom:authority ANY
    receive() external payable {
        _deposit();
    }

    /// @notice Wrap msg.value into WQOR for msg.sender.
    /// @custom:authority ANY
    function deposit() external payable {
        _deposit();
    }

    /// @notice Unwrap: burn `amount` WQOR of msg.sender and send as much native QOR to msg.sender.
    /// @custom:authority the holder (msg.sender)
    /// @param amount amount.
    function withdraw(uint256 amount) external {
        uint256 bal = balanceOf[msg.sender];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[msg.sender] = bal - amount;
            totalSupply -= amount;
        }
        emit Transfer(msg.sender, address(0), amount);
        emit Withdrawal(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert BadDestination();
    }

    /// @notice ERC-20 transfer.
    /// @custom:authority the holder (msg.sender)
    /// @param to recipient.
    /// @param amount amount.
    /// @return ok true.
    function transfer(address to, uint256 amount) external returns (bool ok) {
        uint256 bal = balanceOf[msg.sender];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[msg.sender] = bal - amount;
        }
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function _deposit() private {
        balanceOf[msg.sender] += msg.value;
        totalSupply += msg.value;
        emit Transfer(address(0), msg.sender, msg.value);
        emit Deposit(msg.sender, msg.value);
    }
}
