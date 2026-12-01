"use strict";
// Rolling buckets (ARCHITECTURE 6.3). A per-day limit is enforced over the current hour bucket plus the previous
// 24 (25 hourly buckets); a per-30-day limit over the current day bucket plus the previous 30 (31 daily buckets).
// Plain objects only (structuredClone-able). Keys are bucket indices as strings.

const HOUR = 3600, DAY = 86400;

function newBuckets() { return { h: {}, d: {} }; }

function sumDay(b, now) {
  const H = Math.floor(now / HOUR); let s = 0n;
  for (const k in b.h) { const i = Number(k); if (i >= H - 24 && i <= H) s += b.h[k]; }
  return s;
}
function sumMonth(b, now) {
  const D = Math.floor(now / DAY); let s = 0n;
  for (const k in b.d) { const i = Number(k); if (i >= D - 30 && i <= D) s += b.d[k]; }
  return s;
}
function prune(b, now) {
  const H = Math.floor(now / HOUR), D = Math.floor(now / DAY);
  for (const k in b.h) if (Number(k) < H - 24) delete b.h[k];
  for (const k in b.d) if (Number(k) < D - 30) delete b.d[k];
}
// does `amt` fit? dayLimit / monthLimit may be null (no such window)
function fits(b, now, amt, dayLimit, monthLimit) {
  if (dayLimit !== null && sumDay(b, now) + amt > dayLimit) return false;
  if (monthLimit !== null && sumMonth(b, now) + amt > monthLimit) return false;
  return true;
}
function add(b, now, amt) {
  if (amt === 0n) return;
  prune(b, now);
  const H = String(Math.floor(now / HOUR)), D = String(Math.floor(now / DAY));
  b.h[H] = (b.h[H] || 0n) + amt;
  b.d[D] = (b.d[D] || 0n) + amt;
}
function remaining(b, now, dayLimit, monthLimit) {
  let r = dayLimit === null ? null : dayLimit - sumDay(b, now);
  if (monthLimit !== null) { const m = monthLimit - sumMonth(b, now); r = r === null ? m : (m < r ? m : r); }
  return r < 0n ? 0n : r;
}

module.exports = { newBuckets, sumDay, sumMonth, fits, add, remaining, prune, HOUR, DAY };
