// One fresh local Hardhat node for the whole test run (port 8555, so it never touches a dev node on 8545), with the
// stand-ins deployed: the M1 system (inject("manifest"), as before) and, beside it on the same node, the M2 system
// with seeded, warm pools (inject("manifestM2")).
import { startNode, deployLocal } from "../../scripts/local-chain.mjs";

export default async function setup({ provide }: any) {
  const port = 8555;
  const { child, url } = await startNode({ port, quiet: true });
  const { manifest } = await deployLocal({ rpc: url, write: false });
  const m2 = await deployLocal({ rpc: url, write: false, milestone: "M2" });
  provide("manifest", manifest);
  provide("manifestM2", m2.manifest);
  provide("rpc", url);
  return () => { child.kill(); };
}
