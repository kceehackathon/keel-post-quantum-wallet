// jsdom has no crypto.subtle; the SDK needs WebCrypto. Use Node's (the same API the browser has).
import { webcrypto } from "node:crypto";
import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from "node:util";

// jsdom's TextEncoder returns Uint8Arrays of another realm, which fail `instanceof Uint8Array` in the SDK (a browser
// has one realm, so this is a test-environment fix only).
// The same for the typed arrays themselves: restore Node's Uint8Array (the one Buffer, crypto and the SDK use).
const NodeU8 = Object.getPrototypeOf(Buffer.prototype).constructor;
if (globalThis.Uint8Array !== NodeU8) Object.defineProperty(globalThis, "Uint8Array", { value: NodeU8, configurable: true, writable: true });
Object.defineProperty(globalThis, "TextEncoder", { value: NodeTextEncoder, configurable: true, writable: true });
Object.defineProperty(globalThis, "TextDecoder", { value: NodeTextDecoder, configurable: true, writable: true });

if (!(globalThis as any).crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}
