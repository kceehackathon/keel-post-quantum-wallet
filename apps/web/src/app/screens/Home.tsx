import React from "react";
import { useApp } from "../App";
import { useAction } from "../useAction";
import { BLOCK_SECONDS, FEST_FAUCET, MAX_FEE_PER_GAS_WEI, config, isOfficialFestToken } from "../../shared/config";
import { blocksToDuration, qor, shortAddr, tokenAmt, usd, whenWords } from "../../shared/format";
import { Details, Failure, Meter, Notice, Pill, Tip, Unavailable, figureStyle } from "../../shared/ui";
import { heldKindWords, type Held } from "../data/chain";
import { chainTimeToDate, isLoggedIn } from "../state";

/** Window fee budget per action, from the measured gas of each kind (LIVE_GATES W7) at 212.5 gwei. */
const UQOR_PER_GAS = Number(MAX_FEE_PER_GAS_WEI) / 1e12;
export const BUDGET = { strongGas: 420_000, everydayGas: 140_000 };

export function sessionBudget(win: { valueLeftUqor: bigint; txsLeft: number }, lastGasLimit?: bigint) {
  const perEveryday = Math.ceil((lastGasLimit && lastGasLimit < 300_000n ? Number(lastGasLimit) : BUDGET.everydayGas) * UQOR_PER_GAS);
  const perStrong = Math.ceil(BUDGET.strongGas * UQOR_PER_GAS);
  const left = Number(win.valueLeftUqor);
  const everyday = Math.min(win.txsLeft, Math.floor(left / perEveryday));
  const strong = Math.min(win.txsLeft, Math.floor(left / perStrong));
  return { everyday, strong, low: everyday < 10 || win.txsLeft < 10 };
}

/** How many activity rows Home shows (the newest first). */
const ACTIVITY_ROWS = 14;

/** Money and items on the left, what the wallet key may do and how to add money on the right (DESIGN.md, layout). */
export function Home() {
  return (
    // DOM order is the phone's reading (and tab) order; the grid places it in two columns on wide screens.
    <div className="home">
      <Balance />
      <WalletKeyBox />
      <Waiting />
      <div className="home-side">
        <SessionCard />
        <AddMoney />
      </div>
      <ActivityCard />
    </div>
  );
}

