"use strict";
// TEST ONLY. A small model of browser windows and postMessage, enough to test the Approver transports in Node:
// - win.open(url) creates a window on url's origin whose `opener` is a proxy to the opening window;
// - proxy.postMessage(data, targetOrigin) is DROPPED unless targetOrigin is "*" or equals the target's current origin
//   (HTML: "if targetOrigin is not '*' and does not match the target's origin, return"), then dispatched
//   asynchronously with event.origin = the SENDER's origin and event.source = a stable proxy back to the sender;
// - data is structured-cloned.
// Proxies are cached per (target, sender) pair, so `event.source === win.open(...)` holds as for real WindowProxies.

class FakeWorld {
  constructor() { this.pages = new Map(); this.windows = []; }
  /** Register the "page script" run when a window is opened at `url` (absolute). */
  page(url, onLoad) { this.pages.set(url, onLoad); }
  window(origin, opts = {}) { const w = new FakeWindow(this, origin, opts); this.windows.push(w); return w; }
}

class FakeWindow {
  constructor(world, origin, { opener = null, url = origin + "/" } = {}) {
    this.world = world; this.location = { origin, href: url }; this.listeners = new Set(); this.closed = false;
    this._proxies = new Map(); this.opener = opener; this.delivered = [];
  }
  addEventListener(type, fn) { if (type === "message") this.listeners.add(fn); }
  removeEventListener(type, fn) { if (type === "message") this.listeners.delete(fn); }
  /** A WindowProxy for `target` as seen from this window. */
  proxyTo(target) {
    if (!this._proxies.has(target)) {
      const sender = this;
      this._proxies.set(target, {
        get closed() { return target.closed; },
        postMessage(data, targetOrigin) {
          if (targetOrigin !== "*" && targetOrigin !== target.location.origin) return; // dropped, as browsers do
          const ev = { data: structuredClone(data), origin: sender.location.origin, source: target.proxyTo(sender) };
          setImmediate(() => { target.delivered.push(ev); for (const l of [...target.listeners]) l(ev); });
        },
      });
    }
    return this._proxies.get(target);
  }
  open(url) {
    const abs = /^https?:\/\//.test(url) ? url : this.location.origin + url;
    const origin = abs.match(/^https?:\/\/[^/]+/)[0];
    const w = this.world.window(origin, { url: abs });
    w.opener = w.proxyTo(this);
    const onLoad = this.world.pages.get(abs);
    if (onLoad) setImmediate(() => onLoad(w));
    return this.proxyTo(w);
  }
  /** Simulate navigation of this window to another origin (its WindowProxy stays the same object). */
  navigate(origin) { this.location = { origin, href: origin + "/" }; }
}

module.exports = { FakeWorld, FakeWindow };
