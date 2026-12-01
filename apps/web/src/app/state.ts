// One hook that reads everything the screens show, from the data module, on a short timer and after every action.
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeelApp } from "./services";
import type { AccountState, Activity, Avail, Balances, Claim, DepositInfo, Held, Overview, Payee, PoolInfo, WalletKeyToday } from "./data/chain";

export type WindowState = null | { untilBlock: bigint; txsLeft: number; valueLeftUqor: bigint; targets: string[] };
export type Snapshot = {
  ready: boolean;
  error: string | null;
  address: string | null;
  head: number;
  account: AccountState | null;
  window: WindowState;
  keyRegistered: boolean | null;
  keyMatches: boolean | null;
  funded: boolean | null;
  overview: Avail<Overview> | null;
  today: Avail<WalletKeyToday> | null;
  held: Avail<Held[]> | null;
  payees: Avail<Payee[]> | null;
  claims: Avail<{ mine: Claim[]; forMe: Claim[] }> | null;
  deposit: Avail<DepositInfo> | null;
  activity: Activity[];
  /** M2: the pools (empty without KeelPools) and the account's holdings per token and per pool position. */
  pools: PoolInfo[];
  balances: Avail<Balances> | null;
};

const EMPTY: Snapshot = { ready: false, error: null, address: null, head: 0, account: null, window: null, keyRegistered: null, keyMatches: null, funded: null, overview: null, today: null, held: null, payees: null, claims: null, deposit: null, activity: [], pools: [], balances: null };

const soft = <T,>(p: Promise<Avail<T>>): Promise<Avail<T>> => p.catch((e: any) => ({ available: false as const, why: `Could not be read right now: ${e?.shortMessage ?? e?.message ?? e}` }));

export async function readSnapshot(app: KeelApp): Promise<Snapshot> {
  if (!app.loaded) return EMPTY; // not ready: this browser's keys are still being read (deep links must survive a reload)
  const address = app.address;
  if (!address) return { ...EMPTY, ready: true };
  const d = app.data;
  const [account, ks, bal] = await Promise.all([d.accountState(address), d.keyStatus(address), d.nativeBalance(address)]);
  const keyMatches = app.approverInfo ? ks.registered && ks.publicKey.toLowerCase() === app.approverInfo.publicKey.toLowerCase() && ks.possessionProven && ks.algorithmId === 1 : null;
  const opened = account.opened;
  const withPools = opened && !!app.manifest.contracts.KeelPools;
  const pools = withPools ? await d.pools().catch(() => []) : [];
  const balances = withPools ? await soft<Balances>(d.balances(address, pools).then((value) => ({ available: true as const, source: "KeelLedger + KeelPools", value }))) : null;
  const overview = opened ? await soft(d.overview(address, { totalUsd: balances?.available ? balances.value.totalUsd : undefined })) : null;
  const balance = overview?.available ? overview.value.balanceUsd : undefined;
  const [win, today, held, payees, claims, deposit, activity] = await Promise.all([
    ks.registered ? app.windowNow() : Promise.resolve(null),
    opened ? soft(d.walletKeyToday(address, balance)) : Promise.resolve(null),
    opened ? soft(d.held(address)) : Promise.resolve(null),
    opened ? soft(d.payees(address)) : Promise.resolve(null),
    opened ? soft(d.claims(address)) : Promise.resolve(null),
    opened ? soft(d.deposit(address)) : Promise.resolve(null),
    opened ? d.activity(address).catch(() => []) : Promise.resolve([]),
  ]);
  return { ready: true, error: null, address, head: account.head, account, window: win, keyRegistered: ks.registered, keyMatches, funded: bal > 0n, overview, today, held, payees, claims, deposit, activity, pools, balances };
}

const JUST_STARTED_MS = 300;

export function useSnapshot(app: KeelApp, everyMs = 4000) {
  const [snap, setSnap] = useState<Snapshot>(EMPTY);
  const current = useRef<{ p: Promise<void>; startedAt: number; applied: Array<() => void> } | null>(null);
  const queued = useRef<Promise<void> | null>(null);
  const queuedApplied = useRef<Array<() => void>>([]);
  // One read at a time. A call made while a read is running waits for ONE follow-up read that starts when the running
  // one ends, so "await refresh()" means "the screen now shows the chain as of my call". The exception: a read that
  // began in the last JUST_STARTED_MS (the one an action's own closing event kicked off) already is that read.
  // onApplied runs in the same tick as the new snapshot is set, so React shows both changes in one render.
  const refresh = useCallback((onApplied?: () => void): Promise<void> => {
    const start = (applied: Array<() => void>): Promise<void> => {
      const run = { startedAt: Date.now(), applied, p: Promise.resolve() };
      run.p = (async () => {
        try {
          const s = await readSnapshot(app);
          setSnap(s);
        } catch (e: any) {
          setSnap((prev) => ({ ...prev, ready: true, error: e?.shortMessage ?? e?.message ?? String(e) }));
        }
        for (const f of run.applied) f();
      })().finally(() => { if (current.current === run) current.current = null; });
      current.current = run;
      return run.p;
    };
    const now = current.current;
    if (!now) return start(onApplied ? [onApplied] : []);
    if (Date.now() - now.startedAt <= JUST_STARTED_MS) { if (onApplied) now.applied.push(onApplied); return now.p; }
    if (onApplied) queuedApplied.current.push(onApplied);
    if (!queued.current) queued.current = now.p.then(() => {
      queued.current = null;
      const applied = queuedApplied.current; queuedApplied.current = [];
      return start(applied);
    });
    return queued.current;
  }, [app]);
  useEffect(() => {
    void refresh();
    const off = app.on(() => void refresh());
    const t = setInterval(() => { if (!current.current) void refresh(); }, everyMs); // the timer never queues behind a read
    return () => { off(); clearInterval(t); };
  }, [app, refresh, everyMs]);
  return { snap, refresh };
}

/** Logged in = open, not frozen, the contract session still runs. */
export const isLoggedIn = (s: Snapshot) => !!s.account && s.account.opened && !s.account.frozen && Number(s.account.sessionUntilBlock) > s.head;

/** A chain timestamp as a wall-clock Date (the chain's clock may differ from this computer's, e.g. on a test chain). */
export const chainTimeToDate = (t: bigint | number, s: Snapshot) => new Date(Date.now() + (Number(t) - (s.account?.chainNow ?? Math.floor(Date.now() / 1000))) * 1000);
