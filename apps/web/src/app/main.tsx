// Entry of the APP document (index.html). It must never import anything under src/approver/ or the SDK's
// Approver-only modules (lint rule in eslint.config.js; bundle check in test/bundle.test.ts).
import React from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { App } from "./App";
import { KeelApp } from "./services";

const app = new KeelApp();
app.load().catch((e) => console.error(e));
createRoot(document.getElementById("root")!).render(<App app={app} />);
