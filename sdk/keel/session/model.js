"use strict";
// MODEL session provider: a LOCAL SIMULATION of QoreChain's PQC key registration and EVM windows for Hardhat tests
// and the thief demo (ARCHITECTURE 3.4, test L2). IT IS NOT THE CHAIN. Nothing here is broadcast; no Cosmos node is
// involved. What it models, from DEPLOY_RUNBOOK 2.3-2.5 and the D71 bounds:
//   - registration needs a valid ML-DSA-87 possession proof over the chain's exact possession text;
//   - a window needs a valid ML-DSA-87 co-signature by the REGISTERED key over the real hybrid v2 sign bytes, built by
//     scripts/lib/qore-cosmos.mjs exactly as the in-page provider builds them (W2 as hoped);
//   - while open, an EVM tx is admitted only if block <= untilBlock, txs are left, the recipient is a listed target
//     (internal calls are NOT modelled: W4 is open) and value + gasLimit x maxFeePerGas fits the remaining value;
//   - registering, opening or closing consumes the account sequence (= EVM nonce) only if `onWindowTx` is given (tests
//     use it to send a real Hardhat tx and so reproduce the nonce trap).
const { keccak_256 } = require("@noble/hashes/sha3.js");
const { hex, utf8, equal } = require("../bytes");
const pqkey = require("../pqkey");
const cosmos = require("./cosmos");
const { checkWindowArgs, ProviderError } = require("./provider");

const LABEL = "MODEL (local simulation of QoreChain windows; not the chain)";
const WEI_PER_UQOR = 10n ** 12n;
let qcPromise = null;
/** The browser-safe Cosmos encoder (ESM), loaded on first use. */
const qoreCosmos = () => (qcPromise ??= import("./qore-cosmos.mjs"));

class ModelSessionProvider {
  /**
   * @param {object} o
   * @param {() => Promise<number|bigint>} o.getBlockNumber block source (e.g. hre.ethers.provider.getBlockNumber)
   * @param {(address: string, fn: (privateKeyHex: string) => Promise<any>) => Promise<any>} o.withPrivateKey wallet key access
   *   (needed only to build the AuthInfo/SignDoc the Approver decodes; nothing is broadcast)
   * @param {string} [o.chainId] Cosmos chain id the sign bytes name (default "keel-local-model")
   * @param {(address: string, what: "register"|"open"|"close") => Promise<void>} [o.onWindowTx] simulate the sequence/nonce advance
   */
  constructor(o) {
    this.id = "model";
    this.isModel = true;
    this.label = LABEL;
    this.getBlockNumber = o.getBlockNumber;
    this.withPrivateKey = o.withPrivateKey;
    this.chainId = o.chainId ?? "keel-local-model";
    this.onWindowTx = o.onWindowTx ?? null;
    this.advancesEvmNonce = !!o.onWindowTx;
    this.keys = new Map(); // address(lower) -> public key
    this.windows = new Map(); // address(lower) -> window
    this.sequences = new Map();
    this.log = [];
  }

  capabilities() { return { registerKey: true, openWindow: true, closeWindow: true, queryWindow: true }; }

  async _block() { return BigInt(await this.getBlockNumber()); }
  _seq(a) { return this.sequences.get(a.toLowerCase()) ?? 0n; }
  _txHash(kind, address) { return hex(keccak_256(utf8(`model/${kind}/${address.toLowerCase()}/${this._seq(address)}/${this.log.length}`))); }

  async registerKey({ address, pqPublicKey, proveOwnership }) {
    const a = address.toLowerCase();
    if (this.keys.has(a)) {
      if (equal(this.keys.get(a), pqPublicKey)) return { txHash: null, alreadyRegistered: true };
      throw new ProviderError("KeyRegistered", "a different key is registered for this account");
    }
    const qc = await qoreCosmos();
    const pop = qc.popSignBytes({ chainId: this.chainId, account: cosmos.qorOf(address), publicKey: pqPublicKey });
    const proof = await proveOwnership(pop);
    if (!pqkey.verify(proof, pop, pqPublicKey)) throw new ProviderError("BadPossession", "possession proof does not verify (model)");
    this.keys.set(a, pqPublicKey);
    if (this.onWindowTx) await this.onWindowTx(address, "register");
    const txHash = this._txHash("register", address);
    this.log.push({ kind: "register", address, txHash });
    this.sequences.set(a, this._seq(a) + 1n);
    return { txHash };
  }

