"use strict";
// Off-chain mirror of contracts/base/Tickets.sol: index-bound hash tickets in a Merkle tree (n = 32 bytes).
const { keccak_256 } = require("@noble/hashes/sha3.js");
const { cat, be, utf8 } = require("./bytes");

const keccak = (...p) => keccak_256(cat(...p));

class TicketTree {
  /**
   * @param {{seed: Uint8Array, treeId: Uint8Array, chainId: bigint|number, height?: number}} o
   *   seed: 32-byte secret; treeId: 16 public bytes; height: default 10 (1,024 leaves). Built eagerly.
   */
  constructor({ seed, treeId, chainId, height = 10 }) {
    this.seed = seed; this.treeId = treeId; this.chainId = BigInt(chainId); this.h = height;
    let lvl = [];
    for (let i = 0; i < 1 << height; i++) lvl.push(this.leaf(i, this.x(i)));
    this.levels = [lvl];
    for (let l = 1; l <= height; l++) {
      const prev = this.levels[l - 1], cur = [];
      for (let i = 0; i < prev.length / 2; i++) cur.push(this.node(l, i, prev[2 * i], prev[2 * i + 1]));
      this.levels.push(cur);
    }
    this.root = this.levels[height][0];
  }
  /** The secret ticket for index i. */
  x(i) { return keccak(utf8("QDAY/TKT-PRF/v1"), this.seed, be(this.chainId, 32), this.treeId, be(i, 8)); }
  leaf(i, x) { return keccak(utf8("QDAY/TKT/v1"), be(this.chainId, 32), this.treeId, be(i, 8), x); }
  node(level, idx, l, r) { return keccak(utf8("QDAY/TKN/v1"), be(this.chainId, 32), this.treeId, be(level, 1), be(idx, 8), l, r); }
  /** Sibling path for index i, leaf level first (h * 32 bytes). */
  path(i) { const parts = []; for (let l = 0; l < this.h; l++) parts.push(this.levels[l][(i >> l) ^ 1]); return cat(...parts); }
}

module.exports = { TicketTree };
