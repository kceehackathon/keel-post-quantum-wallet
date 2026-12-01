/// <reference types="vitest" />
// Keel web: two documents, one build tool.
//   npm run build           -> dist/            index.html + approve.html on ONE origin (local development, demos)
//   npm run build:app       -> dist/app/        the app only; set VITE_APPROVER_ORIGIN to the Approver's origin
//   npm run build:approver  -> dist/approver/   the Approver only; set VITE_APP_ORIGINS to the app's origin(s)
// The two-origin pair is the recommended deployment (README "Hosting"): on one origin, any script that runs on the
// app page can reach the Approver's storage. Nothing in the code changes between the two; only these values do.
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const here = __dirname;
const repoRoot = resolve(here, "../..");

function gitCommit(): string {
  // A hosted build (Vercel, Netlify) is always an exact commit, and the host names it in the environment.
  const hosted = process.env.VERCEL_GIT_COMMIT_SHA || process.env.COMMIT_REF || "";
  if (hosted) return hosted.slice(0, 12);
  try {
    const c = execSync("git rev-parse --short=12 HEAD", { cwd: here, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    const dirty = execSync("git status --porcelain -- .", { cwd: here, stdio: ["ignore", "pipe", "ignore"] }).toString().trim() ? "+changes" : "";
    return c + dirty;
  } catch {
    return "unknown";
  }
}

/**
 * The deployment manifest bundled with BOTH documents (the Approver never takes one from a request). Format:
 * deployments/schema.json, exactly what the deploy script writes. local -> config/local.json (scripts/local-chain.mjs);
 * any other network -> <repo>/deployments/<network>.json; VITE_KEEL_MANIFEST (a path) overrides both.
 */
function manifestPath(network: string, explicit?: string): string {
  const p = explicit ? resolve(here, explicit) : network === "local" ? resolve(here, "config/local.json") : resolve(repoRoot, `deployments/${network}.json`);
  if (!existsSync(p)) throw new Error(`No deployment manifest at ${p}. Build with VITE_KEEL_NETWORK=local (after npm run local:chain), or deploy first (scripts/deploy).`);
  return p;
}

/**
 * The SDK (sdk/keel) lives outside this package. Where the repository root has no node_modules of its own (a hosted
 * build installs only apps/web), its imports of @noble/hashes would stay unresolved, so resolve them from this
 * package. Only the SDK is redirected: ethers keeps its own 1.x copy.
 */
function sdkDeps(): Plugin {
  const sdkDir = resolve(repoRoot, "sdk").split("\\").join("/") + "/";
  return {
    name: "keel-sdk-deps",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!importer || !source.startsWith("@noble/hashes")) return null;
      if (!importer.split("\\").join("/").includes(sdkDir)) return null;
      return this.resolve(source, resolve(here, "src/index.ts"), { skipSelf: true });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, here, "");
  const network = env.VITE_KEEL_NETWORK || "local";
  const lcdTarget = env.KEEL_LCD_TARGET || "https://api-testnet.qore.host";
  const lcdProxy = {
    "/lcd": { target: lcdTarget, changeOrigin: true, secure: true, rewrite: (p: string) => p.replace(/^\/lcd/, "") },
  };
  const pages = {
    app: { index: resolve(here, "index.html") },
    approver: { approve: resolve(here, "approve.html") },
  } as const;
  const input = mode === "app" ? pages.app : mode === "approver" ? pages.approver : { ...pages.app, ...pages.approver };
  // On Vercel each project builds one document, so both use the host's default output folder (dist).
  const outDir = process.env.VERCEL ? "dist" : mode === "app" ? "dist/app" : mode === "approver" ? "dist/approver" : "dist";

  return {
    root: here,
    plugins: [sdkDeps(), react()],
    define: {
      __KEEL_BUILD__: JSON.stringify({ commit: gitCommit(), builtAt: new Date().toISOString(), target: mode === "app" || mode === "approver" ? mode : "both" }),
    },
    resolve: {
      alias: { "@keel/manifest": manifestPath(network, env.VITE_KEEL_MANIFEST) },
      // The SDK lives outside this package and require()s these; resolve every copy to apps/web's own install.
      // (@noble/hashes is NOT deduped: ethers 6 needs its own 1.x copy, the SDK uses 2.x.)
      dedupe: ["ethers", "@noble/post-quantum", "@scure/bip39", "hash-wasm"],
    },
    optimizeDeps: {
      include: ["keel-sdk/app", "keel-sdk/approver", "keel-sdk/shared", "keel-sdk/inpage"],
    },
    server: {
      port: 5173,
      strictPort: true,
      fs: { allow: [repoRoot] },
      proxy: lcdProxy,
    },
    preview: { port: 4173, strictPort: true, proxy: lcdProxy },
    build: {
      outDir,
      emptyOutDir: true,
      manifest: true,
      target: "es2022",
      chunkSizeWarningLimit: 2000,
      commonjsOptions: { include: [/node_modules/, /sdk[\\/]keel/, /vendor[\\/]keel-sdk/], transformMixedEsModules: true },
      rollupOptions: { input },
    },
    test: {
      environment: "node",
      include: ["test/**/*.test.{ts,tsx}"],
      globalSetup: ["test/setup/global.ts"],
      setupFiles: ["test/setup/each.ts"],
      testTimeout: 120_000,
      hookTimeout: 240_000,
      fileParallelism: false,
      server: { deps: { external: [/sdk[\\/]keel/, /keel-sdk/, /scripts[\\/]lib/] } },
    },
  };
});