  async _hybrid(address, messages, coSign, display) {
    const a = address.toLowerCase();
    const pk = this.keys.get(a);
    if (!pk) throw new ProviderError("NoPqKey", "no key registered (model)");
    const qc = await qoreCosmos();
    const built = await this.withPrivateKey(address, async (privateKey) =>
      qc.buildTx({ privateKey, pqc: null, messages, fee: qc.feeFor(400_000), sequence: this._seq(a), accountNumber: 0n, chainId: this.chainId }));
    const signBytes = qc.hybridSignBytesV2(this.chainId, built.bodyBytes, built.authInfoBytes);
    const sig = await coSign(signBytes, display);
    if (!pqkey.verify(sig, signBytes, pk)) throw new ProviderError("BadHybridSignature", "window co-signature does not verify under the registered key (model)");
    this.sequences.set(a, this._seq(a) + 1n);
    return signBytes;
  }

  async openWindow(args) {
    checkWindowArgs(args);
    const { address, blocks, maxTxs, maxValueUqor, allowedTargets, coSign } = args;
    const qc = await qoreCosmos();
    const msg = qc.msgOpenEVMWindow({ sender: cosmos.qorOf(address), blocks, maxTxs, maxValue: maxValueUqor, allowedTargets });
    await this._hybrid(address, [msg], coSign, { blocks, maxTxs, maxValueUqor, allowedTargets });
    if (this.onWindowTx) await this.onWindowTx(address, "open");
    const opened = await this._block();
    const w = { openedAtBlock: opened, untilBlock: opened + BigInt(blocks), txsLeft: maxTxs, valueLeftUqor: maxValueUqor, targets: allowedTargets.map((t) => t.toLowerCase()) };
    this.windows.set(address.toLowerCase(), w); // a new window replaces the old one
    const txHash = this._txHash("open", address);
    this.log.push({ kind: "open", address, txHash, window: { ...w } });
    return { txHash, openedAtBlock: w.openedAtBlock, untilBlock: w.untilBlock };
  }

  async closeWindow({ address, coSign }) {
    const qc = await qoreCosmos();
    await this._hybrid(address, [qc.msgCloseEVMWindow({ sender: cosmos.qorOf(address) })], coSign, { close: true });
    if (this.onWindowTx) await this.onWindowTx(address, "close");
    this.windows.delete(address.toLowerCase());
    const txHash = this._txHash("close", address);
    this.log.push({ kind: "close", address, txHash });
    return { txHash };
  }

  async queryWindow({ address }) {
    const w = this.windows.get(address.toLowerCase());
    if (!w || (await this._block()) > w.untilBlock || w.txsLeft <= 0) return null;
    return { untilBlock: w.untilBlock, txsLeft: w.txsLeft, valueLeftUqor: w.valueLeftUqor, targets: [...w.targets] };
  }

  /**
   * Model admission of an EVM tx (what the chain's ante handler would decide). Consumes one tx and the value on
   * success; throws ProviderError("OutsideWindow") otherwise. `blockNumber` = the block it would be included in.
   */
  async admit({ from, to, value = 0n, gasLimit, maxFeePerGas, blockNumber }) {
    const w = this.windows.get(String(from).toLowerCase());
    const b = blockNumber !== undefined ? BigInt(blockNumber) : (await this._block()) + 1n;
    if (!w) throw new ProviderError("OutsideWindow", "no window is open for this account (model)");
    if (b > w.untilBlock) throw new ProviderError("OutsideWindow", `window ended at block ${w.untilBlock} (model)`);
    if (w.txsLeft <= 0) throw new ProviderError("OutsideWindow", "no transactions left in the window (model)");
    if (!to || !w.targets.includes(String(to).toLowerCase())) throw new ProviderError("OutsideWindow", `recipient ${to} is not an allowed target (model)`);
    const costWei = BigInt(value) + BigInt(gasLimit ?? 0n) * BigInt(maxFeePerGas ?? 0n);
    const costUqor = (costWei + WEI_PER_UQOR - 1n) / WEI_PER_UQOR;
    if (costUqor > w.valueLeftUqor) throw new ProviderError("OutsideWindow", "window value exhausted (model)");
    w.txsLeft -= 1;
    w.valueLeftUqor -= costUqor;
    return true;
  }

  /** Wrap a wallet signer so every sendTransaction must first pass {@link admit}. */
  wrapSigner(signer, { maxFeePerGas = 0n } = {}) {
    const model = this;
    return {
      address: signer.address,
      provider: signer.provider,
      getAddress: async () => signer.address,
      async sendTransaction(tx) {
        await model.admit({ from: signer.address, to: tx.to, value: tx.value ?? 0n, gasLimit: tx.gasLimit ?? 0n, maxFeePerGas: tx.maxFeePerGas ?? maxFeePerGas });
        return signer.sendTransaction(tx);
      },
    };
  }
}

module.exports = { ModelSessionProvider, LABEL };
