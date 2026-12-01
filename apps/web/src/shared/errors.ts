// Refusals in plain words. A failed action is never hidden: the screen shows what happened in everyday words and
// keeps the chain's own text behind "Details". The table itself is the SDK's (sdk/keel/errors.js): every Keel
// contract error, PhaseNotDeployed, and the chain's admission refusals read by their TEXT (LIVE_GATES W6: code 27
// covers several different refusals), each with a stable code.
import sdk from "keel-sdk/shared";

export type Explained = { code: string; title: string; plain: string; detail: string; kind: "refused" | "declined" | "network" | "error" };

const APP_ONLY: Record<string, [Explained["kind"], string, string]> = {
  SheetFirst: ["refused", "Set your recovery sheet first", "Without a recovery sheet, Keel keeps your balance at 50 fUSD or less. Make the sheet on the Safety page, then come back."],
  SafeKeyMissing: ["refused", "Your safe account isn't registered yet", "Keel can only commit a safe account that has its own key on QoreChain. Register it first, or open now without the sheet."],
  NoBrowserWallet: ["refused", "No wallet found in this browser", "Open this page in a browser where the wallet that controls the safe address is installed, then try again."],
  WrongNetwork: ["refused", "The wallet is on another network", "Switch the wallet to this deployment's network, then try again."],
  WrongAddress: ["refused", "The wallet is using a different address", "Switch the wallet to the safe address named on this page, then try again."],
  KeeperCredits: ["refused", "Credited automatically", "On QoreChain, Keel's keeper credits deposits by itself, usually within about a minute. Nothing to do here."],
};

/** Explain any error from a send, a chain read, the Approver or the session provider. */
export function explain(e: any, ctx: { pendingOutflows?: number } = {}): Explained {
  const own = APP_ONLY[e?.code];
  if (own) return { code: e.code, kind: own[0], title: own[1], plain: own[2], detail: String(e?.message ?? e) };
  const x = sdk.errors.explainError(e, ctx);
  return { code: x.code, title: x.title, plain: x.plain, detail: x.detail, kind: x.kind };
}

export const limitName = (which: number): string => sdk.errors.limitName(which);
