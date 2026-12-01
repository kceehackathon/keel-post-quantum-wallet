// Entry of the APPROVER document (approve.html). It holds the Approver key; the app document cannot import it.
import React from "react";
import { createRoot } from "react-dom/client";
import sdk from "keel-sdk/approver";
import "../shared/styles.css";
import "./approver.css";
import { allowedAppOrigins, config } from "../shared/config";
import { ApproverApp } from "./ApproverApp";
import { APPROVER_DOCUMENT_MARKER, ApproverController } from "./controller";

const root = createRoot(document.getElementById("root")!);

if (window.top !== window.self) {
  // Never run inside a frame: a page could overlay or click through the approval screen.
  root.render(<p style={{ color: "#fff", padding: 20 }}>The Keel Approver refuses to run inside another page.</p>);
} else {
  const manifest = sdk.deployments.parseManifest(config.manifestJson);
  const c = new ApproverController({ manifest, store: sdk.walletkey.idbStore("keel-approver"), rpcUrls: [config.evmRpc] });
  const origins = allowedAppOrigins(window.location.origin);
  // Public facts go only to the opener, only on the pinned app origin(s) (protocol "facts" message).
  const postSetup = (msg: any) => { try { c.endpoint?.pushFacts(msg); } catch (e) { console.error(e); } };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") c.seeds.onHidden(); });
  (document.documentElement as any).dataset.doc = APPROVER_DOCUMENT_MARKER;
  c.load()
    .then(() => c.listen(window, origins))
    .catch((e) => root.render(<p style={{ color: "#fff", padding: 20 }}>This Approver cannot start: {String(e.message ?? e)}</p>));
  root.render(<ApproverApp c={c} postSetup={postSetup} />);
}
