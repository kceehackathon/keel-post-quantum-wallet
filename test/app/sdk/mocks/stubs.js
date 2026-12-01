"use strict";
// TEST ONLY. A stub of the Cosmos LCD routes the in-page provider uses (DEPLOY_RUNBOOK 2-3), recording every
// broadcast. Nothing leaves the process.
const { b64, unb64 } = require("../../../../sdk/keel/bytes");

/**
 * @param {{accountNumber?: bigint, sequence?: bigint, height?: number, window?: object}} [o]
 * @returns {{fetch: Function, broadcasts: Uint8Array[], urls: string[], register: (pk: Uint8Array) => void}}
 */
function stubLcd(o = {}) {
  const state = { pk: null, broadcasts: [], urls: [], n: 0 };
  const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });
  async function fetch(url, init = {}) {
    state.urls.push(url);
    const p = url.replace(/^\/lcd/, "");
    if (init.method === "POST" && p === "/cosmos/tx/v1beta1/txs") {
      const body = JSON.parse(init.body);
      state.broadcasts.push(unb64(body.tx_bytes));
      return json(200, { tx_response: { code: 0, txhash: "HASH" + state.broadcasts.length } });
    }
    let m;
    if ((m = p.match(/^\/cosmos\/tx\/v1beta1\/txs\/(HASH\d+)$/))) return json(200, { tx_response: { code: 0, txhash: m[1], height: String(o.height ?? 1000) } });
    if (p.startsWith("/cosmos/auth/v1beta1/accounts/")) return json(200, { account: { "@type": "/cosmos.auth.v1beta1.BaseAccount", account_number: String(o.accountNumber ?? 7n), sequence: String(o.sequence ?? 3n) } });
    if (p.startsWith("/qorechain/pqc/v1/account/")) return state.pk ? json(200, { account: { public_key: b64(state.pk), key_type: "hybrid", possession_proven: true } }) : json(404, { code: 5, message: "not found" });
    if (p.startsWith("/qorechain/pqc/v1/evm_window/")) return json(200, o.window ?? { found: true, live: true, remaining_blocks: "15000", remaining_txs: "120", remaining_value: "12000000", allowed_targets: [], native_only: false });
    if (p === "/cosmos/base/tendermint/v1beta1/blocks/latest") return json(200, { block: { header: { height: String(o.height ?? 1000) } } });
    return json(404, { message: "no route " + p });
  }
  return { fetch, broadcasts: state.broadcasts, urls: state.urls, register: (pk) => { state.pk = pk; } };
}

module.exports = { stubLcd };
