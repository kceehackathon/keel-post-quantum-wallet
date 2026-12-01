import { useState } from "react";
import { explain, type Explained } from "../shared/errors";
import { useApp } from "./App";

/** Run one user action: busy flag, plain-words failure (never hidden), refresh afterwards. */
export function useAction() {
  const { app, refresh } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Explained | null>(null);
  const [done, setDone] = useState<string | null>(null);
  async function run<T>(fn: () => Promise<T>, ok?: (r: T) => string | null): Promise<T | undefined> {
    setBusy(true); setError(null); setDone(null);
    let doneText: string | null = null;
    try {
      const r = await fn();
      doneText = ok ? ok(r) : null;
      return r;
    } catch (e) {
      let x = explain(e);
      // LimitExceeded(8) means either the daily total or "8 items already waiting": the pending count tells them apart.
      if (x.code === "LimitExceeded.total" && app.address) {
        try { x = explain(e, { pendingOutflows: await app.data.pendingOutflows(app.address) }); } catch { /* keep the daily-total reading */ }
      }
      setError(x);
      return undefined;
    } finally {
      // Stay busy until the screen has re-read the chain (at most 20 s), so a finished action is never shown with
      // the state from before it and its button cannot be pressed a second time by mistake. The "done" line appears
      // in the same render as the fresh numbers and the free button.
      const finish = () => { setDone(doneText); setBusy(false); };
      await Promise.race([refresh(finish).catch(() => {}), new Promise((r) => setTimeout(r, 20_000))]);
      finish();
    }
  }
  return { busy, error, done, run, setError, setDone };
}
