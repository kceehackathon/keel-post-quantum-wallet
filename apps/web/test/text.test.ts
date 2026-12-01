// The Approver's reading of the contract's signing texts, checked against the repo's golden texts (the exact bytes the
// contract prints). Every text that names a token prints its address (FORMAL_SAFETY C5); the headline shows it too.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { headline, parseText } from "../src/approver/text";

const golden = (n: string) => readFileSync(fileURLToPath(new URL(`../../../test/app/render/golden/${n}.txt`, import.meta.url)), "utf8").replace(/\r\n/g, "\n");
const read = (n: string) => parseText(golden(n));

describe("approver text: token address lines", () => {
  it("text.swap_names_pool_token", () => {
    const p = read("SWAP");
    expect(p.get("Pool token")).toBe("0x52908400098527886E0F7030069857D2E4169EE7");
    expect(headline(p)).toContain("token 0x5290…9EE7");
  });
  it("text.borrow_names_token", () => {
    const p = read("BORROW");
    expect(p.tag).toBe("BORROW");
    expect(p.get("Borrow")).toBe("1250.00 fUSD");
    expect(p.get("Token")).toBe("0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB");
    expect(headline(p)).toBe("Borrow 1250.00 fUSD (token 0xdbF0…C6FB)");
  });
  it("text.collateral_names_token_and_direction", () => {
    const pool = read("COLLATERAL_POOL");
    expect(pool.get("Collateral")).toBe("fBTC/fUSD pool units");
    expect(pool.get("Use as collateral")).toBe("NO");
    expect(headline(pool)).toBe("Stop using fBTC/fUSD pool units (token 0x8617…070D) as collateral");
    const tok = read("COLLATERAL");
    expect(tok.get("Token")).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(headline(tok)).toMatch(/^(Use|Stop using) f\w+ \(token 0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}\) as collateral$/);
  });
});
