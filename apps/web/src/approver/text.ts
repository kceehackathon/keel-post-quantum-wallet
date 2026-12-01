// Reading the CONTRACT's signing text (ARCHITECTURE 7.3-7.4) for the Approver's headline and checks. Input is only
// ever the text the Approver itself obtained by eth_call and matched against its own encoder; never page input.
import { BLOCK_SECONDS } from "../shared/config";
import { blocksToDuration, shortAddr } from "../shared/format";

const LABELS = [
  "Chain", "App", "Account", "Amount", "Token", "To", "Destination type", "Memo", "Leaves Keel to an outside address",
  "Key", "Recovery sheet tip", "Safe account", "Wallet key may act until block", "Link", "Payee", "Label",
  "Cancel held item", "To new people per day", "To saved payees per day", "Swaps per day", "Borrowing limit (all debt)",
  "All sending per day", "Any raise takes effect only after 48 hours, cancellable", "Replacing an existing safe account waits 14 days",
  "Nonce", "Valid until block",
  // R2 (M2): SWAP, ADD LIQUIDITY, REMOVE LIQUIDITY, ZAP INTO POOL
  "Pool", "Pay", "Receive at least", "Add at most", "Remove",
  // the pool's (or collateral's) token address, printed so the text names exactly one asset (FORMAL_SAFETY C5)
  "Pool token",
  // R3 (M3): BORROW and COLLATERAL (their "Token" line is the asset's address too, FORMAL_SAFETY C5)
  "Borrow", "Collateral", "Use as collateral",
].sort((a, b) => b.length - a.length);

export type ParsedText = { tag: string; lines: Array<{ label: string; value: string }>; get(label: string): string | undefined };

export function parseText(text: string): ParsedText {
  const rows = text.split("\n");
  const tag = (rows[0] ?? "").replace(/^KEEL v1 /, "");
  const lines = rows.slice(1).map((r) => {
    const l = LABELS.find((x) => r === x || r.startsWith(x + " "));
    return l ? { label: l, value: r.slice(l.length).trim() } : { label: r, value: "" };
  });
  return { tag, lines, get: (label) => lines.find((x) => x.label === label)?.value };
}

/** A one-line headline in everyday words, taken from the contract's own text. */
export function headline(p: ParsedText, head?: number): string {
  const amt = p.get("Amount");
  const to = p.get("To");
  switch (p.tag) {
    case "SEND": return `Send ${amt} to ${shortAddr(to ?? "")}`;
    case "WITHDRAW": return `Withdraw ${amt} out of Keel to ${shortAddr(to ?? "")}`;
    case "CREATE PAY LINK": return `Create a pay link for ${amt}`;
    case "OPEN ACCOUNT": return "Open your Keel account";
    case "START SESSION": {
      const until = Number(p.get("Wallet key may act until block"));
      return head && until > head ? `Log in from this browser for about ${blocksToDuration(until - head, BLOCK_SECONDS)}` : "Log in from this browser";
    }
    case "FREEZE": return "Freeze your account";
    case "UNFREEZE": return "Unfreeze your account";
    case "SAVE PAYEE": return `Save ${shortAddr(p.get("Payee") ?? "")} as a payee`;
    case "SET LIMITS": return "Change your limits";
    case "CANCEL": return `Cancel waiting item ${p.get("Cancel held item")}`;
    case "SET SAFE ACCOUNT": return `Set your safe account to ${shortAddr(p.get("Safe account") ?? "")}`;
    case "SWAP": return `Swap ${p.get("Pay")} for at least ${p.get("Receive at least")} (pool ${poolName(p)})`;
    case "ADD LIQUIDITY": { const adds = p.lines.filter((l) => l.label === "Add at most").map((l) => l.value); return `Add at most ${adds.join(" and ")} to the ${poolName(p)} pool`; }
    case "REMOVE LIQUIDITY": return `Take ${p.get("Remove")} out of the ${poolName(p)} pool`;
    case "BORROW": return `Borrow ${p.get("Borrow")} (token ${shortAddr(p.get("Token") ?? "")})`;
    case "COLLATERAL": return `${p.get("Use as collateral") === "YES" ? "Use" : "Stop using"} ${collateralName(p)} as collateral`;
    case "ZAP INTO POOL": return `Put ${p.get("Pay")} into the ${poolName(p)} pool (half is swapped first)`;
    default: return p.tag;
  }
}

/** "fETH/fUSD (token 0x1234…abcd)": the pool's symbols and its token address, as the contract's text gives them. */
function poolName(p: ParsedText): string {
  const tok = p.get("Pool token");
  return tok ? `${p.get("Pool")} (token ${shortAddr(tok)})` : `${p.get("Pool")}`;
}

/** "fBTC (token 0x1234…abcd)" or "fBTC/fUSD pool units (token 0x…)": the collateral and its token's address, from the contract's text. */
function collateralName(p: ParsedText): string {
  const tok = p.get("Pool token") ?? p.get("Token");
  return tok ? `${p.get("Collateral")} (token ${shortAddr(tok)})` : `${p.get("Collateral")}`;
}

/** The address money or authority goes to, if the text names one. */
export function recipientOf(p: ParsedText): string | null {
  const v = p.get("To") ?? p.get("Payee") ?? null;
  return v && /^0x[0-9a-fA-F]{40}$/.test(v) ? v : null;
}
