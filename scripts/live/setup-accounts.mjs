// Create and fund the throwaway test accounts used by the gates (Diana testnet). Re-runnable: funds only what is low.
//   victim : registered ML-DSA-87 key, NEVER given a window (W2, W3)
//   unreg  : funded, never registered (W2 control)
// Funding is a hybrid-signed Cosmos MsgSend from the dev account (no EVM window used).
//   node scripts/live/setup-accounts.mjs
import { devAccount, liveAccount, cosmosTx, msgSend, uqor, register, pqcAccount, guardChain, record, show } from "./lib/live.mjs";

await guardChain();
const dev = devAccount();
const want = { victim: 2_000_000n, unreg: 500_000n };
const out = { devBefore: String(await uqor(dev.qor)), accounts: {} };
for (const [name, amount] of Object.entries(want)) {
  const a = liveAccount(name);
  const bal = await uqor(a.qor);
  const entry = { evm: a.evm, qor: a.qor, before: String(bal) };
  if (bal < amount) entry.fund = await cosmosTx(dev, [msgSend({ from: dev.qor, to: a.qor, amount: amount - bal })], { pqcSecretKey: dev.pqc.secretKey, label: `fund ${name}` });
  if (name === "victim") entry.register = await register(a);
  entry.after = String(await uqor(a.qor));
  const p = await pqcAccount(a.qor);
  entry.pqc = p ? { key_type: p.key_type, possession_proven: p.possession_proven, created_at_height: p.created_at_height } : null;
  out.accounts[name] = entry;
}
out.devAfter = String(await uqor(dev.qor));
show(out);
record("setup-accounts", out);
