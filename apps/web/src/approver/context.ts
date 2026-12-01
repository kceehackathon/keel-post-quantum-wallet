// "Not part of what you sign" (A3.3 step 5): facts the Approver fetches ITSELF, from its own RPC endpoint and its own
// storage, to help the person judge the request. Nothing here comes from the requesting page. It can also BLOCK an
// approval: a recovery sheet tip or safe account that this Approver did not create is refused outright, because whoever
// holds that sheet could move the whole account.
import { Contract, ZeroAddress, ZeroHash, getAddress } from "ethers";
import sdk from "keel-sdk/approver";
import { BLOCK_SECONDS } from "../shared/config";
import { blocksToDuration, qor, shortAddr, usd } from "../shared/format";
import { lookalikesOf } from "../shared/lookalike";
import { parseText, recipientOf } from "./text";

const { ABI, PQC_KEY_STATUS_ADDRESS } = sdk.abi;

export type Fact = { label: string; value: string; tone?: "ok" | "warn" | "bad" };
export type ItemContext = { facts: Fact[]; warnings: string[]; block: string | null };
export type RequestContext = { items: ItemContext[]; head: number | null };
export type SheetRecord = { sheetTip: string; safeAccount: string; safePublicKey?: string; createdAt: string } | null;

export async function fetchContext(screen: any, deps: { manifest: any; provider: any; known: string[]; sheet: SheetRecord; ownPkHash: string }): Promise<RequestContext> {
  const { manifest, provider, known, sheet } = deps;
  let head: number | null = null;
  try { head = Number(await provider.getBlockNumber()); } catch { /* offline: facts below say so */ }
  const keyStatus = new Contract(PQC_KEY_STATUS_ADDRESS, ABI.PQC_KEY_STATUS, provider);
  const lensAddr = manifest.contracts.KeelLens;
  const lensLive = lensAddr ? (await provider.getCode(lensAddr).catch(() => "0x")) !== "0x" : false;
  const items: ItemContext[] = [];
  for (const it of screen.items) {
    const facts: Fact[] = [];
    const warnings: string[] = [];
    let block: string | null = null;
    if (it.kind === "evm-call") {
      const p = parseText(it.text);
      const to = recipientOf(p);
      if (to) {
        try {
          const [registered, alg, , proven] = await keyStatus.pqcKeyStatus(to);
          facts.push(registered && Number(alg) === 1 && proven
            ? { label: "Recipient's post-quantum key", value: "registered on QoreChain (ML-DSA-87)", tone: "ok" }
            : { label: "Recipient's post-quantum key", value: "none, so not a Keel account (outside addresses often have none)", tone: "warn" });
        } catch {
          facts.push({ label: "Recipient's post-quantum key", value: "could not be read right now", tone: "warn" });
        }
        const look = lookalikesOf(to, [...known, ...(sheet ? [sheet.safeAccount] : [])]);
        for (const k of look) warnings.push(`Look-alike address: ${shortAddr(to)} starts and ends like ${shortAddr(k)}, which you used before, but it is a DIFFERENT address. Compare every character.`);
        const seen = known.some((k) => k.toLowerCase() === to.toLowerCase());
        facts.push({ label: "This address", value: seen ? "approved before in this Approver" : "first time in this Approver", tone: seen ? "ok" : undefined });
      }
      if (["SEND", "WITHDRAW", "CREATE PAY LINK"].includes(p.tag)) {
        try {
          // KeelLens when this deployment has it, else KeelPolicy.allowancesOf directly (the same numbers).
          const al = lensLive
            ? (await new Contract(lensAddr, ABI.IKeelLens, provider).accountView(screen.account)).allowances
            : await new Contract(manifest.contracts.KeelPolicy, ABI.IKeelPolicy, provider).allowancesOf(screen.account);
          facts.push({ label: "Instant to new people today", value: `${usd(BigInt(al.qStrangerDay))} fUSD left; above that it waits 24 hours and can be cancelled` });
          facts.push({ label: "All sending today", value: `${usd(BigInt(al.totalDay))} fUSD left` });
        } catch { facts.push({ label: "Today's limits", value: "could not be read right now", tone: "warn" }); }
      }
      if (["SWAP", "ADD LIQUIDITY", "ZAP INTO POOL"].includes(p.tag)) {
        try {
          const al = await new Contract(manifest.contracts.KeelPolicy, ABI.IKeelPolicy, provider).allowancesOf(screen.account);
          facts.push({ label: "Your Approver's loss allowance today", value: `${usd(BigInt(al.qStrangerDay))} fUSD left. What this could lose at the token's lowest or highest price since listing counts here; above it, the contract refuses (split it across days).` });
        } catch { facts.push({ label: "Today's limits", value: "could not be read right now", tone: "warn" }); }
        if (p.tag !== "SWAP") facts.push({ label: "Price risk", value: "a pool holds both tokens: if the price moves, you can end up with less than if you had kept them" });
      }
      if (p.tag === "OPEN ACCOUNT" || p.tag === "SET SAFE ACCOUNT") {
        const tip = p.get("Recovery sheet tip");
        const safe = p.get("Safe account");
        const setsNothing = (tip === undefined || tip === "none" || tip === ZeroHash) && (safe === undefined || safe === "none" || safe === ZeroAddress);
        if (setsNothing) facts.push({ label: "Recovery sheet", value: "none is being set. You can add one later.", tone: "warn" });
        else if (!sheet) block = "This would set a recovery sheet or safe account, but this Approver never made one. Whoever holds that sheet could move your whole account. Approving is disabled.";
        else if ((tip && tip.toLowerCase() !== sheet.sheetTip.toLowerCase()) || (safe && safe !== "none" && getAddress(safe) !== getAddress(sheet.safeAccount))) block = "The recovery sheet or safe account here is NOT the one this Approver made with you. Whoever holds that sheet could move your whole account. Approving is disabled.";
        else facts.push({ label: "Recovery sheet", value: `matches the sheet you made in this Approver on ${sheet.createdAt.slice(0, 10)}`, tone: "ok" });
      }
      if (p.tag === "OPEN ACCOUNT") {
        const k = p.get("Key");
        facts.push(k && k.toLowerCase() === deps.ownPkHash.toLowerCase() ? { label: "Key being pinned", value: "this Approver's own key", tone: "ok" } : { label: "Key being pinned", value: "NOT this Approver's key", tone: "bad" });
      }
      if (p.tag === "START SESSION" && head !== null) {
        const until = Number(p.get("Wallet key may act until block"));
        facts.push({ label: "Login length", value: `about ${blocksToDuration(Math.max(0, until - head), BLOCK_SECONDS)} (until block ${until}; the chain is at ${head})` });
      }
    } else if (it.kind === "window-open" && it.window) {
      const w = it.window;
      facts.push({ label: "What this allows", value: `this browser's wallet key may send up to ${w.maxTxs} transactions, only to Keel's ${w.targets.length} contracts, for about ${blocksToDuration(Number(w.blocks), BLOCK_SECONDS)}, paying at most ${qor(BigInt(w.maxValueUqor))} in fees` });
      facts.push({ label: "Checked by this Approver", value: "length ≤ 17,280 blocks, ≤ 200 transactions, ≤ 20 QOR, and exactly the contracts of its own deployment list", tone: "ok" });
    } else if (it.kind === "window-close") {
      facts.push({ label: "What this does", value: "ends this browser's chain login; the wallet key can't send anything afterwards" });
    } else if (it.kind === "register-key") {
      facts.push({ label: "Checked by this Approver", value: "the key in this text is this Approver's own key, for your own account", tone: "ok" });
    }
    items.push({ facts, warnings, block });
  }
  return { items, head };
}