function Balance() {
  const { app, snap, go } = useApp();
  const act = useAction();
  const a = snap.account!;
  const loggedIn = isLoggedIn(snap);
  const ov = snap.overview;
  const d = app.data.fusdDecimals;
  const pooled = !!snap.balances?.available;
  return (
    <section className="card o-balance" aria-labelledby="bal">
      {act.error && <Failure e={act.error} />}
      <div className="head">
        <h2 id="bal" className="label">Your balance</h2>
        {ov?.available && (
          <Tip label="How your balance is counted" align="start">
            {pooled && <span>Each token counts at its pool's price right now (the middle price, no fee). A pool position counts at what taking it out would return now.</span>}
            <span>Savings earn interest only while someone borrows. Until someone does, they earn nothing{pooled ? "; pool positions earn swap fees (Earn)" : ""}.</span>
            <span>Figures are <span>read from {ov.source.startsWith("KeelLens") ? "KeelLens" : "KeelLedger"}</span>, on chain.</span>
          </Tip>
        )}
      </div>
      {ov?.available ? (
        <>
          <div className="balance num" data-testid="balance" style={figureStyle(usd(ov.value.balanceUsd, d), "fUSD")}>{usd(ov.value.balanceUsd, d)}<small>fUSD</small></div>
          {pooled ? <Holdings /> :<p className="muted">In Keel's fUSD savings: <b className="num">{usd(ov.value.supplyFusd, d)} fUSD</b></p>}
        </>
      ) : (
        <Unavailable what="Balance and savings" why={ov && !ov.available ? ov.why : "Reading…"} />
      )}
      <div className="btn-row">
        <button className="btn" onClick={() => go("/send")} disabled={!loggedIn}>Send</button>
        {app.manifest.contracts.KeelPools && <button className="btn secondary" onClick={() => go("/swap")}>Swap</button>}
        {app.manifest.contracts.KeelPools && <button className="btn secondary" onClick={() => go("/earn")}>Earn</button>}
        {!loggedIn && !a.frozen && <button className="btn secondary" disabled={act.busy} onClick={() => act.run(() => app.client!.login())}>Log in from this browser</button>}
      </div>
    </section>
  );
}

/**
 * M2: every listed token the account holds and every pool position, each with its fUSD value at its pool's current
 * price (fUSD at face value). The balance above is exactly the sum of these rows.
 */
function Holdings() {
  const { app, snap } = useApp();
  const d = app.data.fusdDecimals;
  const b = snap.balances!.available ? snap.balances!.value : null;
  if (!b) return null;
  const rows = b.assets.filter((x) => x.amount > 0n || x.assetId === 0);
  return (
    <>
      <div className="table-wrap">
      <table className="holdings" data-testid="holdings">
        <thead><tr><th scope="col">Asset</th><th scope="col">Amount</th><th scope="col">Value (fUSD)</th></tr></thead>
        <tbody>
          {rows.map((x) => (
            <tr key={"a" + x.assetId} data-testid={`holding-${x.symbol}`}>
              <th scope="row">{x.symbol}</th>
              <td className="num">{tokenAmt(x.amount, x.decimals)}</td>
              <td className="num" data-testid="worth">{x.valueUsd === null ? "no price" : usd(x.valueUsd, d)}</td>
            </tr>
          ))}
          {b.positions.map((p) => (
            <tr key={"p" + p.pool} data-testid={`holding-pool-${p.symbol}`}>
              <th scope="row">{p.symbol}/fUSD pool</th>
              <td className="num">{tokenAmt(p.amountX, p.decimals)} {p.symbol} + {usd(p.amountU, d)} fUSD</td>
              <td className="num" data-testid="worth">{usd(p.valueUsd, d)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot><tr><th scope="row">Total</th><td /><td className="num" data-testid="holdings-total">{usd(b.totalUsd, d)}</td></tr></tfoot>
      </table>
      </div>
      {b.unpriced.length > 0 && <p className="hint">No price yet for {b.unpriced.join(", ")}, so not counted.</p>}
    </>
  );
}

/**
 * "Add money": the deposit address (DepositBoxFactory.boxOf). D28: until a recovery sheet is set, the app keeps the
 * balance at 50 fUSD or less (the contract cannot enforce this; the app does, by not offering more).
 */
function AddMoney() {
  const { app, snap } = useApp();
  const act = useAction();
  const dep = snap.deposit;
  const ov = snap.overview;
  const d = app.data.fusdDecimals;
  const sheetSet = ov?.available ? !!(ov.value.sheetTip || (ov.value.safeAccount && !/^0x0+$/.test(ov.value.safeAccount))) : false;
  const balance = ov?.available ? ov.value.balanceUsd : null;
  const cap = 50n * 10n ** BigInt(d);
  const capped = !sheetSet && (balance === null || balance >= cap);
  const testAmount = 1_000n * 10n ** BigInt(d);
  return (
    <section className="card o-add" aria-labelledby="add">
      <div className="head">
        <h2 id="add">Add money</h2>
        <Tip label="How adding money works">
          <span>This address is yours alone. Send fUSD to it on QoreChain; a keeper credits it to your balance for everyone, usually within a minute.</span>
        </Tip>
      </div>
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title="Added">{act.done}</Notice>}
      {!dep ? <p className="muted" role="status">Reading…</p> : !dep.available ? <Unavailable what="Your deposit address" why={dep.why} /> : capped ? (
        <Notice tone="warn" title="Set your recovery sheet first">Until it's set, Keel keeps your balance at 50 fUSD or less. Make it on the Safety page.</Notice>
      ) : (
        <>
          <p className="hint">Send fUSD on QoreChain to your deposit address:</p>
          <p className="address" data-testid="deposit-address">{dep.value.box}</p>
          {dep.value.waiting > 0n && (
            <Notice tone="info" title="Waiting to be credited">
              <span className="num">{usd(dep.value.waiting, d)} fUSD</span> has arrived and isn't in your balance yet.
              {app.bridge
                ? <div className="btn-row"><button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.creditDeposit(), () => "Credited.")}>Credit it now</button></div>
                : <p className="small" data-testid="keeper-credits">It's credited automatically, usually within a minute.</p>}
            </Notice>
          )}
          {!sheetSet && <p className="hint">Until your recovery sheet is set, add at most {usd(cap - (balance ?? 0n), d)} fUSD more.</p>}
          {config.isLocal && app.bridge && (
            <div className="btn-row">
              <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.getTestFusd(testAmount), (n) => `${usd(n, d)} test fUSD sent to your deposit address and credited.`)}>Get test fUSD</button>
              {app.manifest.contracts.KeelPools && app.manifest.tokens.fETH && sheetSet && (
                <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.getTestToken("fETH", 10n ** BigInt(app.manifest.tokens.fETH.decimals)), () => "1 test fETH sent to your deposit address and credited.")}>Get test fETH</button>
              )}
            </div>
          )}
          {!config.isLocal && (isOfficialFestToken(app.manifest.tokens.fUSD.address)
            ? <p className="hint">Get test fUSD from the <a href={FEST_FAUCET} target="_blank" rel="noreferrer noopener">QoreChain faucet</a> (sign-in, once a day), then send it here.</p>
            : <p className="hint" data-testid="test-fusd-hint">This fUSD is Keel's own <b>test token</b> (no value). The demo host's faucet sends it here.</p>)}
        </>
      )}
    </section>
  );
}

