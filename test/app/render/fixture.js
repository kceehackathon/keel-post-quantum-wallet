"use strict";
// P03 render fixture: asset registry mock, KeelRender (local chain) and a Diana-id harness, the JS context that
// mirrors them, calldata builders from the frozen IKeelAccounts ABI, and a seeded random call generator.
const { ethers, sdk, testKey } = require("../../helpers");
const ct = require("../../../sdk/keel/cleartext");
const rj = require("../../../sdk/keel/render");
const { Rng, U256 } = require("../p02/rng");

const iface = new ethers.Interface(require("../../../artifacts/contracts/app/interfaces/IKeelAccounts.sol/IKeelAccounts.json").abi);
const ADDR = {
  app: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
  account: "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
  fusd: "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB",
  feth: "0x52908400098527886E0F7030069857D2E4169EE7",
  to: "0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb",
};
// ids 0-3 are the launch assets; 4-7 exercise the formatter's edges (7 has a symbol the renderer must refuse)
const ASSETS = [
  { token: ADDR.fusd, symbol: "fUSD", decimals: 6 },
  { token: ADDR.feth, symbol: "fETH", decimals: 18 },
  { token: "0x8617E340B3D01FA5F11F306F4090FD50E238070D", symbol: "fBTC", decimals: 8 },
  { token: "0x27b1fdb04752bbc536007a920d24acb045561c26", symbol: "WQOR", decimals: 18 },
  { token: "0x00000000000000000000000000000000000000aa", symbol: "Z0", decimals: 0 },
  { token: "0xffffffffffffffffffffffffffffffffffffffff", symbol: "MAX~", decimals: 255 },
  { token: "0x1111111111111111111111111111111111111111", symbol: "D77", decimals: 77 },
  { token: "0x2222222222222222222222222222222222222222", symbol: "bad sym", decimals: 6 },
];

/** Deploy the registry, the renderers and the batch helper; register OPEN keys with the status mock. */
async function deployRender(mocks, { openKeys = 4 } = {}) {
  const reg = await (await ethers.getContractFactory("AssetRegistryMock")).deploy();
  for (const a of ASSETS) await (await reg.list(a.token, a.symbol, a.decimals)).wait();
  const local = await (await ethers.getContractFactory("KeelRender")).deploy(await reg.getAddress());
  const diana = await (await ethers.getContractFactory("KeelRenderChainHarness")).deploy(await reg.getAddress(), 9800);
  const batch = await (await ethers.getContractFactory("RenderBatch")).deploy();
  const keys = new Map();
  const keyed = [];
  for (let i = 0; i < openKeys; i++) {
    const acct = i === 0 ? ADDR.account : ethers.getAddress(ethers.dataSlice(ethers.id("p03/open/" + i), 12));
    const kp = testKey("p03/golden/open" + (i === 0 ? "" : "/" + i));
    await sdk.mock.registerKey(mocks.statusMock, acct, kp.publicKey);
    keys.set(acct.toLowerCase(), ethers.keccak256(kp.publicKey));
    keyed.push(acct);
  }
  const ctx = (chainId) => ({
    chainId,
    assetInfo: (id) => { const a = ASSETS[id]; if (!a) throw new rj.RenderError("UnknownAsset", `asset ${id}`); return a; },
    keyHashOf: (a) => { const h = keys.get(a.toLowerCase()); if (!h) throw new rj.RenderError("NoPqKey", a); return h; },
  });
  return { reg, local, diana, batch, keys, keyed, ctx };
}

const auth = (nonce, deadline, sig = "0x") => [nonce, deadline, sig];
/** Calldata of an IKeelAccounts function. */
const encode = (fn, args) => iface.encodeFunctionData(fn, args);
const asText = (hex) => ct.toText(ethers.getBytes(hex));

/** Run the JS renderer, mapping its refusals to [false, code]. */
function jsRender(ctx, app, account, data) {
  try { return [true, rj.render(ctx, app, account, data)]; } catch (e) {
    if (e instanceof rj.RenderError || e instanceof ct.ClearTextError) return [false, e.code];
    throw e;
  }
}

/** A random signed R1 call: { fn, app, account, data }. */
function randomCall(rng, keyed) {
  const fn = rng.pick(Object.keys(rj.SIGNATURES));
  const app = rng.address();
  let account = rng.address();
  const nonce = rng.u256();
  const deadline = rng.int(8) === 0 ? (1n << 64n) - 1n : rng.int(8) === 1 ? 0n : rng.big(64);
  const sigLen = rng.pick([0, 0, 4627, 1, 33]);
  const a = auth(nonce, deadline, rng.hex(sigLen));
  const assetId = () => (rng.int(10) === 0 ? rng.int(256) : rng.int(rng.int(3) === 0 ? 8 : 4));
  const amount = () => rng.u256();
  const h32 = () => (rng.int(4) === 0 ? ethers.ZeroHash : rng.hex(32));
  const addrOrZero = () => (rng.int(4) === 0 ? ethers.ZeroAddress : rng.address());
  const u128 = () => rng.u256() & ((1n << 128n) - 1n);
  let args;
  switch (fn) {
    case "open": if (rng.int(6) !== 0) account = rng.pick(keyed); args = [h32(), addrOrZero(), a]; break;
    case "startSession": args = [rng.int(8) === 0 ? (1n << 64n) - 1n : rng.big(64), a]; break;
    case "freezeFor": args = [rng.int(10) === 0 ? rng.address() : account, a]; break;
    case "unfreeze": args = [a]; break;
    case "send": args = [rng.address(), assetId(), amount(), rng.int(2), h32(), a]; break;
    case "withdraw": args = [rng.address(), assetId(), amount(), rng.int(2), a]; break;
    case "createLink": args = [assetId(), amount(), h32(), a]; break;
    case "savePayee": args = [rng.address(), h32(), a]; break;
    case "setLimits": args = [[u128(), u128(), u128(), u128(), u128()], a]; break;
    case "cancel": args = [rng.u256(), a]; break;
    case "cancelFor": args = [rng.int(10) === 0 ? rng.address() : account, rng.u256(), a]; break;
    case "setSafeAccount": args = [rng.address(), h32(), a]; break;
    default: throw new Error(fn);
  }
  return { fn, app, account, data: encode(fn, args) };
}

/** Render `calls` on chain in batches; returns [{ok, text}] (text as 0x hex). */
async function renderOnChain(batch, renderer, calls, size = 300) {
  const out = [];
  const r = await renderer.getAddress();
  for (let i = 0; i < calls.length; i += size) {
    const c = calls.slice(i, i + size);
    const [ok, txt] = await batch.renderMany(r, c.map((x) => x.app), c.map((x) => x.account), c.map((x) => x.data));
    for (let k = 0; k < c.length; k++) out.push({ ok: ok[k], text: txt[k] });
  }
  return out;
}

module.exports = { iface, ADDR, ASSETS, deployRender, auth, encode, asText, jsRender, randomCall, renderOnChain, Rng, U256 };
