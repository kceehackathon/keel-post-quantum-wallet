// Node-only: read the Diana dev account from .env.local (git-ignored; created by scripts/dev-account.mjs).
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { accountFromKeys } from "./qore-cosmos.mjs";

// KEEL_ENV_FILE (absolute path) overrides the default, e.g. for a second checkout that has no .env.local of its own.
export const ENV_PATH = process.env.KEEL_ENV_FILE || join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env.local");

export function loadEnvLocal() {
  if (!existsSync(ENV_PATH)) return null;
  const env = {};
  for (const line of readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) { const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m) env[m[1]] = m[2]; }
  return env;
}

export function requireDevAccount() {
  const env = loadEnvLocal();
  if (!env?.DIANA_PRIVATE_KEY || !env?.DIANA_MLDSA_SEED) throw new Error("No dev account in .env.local: run `node scripts/dev-account.mjs` first");
  return { privateKey: env.DIANA_PRIVATE_KEY, ...accountFromKeys(env.DIANA_PRIVATE_KEY, env.DIANA_MLDSA_SEED) };
}
