// e2e.lcd_rewrite_reachable: the browser reaches the Cosmos LCD through the page's own origin at /lcd/* (D72). In
// development that is Vite's proxy; in production the static host's rewrite (public/_redirects, vercel.json). The
// upstream here is a local stand-in for https://api-testnet.qore.host (no public network in tests).
import { afterAll, describe, expect, it } from "vitest";
import http from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer, preview, build } from "vite";

const WEB = resolve(__dirname, "..");

describe("lcd rewrite", () => {
  const seen: string[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.url!);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ block: { header: { height: "10924660" } }, path: req.url }));
  });
  afterAll(() => new Promise<void>((r) => upstream.close(() => r())));

  it("e2e.lcd_rewrite_reachable", async () => {
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    process.env.KEEL_LCD_TARGET = `http://127.0.0.1:${(upstream.address() as any).port}`;
    const path = "/cosmos/base/tendermint/v1beta1/blocks/latest";
    // Development server.
    const dev = await createServer({ configFile: resolve(WEB, "vite.config.ts"), root: WEB, server: { port: 0, strictPort: false }, logLevel: "error" });
    await dev.listen();
    try {
      const url = dev.resolvedUrls!.local[0].replace(/\/$/, "");
      const r = await fetch(url + "/lcd" + path).then((x) => x.json());
      expect(r.block.header.height).toBe("10924660");
      expect(seen.at(-1)).toBe(path); // "/lcd" stripped, the rest passed through unchanged
    } finally {
      await dev.close();
    }
    // Production preview of the built output (same rewrite).
    await build({ configFile: resolve(WEB, "vite.config.ts"), root: WEB, build: { outDir: "test/.tmp/lcd-preview" }, logLevel: "error" });
    const pv = await preview({ configFile: resolve(WEB, "vite.config.ts"), root: WEB, build: { outDir: "test/.tmp/lcd-preview" }, preview: { port: 0, strictPort: false }, logLevel: "error" });
    try {
      const url = pv.resolvedUrls!.local[0].replace(/\/$/, "");
      const r = await fetch(url + "/lcd" + path + "?x=1").then((x) => x.json());
      expect(r.path).toBe(path + "?x=1");
    } finally {
      await new Promise<void>((r) => pv.httpServer.close(() => r()));
    }
    // The static hosts' rewrite rules are shipped with the build.
    expect(readFileSync(resolve(WEB, "public/_redirects"), "utf8")).toMatch(/^\/lcd\/\*\s+https:\/\/api-testnet\.qore\.host\/:splat\s+200$/m);
    const v = JSON.parse(readFileSync(resolve(WEB, "vercel.json"), "utf8"));
    expect(v.rewrites).toContainEqual({ source: "/lcd/:path*", destination: "https://api-testnet.qore.host/:path*" });
  });
});