function WalletKeyBox() {
  const { snap, app } = useApp();
  const a = snap.account!;
  const loggedIn = isLoggedIn(snap);
  const d = app.data.fusdDecimals;
  const t = snap.today;
  const pools = !!app.manifest.contracts.KeelPools;
  return (
    <section className="card allowance o-today" aria-labelledby="wk" data-testid="wallet-key-box">
      <div className="head">
        <h2 id="wk">Daily allowance <span className="muted">(wallet key only)</span></h2>
        <Tip label="What the wallet key and the Approver are">
          <span>Your <b>wallet key</b> is the everyday key in this browser. It works only while you're logged in, and only up to these amounts each day.</span>
          <span>Anything bigger needs your <b>Approver</b>: your second, post-quantum key, in its own window.</span>
        </Tip>
      </div>
      {a.frozen ? (
        <p className="nothing"><b>Nothing.</b> Your account is frozen until you unfreeze it with your Approver.</p>
      ) : !loggedIn ? (
        <p className="nothing"><b>Nothing.</b> You're logged out, so the wallet key can't move anything, even if someone has it.</p>
      ) : t?.available ? (
        <>
          <ul>
            <li><span>send to new people</span><b className="num" data-testid="today-new">{usd(t.value.toNewPeople, d)}</b></li>
            <li><span>send to saved payees</span><b className="num" data-testid="today-payees">{usd(t.value.toPayees, d)}</b></li>
            <li><span>swap</span><b className="num" data-testid="today-swap">{usd(t.value.swaps, d)}</b></li>
            <li><span>borrow</span><b className="num">{usd(t.value.borrow, d)}</b></li>
          </ul>
          <Details summary="How this works">
            {t.value.newMonth !== null && (
              <p className="small">Over 30 days: {usd(t.value.newMonth, d)} more to new people, {usd(t.value.payeeMonth ?? 0n, d)} to saved payees{t.value.swapMonth !== null ? `, ${usd(t.value.swapMonth, d)} of swaps` : ""}. All sending today, by any key: {usd(t.value.totalDay ?? 0n, d)} left.</p>
            )}
            {pools ? (
              <p className="small" data-testid="today-swap-rules">Swaps work only near Keel's slow price (within 0.5%), at most 2% of a pool at once, losing at most {usd(t.value.swapLoss ?? 0n, d)} fUSD more today to fees and price moves. Selling a token counts at the highest price Keel has recorded for it. Taking money out of a pool counts as swapping; adding to a pool always needs your Approver. Borrowing is off until you switch it on in Borrowing, which takes 48 hours and can be cancelled.</p>
            ) : (
              <p className="small">This deployment has no swap pools.</p>
            )}
          </Details>
        </>
      ) : (
        <Unavailable what="Today's remaining amounts" why={t && !t.available ? t.why : "Reading…"} />
      )}
    </section>
  );
}

