"use strict";
const { expect } = require("chai");
const { sdk, det, testKey, flipBit } = require("../helpers");

describe("sdk/pq: ML-DSA-87 keys and signatures", function () {
  const kp = testKey("pq-a");
  const msg = sdk.utf8("hello qday");

  it("keygen from a seed is reproducible and has the ML-DSA-87 sizes", () => {
    const again = testKey("pq-a");
    expect(sdk.hex(again.publicKey)).to.equal(sdk.hex(kp.publicKey));
    expect(kp.publicKey.length).to.equal(sdk.PK_LEN);
    expect(kp.publicKey.length).to.equal(2592);
    expect(sdk.hex(testKey("pq-b").publicKey)).to.not.equal(sdk.hex(kp.publicKey));
  });

  it("keygen without a seed produces distinct random keys; a wrong-size seed is refused", () => {
    expect(sdk.hex(sdk.keygen().publicKey)).to.not.equal(sdk.hex(sdk.keygen().publicKey));
    expect(() => sdk.keygen(new Uint8Array(31))).to.throw(RangeError);
  });

  it("deterministic signing is reproducible, 4,627 bytes, and verifies", () => {
    const s1 = sdk.sign(msg, kp.secretKey, { deterministic: true });
    const s2 = sdk.sign(msg, kp.secretKey, { deterministic: true });
    expect(sdk.hex(s1)).to.equal(sdk.hex(s2));
    expect(s1.length).to.equal(sdk.SIG_LEN);
    expect(s1.length).to.equal(4627);
    expect(sdk.verify(s1, msg, kp.publicKey)).to.equal(true);
  });

  it("hedged signing gives different valid signatures for the same message (signatures are not unique)", () => {
    const h1 = sdk.sign(msg, kp.secretKey);
    const h2 = sdk.sign(msg, kp.secretKey);
    const d = sdk.sign(msg, kp.secretKey, { deterministic: true });
    expect(sdk.hex(h1)).to.not.equal(sdk.hex(h2));
    expect(sdk.hex(h1)).to.not.equal(sdk.hex(d));
    for (const s of [h1, h2]) expect(sdk.verify(s, msg, kp.publicKey)).to.equal(true);
  });

  it("verify rejects a tampered signature, a different message, a different key, and malformed input", () => {
    const s = sdk.sign(msg, kp.secretKey, { deterministic: true });
    expect(sdk.verify(flipBit(s), msg, kp.publicKey)).to.equal(false);
    expect(sdk.verify(s, sdk.utf8("hello qdaY"), kp.publicKey)).to.equal(false);
    expect(sdk.verify(s, msg, testKey("pq-b").publicKey)).to.equal(false);
    expect(sdk.verify(s.slice(1), msg, kp.publicKey)).to.equal(false);
    expect(sdk.verify(s, msg, kp.publicKey.slice(1))).to.equal(false);
  });

  it("byte helpers: be() is big-endian and range checked; hex/unhex round-trip", () => {
    expect(sdk.hex(sdk.be(258, 4))).to.equal("0x00000102");
    expect(() => sdk.be(256, 1)).to.throw(RangeError);
    expect(() => sdk.be(-1, 4)).to.throw(RangeError);
    const b = det("bytes", 16);
    expect(sdk.hex(sdk.unhex(sdk.hex(b)))).to.equal(sdk.hex(b));
  });
});
