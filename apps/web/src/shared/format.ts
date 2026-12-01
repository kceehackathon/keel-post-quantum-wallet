// Display formatting. Everything that is shown as "can do" or "have" is rounded DOWN, so the screen never promises
// more than the chain will allow. (The signed text is the contract's own and is never re-formatted.)

const group = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** base units -> "1,234.56" (rounded down to `places`, at least 2 places shown). */
export function formatUnits(v: bigint, decimals: number, places = 2): string {
  const neg = v < 0n;
  let a = neg ? -v : v;
  const scale = 10n ** BigInt(decimals);
  const whole = a / scale;
  let frac = a % scale;
  let fracStr = "";
  if (places > 0) {
    if (decimals >= places) frac = frac / 10n ** BigInt(decimals - places);
    else frac = frac * 10n ** BigInt(places - decimals);
    fracStr = "." + frac.toString().padStart(places, "0");
  }
  return (neg ? "-" : "") + group(whole.toString()) + fracStr;
}

/** fUSD base units (6 decimals) -> "62.00". */
export const usd = (v: bigint, decimals = 6) => formatUnits(v, decimals, 2);

/** A token amount: 4 decimals (2 for fUSD-sized tokens with 6 decimals or fewer), rounded down. */
export const tokenAmt = (v: bigint, decimals: number) => formatUnits(v, decimals, decimals <= 6 ? 2 : 4);

/**
 * A pool price (fUSD base units per X base unit, x 1e18) as fUSD per ONE whole token: "3,000.00" (4 decimals under 1).
 */
export function priceWords(wad: bigint, xDecimals: number, fusdDecimals = 6): string {
  const perWhole = (wad * 10n ** BigInt(xDecimals)) / 10n ** 18n; // fUSD base units per 1 X
  return formatUnits(perWhole, fusdDecimals, perWhole < 10n ** BigInt(fusdDecimals) ? 4 : 2);
}

/** uqor -> "11.42 QOR" (rounded down). */
export const qor = (uqor: bigint) => formatUnits(uqor, 6, 2) + " QOR";

/**
 * Parse what a person typed ("1,250.5", "0.10") into base units. Strict: no exponent, no more fraction digits than
 * the token has, nothing negative. Returns null when it is not a valid amount.
 */
export function parseAmount(input: string, decimals: number): bigint | null {
  const s = input.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) return null;
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** Health factor in basis points -> "1.42" rounded down (A2.4: health is shown rounded down). */
export function formatHealth(bps: bigint): string {
  const hundredths = bps / 100n; // 14,299 bps -> 142 hundredths -> "1.42"
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}`;
}

/** "Can borrow" in fUSD base units -> "1,242.85" rounded down to the cent (A2.4). */
export const formatCanBorrow = (v: bigint, decimals = 6) => formatUnits(v, decimals, 2);

/** A number of blocks -> "5 h 41 m" at `blockSeconds` per block. */
export function blocksToDuration(blocks: number | bigint, blockSeconds: number): string {
  const b = Number(blocks);
  if (b <= 0) return "0 m";
  const mins = Math.floor((b * blockSeconds) / 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} m`;
  return `${h} h ${m.toString().padStart(2, "0")} m`;
}

const hhmm = (d: Date) => `${d.getHours().toString().padStart(2, "0")}:${d.getMinutes().toString().padStart(2, "0")}`;

/** A future moment in everyday words: "today at 14:05", "tomorrow at 14:05", "on 3 Dec at 14:05". */
export function whenWords(at: Date, now: Date = new Date()): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(at) - day(now)) / 86_400_000);
  if (diff === 0) return `today at ${hhmm(at)}`;
  if (diff === 1) return `tomorrow at ${hhmm(at)}`;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `on ${at.getDate()} ${months[at.getMonth()]} at ${hhmm(at)}`;
}

/** 0x1234…abcd with the first 4 and last 4 hex digits (the parts a look-alike copies). */
export const shortAddr = (a: string) => (a && a.length === 42 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** Group an address in blocks of four for reading aloud / comparing: 0x 1234 5678 ... */
export const groupedAddr = (a: string) => (a && a.startsWith("0x") ? "0x " + a.slice(2).replace(/(.{4})/g, "$1 ").trim() : a);