function whatWords(h: Held, d: number): string {
  const w = h.what;
  if (w.kind === "send") return `Send ${usd(w.amount, d)} fUSD to ${shortAddr(w.to)}`;
  if (w.kind === "withdraw") return `Withdraw ${usd(w.amount, d)} fUSD to ${shortAddr(w.to)}`;
  if (w.kind === "payee") return `Save ${shortAddr(w.payee)} as a payee`;
  if (w.kind === "limits") return `Raise limits: to new people ${usd(w.limits.eNewPerDayUsd, d)}, to payees ${usd(w.limits.ePayeePerDayUsd, d)}, all sending ${usd(w.limits.dailyTotalUsd, d)} a day, borrowing limit ${usd(w.limits.eBorrowMaxUsd, d)}`;
  if (w.kind === "safe") return `New safe account ${shortAddr(w.safeAccount)}`;
  return heldKindWords(h.kind);
}

/** Items waiting: held sends/withdrawals, payee saves, limit raises, safe-account changes. Cancel, or run when ready. */
function Waiting() {
  const { app, snap } = useApp();
  const act = useAction();
  const d = app.data.fusdDecimals;
  const a = snap.account!;
  const loggedIn = isLoggedIn(snap);
  const now = BigInt(a.chainNow);
  const held = snap.held;
  const count = held?.available ? held.value.length : 0;
  const any = count > 0;
  return (
    <section className="card o-waiting" aria-labelledby="wait">
      <div className="head">
        <h2 id="wait">Waiting{any ? <span className="count num"> {count}</span> : null}</h2>
        <Tip label="Why things wait" align="start">
          <span>Big sends to new people and new payees wait 24 hours, limit raises 48 hours: time for you to cancel if it wasn't you.</span>
          <span>A send that is ready runs when anyone submits it (here: "Run it now"). The wallet key may cancel 3 times in 30 days; your Approver has no such limit.</span>
        </Tip>
      </div>
      {act.error && <Failure e={act.error} />}
      {act.done && <Notice tone="ok" title="Done">{act.done}</Notice>}
      {held?.available ? (
        held.value.length === 0 ? <p className="muted">Nothing is waiting.</p> : (
          <>
            <p className="hint">Big sends wait 24 hours, limit raises 48. Cancel anything you don't recognise.</p>
            <ul className="list" data-testid="waiting">
              {held.value.map((h) => {
                const ready = h.readyAt <= now;
                const runnable = ready && (h.kind === 1 || h.kind === 2 || h.kind === 4 || h.kind === 6) && !a.frozen && h.content;
                return (
                  <li key={String(h.id)} className="held">
                    <span className="item-main">
                      <span><b>{whatWords(h, d)}</b><span className="muted small nowrap"> · item {String(h.id)}</span></span>
                      <span>{ready ? <Pill kind="in">Ready now</Pill> : <Pill kind="wait">Waiting · ready {whenWords(chainTimeToDate(h.readyAt, snap))}</Pill>}</span>
                    </span>
                    <span className="item-actions">
                      {runnable && <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.execute(h.id, h.content), () => `Item ${h.id} done.`)}>Run it now</button>}
                      {loggedIn && <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.cancel(h.id), () => `Item ${h.id} cancelled. (The wallet key may cancel 3 times in 30 days.)`)}>Cancel</button>}
                      <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.client!.cancelWithApprover(h.id), () => `Item ${h.id} cancelled with your Approver.`)}>Cancel with Approver</button>
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        )
      ) : <Unavailable what="Waiting items" why={held && !held.available ? held.why : "Reading…"} />}
      {config.isLocal && app.bridge && any && (
        <div className="btn-row">
          <button className="btn secondary sm" disabled={act.busy} onClick={() => act.run(() => app.bridge!.skipTime(24 * 3600 + 60), () => "The local test chain's clock moved forward 24 hours.")}>Skip ahead 24 hours (test chain only)</button>
        </div>
      )}
    </section>
  );
}

