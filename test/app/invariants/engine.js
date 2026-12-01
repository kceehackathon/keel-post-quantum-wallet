"use strict";
// Execution engine of the invariant campaign: sending transactions (every outcome recorded per selector), strong-key
// signing exactly as the Approver does (render -> ML-DSA-87 -> register the verified triple), event decoding, time
// control, coverage (direct per selector, and internal frames through debug_traceTransaction's callTracer).
const hre = require("hardhat");
const { ethers } = hre;
const sdk = require("../../../sdk");
const { authIndex, keyOf } = require("../helpers/sign");

const rpc = (m, p = []) => hre.network.provider.send(m, p);

/** Contract name -> Interface, for every contract the campaign talks to. */
function interfaces(sys) {
  const art = (n) => new ethers.Interface(hre.artifacts.readArtifactSync(n).abi);
  const out = {
    KeelAccounts: sys.accounts.interface, KeelAccountsExt: art("KeelAccountsExt"), KeelPolicy: sys.policy.interface, KeelLedger: sys.ledger.interface,
    KeelPools: sys.pools.interface, KeelCredit: sys.credit.interface, ClaimDesk: sys.desk.interface, KeelParams: sys.params.interface,
    WQOR: sys.wqor.interface,
    DepositBox: art("DepositBox"), DepositBoxFactory: sys.factory.interface, ERC20: art("KeelTestToken"), KeelRender: sys.render.interface,
    MockPqcPrecompile: art("MockPqcPrecompile"),
  };
  return out;
}

class Engine {
  constructor(sys) {
    this.sys = sys;
    this.ifs = interfaces(sys);
    this.byAddr = new Map();
    const reg = (addr, name) => this.byAddr.set(addr.toLowerCase(), name);
    reg(sys.accounts.target, "KeelAccounts"); reg(sys.ext.target, "KeelAccountsExt"); reg(sys.policy.target, "KeelPolicy");
    reg(sys.ledger.target, "KeelLedger"); reg(sys.pools.target, "KeelPools"); reg(sys.credit.target, "KeelCredit"); reg(sys.desk.target, "ClaimDesk");
    reg(sys.params.target, "KeelParams");
    reg(sys.wqor.target, "WQOR"); reg(sys.factory.target, "DepositBoxFactory"); reg(sys.render.target, "KeelRender");
    for (const t of sys.tokens.slice(0, 3)) reg(t.target, "ERC20");
    reg(sdk.mock.A01, "MockPqcPrecompile"); reg(sdk.mock.A02, "MockPqcPrecompile");
    // coverage: key "Contract.fn" -> {attempts, ok, errors{}}
    this.cov = new Map();
    this.internal = new Map(); // "Contract.fn" -> count of successful internal frames
    this.traceEvery = 0; // 0 = never; n = trace every n-th successful tx
    this.okCount = 0;
    this.nonceBase = 1_000_000;
    this.gasMax = new Map();
    this.texts = new Map(); // rendered text -> canonical calldata (without the signature) (I8 at run time)
    this.textCollisions = [];
  }

  regBox(addr) { this.byAddr.set(addr.toLowerCase(), "DepositBox"); }
  regToken(addr) { this.byAddr.set(addr.toLowerCase(), "ERC20"); }

  covKey(to, data) {
    const name = this.byAddr.get(String(to).toLowerCase()) ?? "EOA";
    if (!data || data === "0x") return `${name}.<value>`;
    const sel = data.slice(0, 10);
    let fn = null;
    const tryIf = (iface) => { try { const f = iface.getFunction(sel); return f ? f.name : null; } catch (_) { return null; } };
    if (name === "KeelAccounts") fn = tryIf(this.ifs.KeelAccounts) ?? tryIf(this.ifs.KeelAccountsExt);
    else if (this.ifs[name]) fn = tryIf(this.ifs[name]);
    return `${name}.${fn ?? sel}`;
  }

  bump(key, ok, err, gas) {
    let c = this.cov.get(key);
    if (!c) { c = { attempts: 0, ok: 0, errors: {} }; this.cov.set(key, c); }
    c.attempts++;
    if (ok) c.ok++;
    else c.errors[err] = (c.errors[err] ?? 0) + 1;
    if (ok && gas !== undefined) { const g = this.gasMax.get(key) ?? 0n; if (gas > g) this.gasMax.set(key, gas); }
  }

