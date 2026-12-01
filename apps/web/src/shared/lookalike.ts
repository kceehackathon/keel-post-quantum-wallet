// Look-alike addresses (A3.3 step 5): an address that shares the first 4 and the last 4 hex digits with one you know
// but is a different address. Address-poisoning attacks generate exactly these, because people check only the ends.

const hexOf = (a: string) => (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) ? a.slice(2).toLowerCase() : null);

/** True when a and b differ but share the first 4 and the last 4 hex digits (case-insensitive). */
export function isLookalike(a: string, b: string): boolean {
  const x = hexOf(a), y = hexOf(b);
  if (!x || !y || x === y) return false;
  return x.slice(0, 4) === y.slice(0, 4) && x.slice(-4) === y.slice(-4);
}

/** Every known address that `target` imitates. */
export function lookalikesOf(target: string, known: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const k of known) {
    const h = hexOf(k);
    if (!h || seen.has(h)) continue;
    seen.add(h);
    if (isLookalike(target, k)) out.push(k);
  }
  return out;
}
