// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IKeelLedger} from "../../../app/interfaces/IKeelLedger.sol";
import {IKeelPools} from "../../../app/interfaces/IKeelPools.sol";
import {IKeelPolicy} from "../../../app/interfaces/IKeelPolicy.sol";
import {IKeelCredit} from "../../../app/interfaces/IKeelCredit.sol";
import {IKeelParams} from "../../../app/interfaces/IKeelParams.sol";
import {AssetId, PoolId, MarketState, PoolState, OracleView, Limits, Health} from "../../../app/interfaces/KeelTypes.sol";

interface IProbeErc20 {
    function balanceOf(address a) external view returns (uint256);
}

interface IProbePoolsExt {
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

    function oracleExt(PoolId p) external view returns (OracleExt memory e);
}

interface IProbeAccounts {
    function sessionUntil(address a) external view returns (uint64);
    function frozenUntil(address a) external view returns (uint64);
    function pinnedKeyHash(address a) external view returns (bytes32);
}

interface IProbeDesk {
    function claimCount() external view returns (uint256);
    function claimOf(uint256 id)
        external
        view
        returns (address from, address to, AssetId asset, uint256 amount, uint64 expiresAt, uint8 state);
}

interface IProbePolicyExt {
    function pendingOutflowsOf(address account) external view returns (uint256[] memory ids);
    function escrowTotal(uint8 a) external view returns (uint256);
}

interface IProbeFactory {
    function boxOf(address owner) external view returns (address);
}

interface IProbeCreditExt {
    function ceilings(AssetId a) external view returns (uint256, uint256, uint256, uint256);
}

