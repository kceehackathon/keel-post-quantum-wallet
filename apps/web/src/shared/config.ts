// Build-time configuration, identical code for every deployment. Only these values change between a same-origin
// build (local development, demos) and the recommended two-origin build (README "Hosting").
//   VITE_KEEL_NETWORK     local | diana-m1 | ...  (which deployments/<network>.json is bundled; default local)
//   VITE_EVM_RPC          the EVM JSON-RPC endpoint (it sends CORS headers, so the page calls it directly; D72)
//   VITE_LCD              base path of the Cosmos LCD rewrite (default /lcd; the LCD sends no CORS headers)
//   VITE_APPROVER_ORIGIN  app build: the Approver's origin. Empty = the same origin as the app (phase 1)
//   VITE_APP_ORIGINS      Approver build: comma-separated app origins it answers. Empty = its own origin
import manifestJson from "@keel/manifest";

declare const __KEEL_BUILD__: { commit: string; builtAt: string; target: string };

const env = (import.meta as any).env ?? {};
const network: string = env.VITE_KEEL_NETWORK || "local";
const isLocal = network === "local";

/** Diana's measured block time (DEPLOY_RUNBOOK 1: 1.433 s average over 1,000 blocks). */
export const BLOCK_SECONDS = 1.433;
/** Diana's measured max fee per gas that ethers sets (DEPLOY_RUNBOOK 1: 212.5 gwei); the window budget is charged at this. */
export const MAX_FEE_PER_GAS_WEI = 212_500_000_000n;

/** The organisers' fest test tokens on Diana (they come only from the official faucet, which needs a sign-in). */
export const FEST_TOKENS = Object.freeze({ fUSD: "0x97143B771D34ddb9130b807b135Ae675A5a963CA", fETH: "0x02292293c13880a26242690eb70a0e42B8E91c28", fBTC: "0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A" });
export const FEST_FAUCET = "https://dashboard.qorechain.io/faucet";
export const isOfficialFestToken = (a: string) => Object.values(FEST_TOKENS).some((t) => t.toLowerCase() === String(a).toLowerCase());

export const config = Object.freeze({
  network,
  isLocal,
  manifestJson: manifestJson as any,
  evmRpc: (env.VITE_EVM_RPC as string) || (isLocal ? "http://127.0.0.1:8545" : "https://evm-testnet.qore.host"),
  lcd: (env.VITE_LCD as string) || "/lcd",
  approverOrigin: ((env.VITE_APPROVER_ORIGIN as string) || "").replace(/\/+$/, ""),
  appOrigins: ((env.VITE_APP_ORIGINS as string) || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean),
  build: typeof __KEEL_BUILD__ !== "undefined" ? __KEEL_BUILD__ : { commit: "test", builtAt: "", target: "test" },
});

/** Where the Approver document lives, as seen from the app. */
export function approverLocation(selfOrigin: string): { origin: string; url: string; sameOrigin: boolean } {
  const origin = config.approverOrigin || selfOrigin;
  return { origin, url: origin + "/approve.html", sameOrigin: origin === selfOrigin };
}

/** Which app origins the Approver answers. */
export function allowedAppOrigins(selfOrigin: string): string[] {
  return config.appOrigins.length ? config.appOrigins : [selfOrigin];
}
