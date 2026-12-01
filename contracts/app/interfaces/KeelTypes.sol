// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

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
