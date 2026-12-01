"use strict";
// Float (double) re-implementation of the pool oracle (ARCHITECTURE 8.1), used only as a cross-check of the BigInt
// oracle in model/pools.js: same ring spacing, TWAP window, speed limit, k6h and anchor buckets, but Math.log/exp.
class FloatOracle {
  constructor(t, spot, k) {
    this.lastTs = t; this.cumP = 0; this.cumK = 0; this.ring = [{ ts: t, cumP: 0, cumK: 0 }]; this.lastObsTs = t;
    this.pO = spot; this.pOTs = t; this.twap = spot; this.k6h = k; this.bk = new Map();
    this._bucket(t, spot, k);
  }
  _bucket(t, pO, k) {
    const H = Math.floor(t / 3600), b = this.bk.get(H % 25);
    if (!b || b.stamp !== H) this.bk.set(H % 25, { stamp: H, minPO: pO, maxPO: pO, minK: k });
    else { b.minPO = Math.min(b.minPO, pO); b.maxPO = Math.max(b.maxPO, pO); b.minK = Math.min(b.minK, k); }
  }
  /** first touch at time t; spot and k are the curve's values since the previous touch */
  poke(t, spot, k) {
    const dt = t - this.lastTs;
    if (dt > 0) {
      this.cumP += Math.log(spot) * dt; this.cumK += Math.log(k) * dt; this.lastTs = t;
      if (t - this.lastObsTs >= 360) { this.ring.push({ ts: t, cumP: this.cumP, cumK: this.cumK }); if (this.ring.length > 64) this.ring.shift(); this.lastObsTs = t; }
    }
    let obs = null;
    for (let i = this.ring.length - 1; i >= 0; i--) if (this.ring[i].ts <= t - 1800) { obs = this.ring[i]; break; }
    if (obs && t > obs.ts) {
      this.twap = Math.exp((this.cumP - obs.cumP) / (t - obs.ts));
      const f = Math.pow(1.1, (t - this.pOTs) / 1800);
      this.pO = Math.min(Math.max(this.twap, this.pO / f), this.pO * f);
      this.pOTs = t;
    }
    let ok = null;
    for (let i = this.ring.length - 1; i >= 0; i--) if (this.ring[i].ts <= t - 21600) { ok = this.ring[i]; break; }
    if (!ok) ok = this.ring[0];
    this.k6h = t > ok.ts ? Math.exp((this.cumK - ok.cumK) / (t - ok.ts)) : k;
    this._bucket(t, this.pO, k);
  }
  view(t, kNow) {
    const H = Math.floor(t / 3600);
    let low = this.pO, high = this.pO, kMin = kNow;
    for (const b of this.bk.values()) if (b.stamp >= H - 24 && b.stamp <= H) { low = Math.min(low, b.minPO); high = Math.max(high, b.maxPO); kMin = Math.min(kMin, b.minK); }
    return { pO: this.pO, twap: this.twap, k6h: this.k6h, low24: low, high24: high, kMin24: kMin };
  }
}
module.exports = { FloatOracle };