function ActivityCard() {
  const { snap } = useApp();
  const n = snap.activity.length;
  return (
    <section className="card o-activity" aria-labelledby="act">
      <div className="head">
        <h2 id="act">Activity</h2>
        <Tip label="Where activity comes from" align="start"><span>Read from the Keel contracts' own events, newest first.</span></Tip>
      </div>
      {n === 0 ? <p className="muted">No activity yet.</p> : (
        <>
          <ul className="list activity" data-testid="activity">
            {snap.activity.slice(0, ACTIVITY_ROWS).map((x) => (
              <li key={x.tx + x.index}>
                <span className="what">{x.what}{(x.by === "Approver" || x.by === "wallet key") && <span className="muted small"> · {x.by === "Approver" ? "with your Approver" : "wallet key"}</span>}</span>
                <span className="muted small num">block {x.block}</span>
              </li>
            ))}
          </ul>
          {n > ACTIVITY_ROWS && <p className="hint">The latest {ACTIVITY_ROWS} of {n}.</p>}
        </>
      )}
    </section>
  );
}

function SessionCard() {
  const { snap, app } = useApp();
  const a = snap.account!;
  const w = snap.window;
  const loggedIn = isLoggedIn(snap);
  if (!loggedIn && !w) return null;
  const b = w ? sessionBudget(w, app.lastSend?.gasLimit) : null;
  return (
    <section className="card o-session" aria-labelledby="sess">
      <div className="card-title">
        <div className="head">
          <h2 id="sess">This browser's login</h2>
          {w && (
            <Tip label="How the login's fee budget works">
              <span>While you're logged in, this browser pays QoreChain fees from a set budget: {qor(w.valueLeftUqor)} and {w.txsLeft} transactions left.</span>
              <span>QoreChain charges each transaction's gas limit × maximum fee (212.5 gwei measured) against it, not the fee actually paid. Approver actions are sent with the estimated gas, everyday ones with the estimate × 1.15; the chain bills at least half the gas limit.{app.isModel ? " Here the login is the SDK's MODEL, charged the same way." : ""}</span>
            </Tip>
          )}
        </div>
        {loggedIn && <span className="muted small num">ends in {blocksToDuration(Number(a.sessionUntilBlock) - snap.head, BLOCK_SECONDS)}</span>}
      </div>
      {!w || !b ? (
        <Notice tone="warn" title="Your chain login has ended">Keel still shows you as logged in, but QoreChain refuses transactions until you log in again.</Notice>
      ) : (
        <>
          <Meter value={Number(w.valueLeftUqor)} max={12_000_000} label="Session fee budget left" low={b.low} />
          <p className="small">Fees for about <b className="num">{b.everyday}</b> everyday or <b className="num">{b.strong}</b> Approver actions</p>
          {b.low && <Notice tone="warn" title="Your fee budget is running low">Log in again soon for a fresh one. Until then, the chain may refuse actions.</Notice>}
        </>
      )}
    </section>
  );
}
