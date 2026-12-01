// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {OracleView, KeelConstants as K} from "../interfaces/KeelTypes.sol";
import {FixedPointMath as FPM} from "./FixedPointMath.sol";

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
    uint256 internal constant RING = K.OBS_RING; // 64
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
        if (nowTs - s.lastObsTs >= K.OBS_SPACING) {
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
        _lowerK(s, h % K.ANCHOR_BUCKETS, h, kT);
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
        o.spotWad = FPM.mulDiv(y, K.WAD, x);
        o.twapWad = p36(lnTwap) / K.WAD;
        o.pOWad = p36(lnPO) / K.WAD;
        o.kNow = x * y;
        o.k6h = kFromLn(lnK6);
        (int256 lo, int256 hi, int256 mk) = _withCurrent(s, false, nowTs / HOUR, lnPO, lnK);
        o.low24Wad = p36(lo) / K.WAD;
        o.high24Wad = p36(hi) / K.WAD;
        uint256 kb = kFromLn(mk);
        o.kMin24 = kb < o.kNow ? kb : o.kNow;
    }

    /// @notice The 8-daily-bucket values as of now (low and high of pO, minimum depth), including the current values,
    ///         and the peak and floor; `lnPO` is the current speed-limited price from view_.
    function ext(State storage s, uint256 x, uint256 y, uint256 nowTs, int256 lnPO) internal view returns (Ext memory e) {
        if (s.lastTs == 0 || x == 0 || y == 0) return e;
        (, int256 lnK) = lnPK(x, y);
        (int256 lo, int256 hi, int256 mk) = _withCurrent(s, true, nowTs / DAY, lnPO, lnK);
        e.low7dWad = p36(lo) / K.WAD;
        e.high7dWad = p36(hi) / K.WAD;
        uint256 kb = kFromLn(mk);
        uint256 kNow = x * y;
        e.kMin7d = kb < kNow ? kb : kNow;
        int256 pk = s.lnPeak;
        int256 fl = s.lnFloor;
        e.peakWad = p36(lnPO > pk ? lnPO : pk) / K.WAD;
        e.floorWad = p36(lnPO < fl ? lnPO : fl) / K.WAD;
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
        int256 lx = FPM.lnWad(int256(x * K.WAD));
        int256 ly = FPM.lnWad(int256(y * K.WAD));
        lnP = ly - lx;
        lnK = lx + ly;
    }

    /// @notice Real price e^ln scaled by 1e36 (ln within the supported range plus margin).
    function p36(int256 ln) internal pure returns (uint256) {
        return uint256(FPM.expWad(ln + LN_1E18));
    }

    /// @notice k from its natural log (k up to 2^224): (e^(ln/2) * 1e18)^2 / 1e36.
    function kFromLn(int256 lnK) internal pure returns (uint256) {
        if (lnK < 0) lnK = 0;
        uint256 e = uint256(FPM.expWad(lnK / 2));
        return FPM.mulDiv(e, e, 1e36);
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
        lnTwap = _avg(s, cumP, nowTs, K.TWAP_WINDOW, true, lnP);
        if (nowTs > last) lnPO = _limit(lnPO, lnTwap, nowTs - last);
        lnK6 = _avg(s, cumK, nowTs, K.K_WINDOW, false, lnK);
    }

    /// @dev The speed-limited step from `lnPO` towards `lnTwap` after `dt` seconds.
    function _limit(int256 lnPO, int256 lnTwap, uint256 dt) private pure returns (int256) {
        uint256 dtc = dt > 1e12 ? 1e12 : dt; // 1e12 s saturates every price range anyway
        int256 lnf = (LN_1_1 * int256(dtc)) / int256(uint256(K.TWAP_WINDOW)) - LNF_GUARD;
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
        uint256 target = nowTs >= K.TWAP_WINDOW ? nowTs - K.TWAP_WINDOW : 0;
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
        _writeLane(s, h % K.ANCHOR_BUCKETS, h, lo, hi, kT);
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
        uint256 span = daily ? DAY_BUCKETS - 1 : K.ANCHOR_BUCKETS - 1;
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
