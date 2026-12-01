// R2 (read-only): pqcVerify (0x...0a01) by eth_call over 350-1,024-byte ASCII messages, deterministic and hedged
// ML-DSA-87 signatures by the dev account's key. Also: tampered signature, wrong message, and eth_estimateGas per call.
//   node scripts/live/r2-pqcverify-cleartext-350-1024.mjs
import { AbiCoder, hexlify, concat } from "ethers";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { devAccount, rpc, evmHeight, record, show } from "./lib/live.mjs";
import { asciiMessage } from "./lib/messages.mjs";

const dev = devAccount();
const enc = (pk, sig, m) => concat(["0xf52bde0a", AbiCoder.defaultAbiCoder().encode(["bytes", "bytes", "bytes"], [pk, sig, m])]);
const call = async (data) => { const r = await rpc("eth_call", [{ to: "0x0000000000000000000000000000000000000a01", data }, "latest"]); return r.result ?? r.error; };
const est = async (data) => { const r = await rpc("eth_estimateGas", [{ to: "0x0000000000000000000000000000000000000a01", data }]); return r.result ? Number(BigInt(r.result)) : r.error; };
const out = { gate: "R2", block: String(await evmHeight()), pkBytes: dev.pqc.publicKey.length, rows: [] };
for (const len of [350, 512, 700, 1024]) {
  const m = asciiMessage(len, `R2-${len}`);
  for (const mode of ["deterministic", "hedged"]) {
    const sig = ml_dsa87.sign(m, dev.pqc.secretKey, mode === "deterministic" ? { extraEntropy: false } : {});
    if (!ml_dsa87.verify(sig, m, dev.pqc.publicKey)) throw new Error("local verify failed");
    const bad = Uint8Array.from(sig); bad[100] ^= 1;
    const m2 = Uint8Array.from(m); m2[len - 5] ^= 1;
    const data = enc(dev.pqc.publicKey, sig, m);
    out.rows.push({ len, mode, calldataBytes: (data.length - 2) / 2, valid: await call(data), estimateGas: await est(data), tamperedSig: await call(enc(dev.pqc.publicKey, sig.length ? bad : sig, m)), wrongMessage: await call(enc(dev.pqc.publicKey, sig, m2)) });
  }
}
show(out);
console.log("results ->", record("r2", out));
