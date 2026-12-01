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
    try {
      const r = await fn();
      setDone(ok ? ok(r) : null);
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
      setBusy(false);
      await refresh().catch(() => {});
    }
  }
  return { busy, error, done, run, setError, setDone };
}