/// @title InvProbe (TEST ONLY)
/// @notice One eth_call that reads everything the stateful invariant campaign (test/app/invariants) checks after every
///         action, as a flat uint256 array (layout in test/app/invariants/probe.js). View only; never deployed outside
///         tests.
contract InvProbe {
    struct Refs {
        address ledger;
        address pools;
        address policy;
        address credit;
        address params;
        address desk;
        address accounts;
        address factory;
    }

    /// @param holders every holder (share sums and positions); `detail` the indices into holders read in full.
    function read(Refs calldata r, address[] calldata tokens, address[] calldata holders, uint256[] calldata detail, uint256 claimFrom)
        external
        view
        returns (uint256[] memory out)
    {
        uint256 k = _claimN(r.desk, claimFrom);
        uint8 np = IKeelPools(r.pools).poolCount();
        out = new uint256[](4 + tokens.length * 13 + uint256(np) * 23 + holders.length * (2 * tokens.length + np)
            + detail.length * (4 * tokens.length + 26) + k * 6 + 1);
        out[0] = block.timestamp;
        out[1] = block.number;
        out[2] = 0; // was the tripwire latch (deleted); the slot is kept so the layout is unchanged
        out[3] = np;
        uint256 i = 4;
        for (uint256 a; a < tokens.length; ++a) {
            i = _mkt(r, tokens[a], uint8(a), out, i);
            // out[i], out[i + 1]: holder sums, computed by the caller from the per-holder block
            i = _mkt2(r, uint8(a), out, i + 2);
        }
        for (uint8 p; p < np; ++p) i = _pool(r, holders, p, out, i);
        for (uint256 h; h < holders.length; ++h) i = _pos(r, tokens.length, np, holders[h], out, i);
        for (uint256 d; d < detail.length; ++d) i = _detail(r, tokens, holders[detail[d]], out, i);
        _claims(r.desk, claimFrom, k, out, i);
    }

    function _claimN(address desk, uint256 claimFrom) internal view returns (uint256) {
        uint256 cc = IProbeDesk(desk).claimCount();
        uint256 from = claimFrom == 0 ? 1 : claimFrom;
        return cc >= from ? cc - from + 1 : 0;
    }

    function _pos(Refs calldata r, uint256 n, uint8 np, address who, uint256[] memory out, uint256 i) internal view returns (uint256) {
        for (uint256 a; a < n; ++a) {
            (out[i++],) = IKeelLedger(r.ledger).supplyOf(AssetId.wrap(uint8(a)), who);
            (out[i++],) = IKeelLedger(r.ledger).debtOf(AssetId.wrap(uint8(a)), who);
        }
        for (uint8 p; p < np; ++p) out[i++] = IKeelPools(r.pools).lpOf(PoolId.wrap(p), who);
        return i;
    }

    function _claims(address desk, uint256 claimFrom, uint256 k, uint256[] memory out, uint256 i) internal view {
        uint256 from = claimFrom == 0 ? 1 : claimFrom;
        out[i++] = k;
        for (uint256 j; j < k; ++j) {
            (address cf, address ct, AssetId a, uint256 amt, uint64 exp, uint8 st) = IProbeDesk(desk).claimOf(from + j);
            out[i] = uint160(cf);
            out[i + 1] = uint160(ct);
            out[i + 2] = AssetId.unwrap(a);
            out[i + 3] = amt;
            out[i + 4] = exp;
            out[i + 5] = st;
            i += 6;
        }
    }

    function _mkt(Refs calldata r, address token, uint8 a, uint256[] memory out, uint256 i) internal view returns (uint256) {
        AssetId id = AssetId.wrap(a);
        out[i++] = IProbeErc20(token).balanceOf(r.ledger);
        MarketState memory m = IKeelLedger(r.ledger).market(id);
        out[i++] = m.cash;
        out[i++] = m.supplyShares;
        out[i++] = m.debtShares;
        out[i++] = m.supplyIndex;
        out[i++] = m.borrowIndex;
        out[i++] = m.reserve;
        out[i++] = m.lossFactor;
        return i;
    }

    function _sums(address ledger, address[] calldata holders, uint8 a) internal view returns (uint256 ss, uint256 ds) {
        AssetId id = AssetId.wrap(a);
        for (uint256 h; h < holders.length; ++h) {
            (uint256 sh,) = IKeelLedger(ledger).supplyOf(id, holders[h]);
            (uint256 dsh,) = IKeelLedger(ledger).debtOf(id, holders[h]);
            ss += sh;
            ds += dsh;
        }
    }

    function _mkt2(Refs calldata r, uint8 a, uint256[] memory out, uint256 i) internal view returns (uint256) {
        AssetId id = AssetId.wrap(a);
        (out[i++],) = IKeelLedger(r.ledger).supplyOf(id, r.policy);
        out[i++] = IProbePolicyExt(r.policy).escrowTotal(uint8(a));
        (out[i++],) = IKeelLedger(r.ledger).supplyOf(id, r.desk);
        return i;
    }

    function _pool(Refs calldata r, address[] calldata holders, uint8 p, uint256[] memory out, uint256 i) internal view returns (uint256) {
        PoolId pid = PoolId.wrap(p);
        PoolState memory s = IKeelPools(r.pools).pool(pid);
        out[i++] = AssetId.unwrap(s.x);
        out[i++] = s.curveX;
        out[i++] = s.curveU;
        out[i++] = s.lpTotal;
        out[i++] = s.sharesX;
        out[i++] = s.sharesU;
        i++; // sum of LP units over the holders: computed by the caller
        address ph = IKeelPools(r.pools).poolHolder(pid);
        (out[i++],) = IKeelLedger(r.ledger).supplyOf(s.x, ph);
        (out[i++],) = IKeelLedger(r.ledger).supplyOf(AssetId.wrap(0), ph);
        if (s.lpTotal != 0 && s.curveX != 0 && s.curveU != 0) return _oracle(r, pid, s.x, out, i);
        return i + 14;
    }

    function _oracle(Refs calldata r, PoolId pid, AssetId x, uint256[] memory out, uint256 i) internal view returns (uint256) {
        OracleView memory o = IKeelPools(r.pools).oracle(pid);
        out[i] = o.spotWad;
        out[i + 1] = o.pOWad;
        out[i + 2] = o.low24Wad;
        out[i + 3] = o.high24Wad;
        out[i + 4] = o.kNow;
        out[i + 5] = o.k6h;
        out[i + 6] = o.kMin24;
        IProbePoolsExt.OracleExt memory e = IProbePoolsExt(r.pools).oracleExt(pid);
        out[i + 7] = e.pHiWad;
        out[i + 8] = e.pLoWad;
        out[i + 9] = e.peakWad;
        out[i + 10] = e.floorWad;
        // credit ceilings are read only when asked for (KeelCredit.ceilings is the expensive part of the probe)
        if (r.factory == address(0)) {
            (uint256 cc, uint256 cu, uint256 dc, uint256 du) = IProbeCreditExt(r.credit).ceilings(x);
            out[i + 11] = cc;
            out[i + 12] = cu;
            return _pack(out, i, dc, du);
        }
        return i + 14;
    }

    function _pack(uint256[] memory out, uint256 i, uint256 dc, uint256 du) internal pure returns (uint256) {
        out[i + 13] = (dc << 128) | du;
        return i + 14;
    }

    function _detail(Refs calldata r, address[] calldata tokens, address who, uint256[] memory out, uint256 i) internal view returns (uint256) {
        i = _balances(r, tokens, who, out, i);
        i = _flags(r, who, out, i);
        i = _authState(r, who, out, i);
        return i + 5; // 21 words after the 4n block, 5 spare
    }

    function _balances(Refs calldata r, address[] calldata tokens, address who, uint256[] memory out, uint256 base) internal view returns (uint256) {
        uint256 n = tokens.length;
        address box = IProbeFactory(r.factory).boxOf(who);
        for (uint256 a; a < n; ++a) {
            out[base + a] = IProbeErc20(tokens[a]).balanceOf(who);
            out[base + n + a] = IProbeErc20(tokens[a]).balanceOf(box);
            (, out[base + 2 * n + a]) = IKeelLedger(r.ledger).debtOf(AssetId.wrap(uint8(a)), who); // debt amount, rounded up
        }
        uint256[] memory ids = IProbePolicyExt(r.policy).pendingOutflowsOf(who);
        for (uint256 j; j < ids.length; ++j) {
            (AssetId a, uint256 sh) = IKeelPolicy(r.policy).escrowOf(ids[j]);
            out[base + 3 * n + AssetId.unwrap(a)] += sh;
        }
        return base + 4 * n;
    }

    function _flags(Refs calldata r, address who, uint256[] memory out, uint256 i) internal view returns (uint256) {
        out[i++] = IKeelLedger(r.ledger).collateralMask(who);
        out[i++] = IKeelLedger(r.ledger).debtMask(who);
        if (IKeelLedger(r.ledger).debtMask(who) != 0) {
            try IKeelCredit(r.credit).healthOf(who) returns (Health memory hh) {
                out[i] = hh.hCfBps;
                out[i + 1] = hh.hLtBps;
                out[i + 2] = 1;
            } catch {}
        } else {
            out[i] = type(uint256).max;
            out[i + 1] = type(uint256).max;
            out[i + 2] = 1;
        }
        i += 3;
        out[i++] = IKeelCredit(r.credit).notedAt(who);
        out[i++] = IProbeAccounts(r.accounts).sessionUntil(who);
        out[i++] = IProbeAccounts(r.accounts).frozenUntil(who);
        out[i++] = uint256(IProbeAccounts(r.accounts).pinnedKeyHash(who));
        return i;
    }

    function _authState(Refs calldata r, address who, uint256[] memory out, uint256 i) internal view returns (uint256) {
        Limits memory l = IKeelPolicy(r.policy).limitsOf(who);
        out[i] = l.eNewPerDayUsd;
        out[i + 1] = l.ePayeePerDayUsd;
        out[i + 2] = l.eSwapPerDayUsd;
        out[i + 3] = l.eBorrowMaxUsd;
        out[i + 4] = l.dailyTotalUsd;
        (address safe, bytes32 tip, uint8 uses) = IKeelPolicy(r.policy).sheetOf(who);
        out[i + 5] = uint160(safe);
        out[i + 6] = uint256(tip);
        out[i + 7] = uses;
        (bool ar,) = IKeelPolicy(r.policy).flagsOf(who);
        out[i + 8] = 0; // was liquidator mode (deleted, FORMAL_SAFETY C2); the slot is kept so the layout is unchanged
        out[i + 9] = ar ? 1 : 0;
        out[i + 10] = IProbePolicyExt(r.policy).pendingOutflowsOf(who).length;
        return i + 11;
    }
}