  errName(e) {
    const m = String(e?.message ?? e);
    const a = m.match(/custom error '([A-Za-z0-9_]+)/);
    if (a) return a[1];
    const d = m.match(/return data: (0x[0-9a-fA-F]*)/);
    if (d) {
      try { const p = this.sys.errIface.parseError(d[1]); if (p) return p.name; } catch (_) { /* unknown */ }
      return d[1] === "0x" ? "EmptyRevert" : `Unknown(${d[1].slice(0, 10)})`;
    }
    if (/reverted with reason string '([^']*)'/.test(m)) return "Reason:" + m.match(/reverted with reason string '([^']*)'/)[1];
    if (/panic code (0x[0-9a-f]+)/.test(m)) return "Panic" + m.match(/panic code (0x[0-9a-f]+)/)[1];
    if (/without a reason/.test(m)) return "EmptyRevert";
    if (/out of gas|Transaction ran out of gas/i.test(m)) return "OutOfGas";
    if (/invalid opcode/i.test(m)) return "InvalidOpcode";
    return "Err:" + m.slice(0, 80).replace(/\s+/g, " ");
  }

  async latest() { const b = await rpc("eth_getBlockByNumber", ["latest", false]); return { t: Number(BigInt(b.timestamp)), n: Number(BigInt(b.number)) }; }

  /** Send one transaction. Returns {ok, err, receipt, gas, key, events}. Reverted transactions are mined (Hardhat). */
  async send(wallet, to, data, o = {}) {
    const key = o.key ?? this.covKey(to, data);
    if (o.at) { const l = await this.latest(); if (o.at > l.t) await rpc("evm_setNextBlockTimestamp", ["0x" + o.at.toString(16)]); }
    let r;
    try {
      const resp = await wallet.sendTransaction({ to, data: data ?? "0x", value: o.value ?? 0n, gasLimit: o.gasLimit ?? 15_000_000 });
      r = await resp.wait();
    } catch (e) {
      const err = this.errName(e);
      this.bump(key, false, err);
      return { ok: false, err, key };
    }
    const ok = r.status === 1;
    this.bump(key, ok, ok ? null : "status0", r.gasUsed);
    const events = ok ? this.decode(r) : [];
    if (ok) {
      this.okCount++;
      if (this.traceEvery && this.okCount % this.traceEvery === 0) await this.trace(r.hash);
    }
    return { ok, err: ok ? null : "status0", receipt: r, gas: r.gasUsed, key, events };
  }

  decode(r) {
    const out = [];
    for (const log of r.logs) {
      const name = this.byAddr.get(log.address.toLowerCase());
      const iface = name === "KeelAccounts" ? this.ifs.KeelAccounts : this.ifs[name];
      if (!iface) continue;
      try { const p = iface.parseLog(log); if (p) out.push({ c: name, name: p.name, args: p.args, address: log.address }); } catch (_) { /* not ours */ }
    }
    return out;
  }

  async trace(hash) {
    let t;
    try { t = await rpc("debug_traceTransaction", [hash, { tracer: "callTracer" }]); } catch (_) { return; }
    const walk = (f, depth) => {
      if (depth > 0 && !f.error && f.input && f.input.length >= 10) {
        const k = this.covKey(f.to, f.input);
        this.internal.set(k, (this.internal.get(k) ?? 0) + 1);
      }
      for (const c of f.calls ?? []) walk(c, depth + 1);
    };
    walk(t, 0);
  }

  // ------------------------------------------------------------------ strong-key signatures

  nextNonce() { return BigInt(++this.nonceBase); }

  /**
   * Calldata for KeelAccounts.fn signed for `account` (the text the contract renders). `key` = the ML-DSA key used
   * (the account's own one = a valid signature; any other = forged). Returns {data, text}.
   */
  async signFor(account, fn, args, { key, nonce, deadlineBlock } = {}) {
    const c = this.sys.accounts;
    const frag = c.interface.getFunction(fn);
    const idx = authIndex(frag);
    const callArgs = [...args];
    const l = await this.latest();
    const auth = { nonce: nonce ?? this.nextNonce(), deadlineBlock: deadlineBlock ?? BigInt(l.n + 100), sig: "0x" };
    callArgs[idx] = auth;
    const empty = c.interface.encodeFunctionData(frag, callArgs);
    let text;
    try { text = ethers.getBytes(await c.render(account, empty)); } catch (e) { return { data: empty, text: null, renderErr: this.errName(e) }; }
    this.noteText(text, empty);
    if (this.sibling) {
      for (const alt of this.sibling(fn, callArgs)) {
        const altCall = c.interface.encodeFunctionData(frag, alt);
        let t2;
        try { t2 = ethers.getBytes(await c.render(account, altCall)); } catch (_) { continue; }
        if (ethers.hexlify(t2) === ethers.hexlify(text)) this.textCollisions.push({ text: Buffer.from(text).toString("utf8"), a: empty, b: altCall });
      }
    }
    const kp = key ?? keyOf(account);
    if (!kp) return { data: empty, text };
    const sig = sdk.sign(text, kp.secretKey, { deterministic: true });
    await sdk.mock.registerVerified(this.sys.mocks.verifyMock, kp.publicKey, sig, text);
    callArgs[idx] = { ...auth, sig: sdk.hex(sig) };
    return { data: c.interface.encodeFunctionData(frag, callArgs), text };
  }

  /** I8 at run time: two different calls (signature bytes excluded) must never render to the same text. */
  noteText(text, emptyCall) {
    const k = ethers.hexlify(text);
    const prev = this.texts.get(k);
    if (prev === undefined) { this.texts.set(k, emptyCall); return; }
    if (prev !== emptyCall) this.textCollisions.push({ text: Buffer.from(text).toString("utf8"), a: prev, b: emptyCall });
  }

  // ------------------------------------------------------------------ time

  /** Advance to timestamp T (absolute) with blocks at about 1.433 s each (sessions and deadlines are block based). */
  async timeTo(T) {
    const l = await this.latest();
    if (T <= l.t) { await rpc("hardhat_mine", ["0x1"]); return; }
    const dt = T - l.t;
    const n = Math.max(0, Math.floor(dt / 1.433) - 1);
    if (n > 0) await rpc("hardhat_mine", ["0x" + n.toString(16), "0x1"]);
    const l2 = await this.latest();
    if (T > l2.t) { await rpc("evm_setNextBlockTimestamp", ["0x" + T.toString(16)]); await rpc("hardhat_mine", ["0x1"]); } else await rpc("hardhat_mine", ["0x1"]);
  }
}

module.exports = { Engine, rpc, interfaces };
