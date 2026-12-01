// Small shared components. No key handling and no chain access here.
import React, { useEffect, useId, useRef, useState } from "react";
import type { Explained } from "./errors";

export function Mark({ className = "brand-mark" }: { className?: string }) {
  // A keel seen end-on: a hull line over a deep fin, in QoreChain's cyan-to-blue. Decorative.
  const id = useId().replace(/:/g, "");
  return (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`kg${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#22c1dc" />
          <stop offset="1" stopColor="#2a55c8" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill={`url(#kg${id})`} />
      <path d="M6 12.5 H26 L21.5 16.5 H10.5 Z" fill="#fff" />
      <path d="M15 16.5 H17 L16.5 26 H15.5 Z" fill="#fff" />
    </svg>
  );
}

export type IconName = "check" | "alert" | "stop" | "info" | "clock" | "snow" | "dot" | "ring" | "swap";
/** Bespoke 16px line icons. Always decorative: the words next to them carry the meaning. */
export function Icon({ name, className = "icon" }: { name: IconName; className?: string }) {
  const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" } as const;
  return (
    <svg className={className} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      {name === "check" && <path d="M3.5 8.5 L6.5 11.5 L12.5 4.5" {...p} />}
      {name === "alert" && <><path d="M8 2.2 L14.3 13.3 H1.7 Z" {...p} /><path d="M8 6.5 V9.2" {...p} /><circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="currentColor" strokeWidth="0.6" /></>}
      {name === "stop" && <><circle cx="8" cy="8" r="6.2" {...p} /><path d="M5.8 5.8 L10.2 10.2 M10.2 5.8 L5.8 10.2" {...p} /></>}
      {name === "info" && <><circle cx="8" cy="8" r="6.2" {...p} /><path d="M8 7.2 V11" {...p} /><circle cx="8" cy="4.9" r="0.6" fill="currentColor" stroke="currentColor" strokeWidth="0.6" /></>}
      {name === "clock" && <><circle cx="8" cy="8" r="6.2" {...p} /><path d="M8 4.6 V8 L10.4 9.4" {...p} /></>}
      {name === "snow" && <path d="M8 1.8 V14.2 M2.6 4.9 L13.4 11.1 M13.4 4.9 L2.6 11.1 M6.3 2.9 L8 4.3 L9.7 2.9 M6.3 13.1 L8 11.7 L9.7 13.1" {...p} />}
      {name === "dot" && <circle cx="8" cy="8" r="3.6" fill="currentColor" />}
      {name === "ring" && <circle cx="8" cy="8" r="3.4" {...p} />}
      {name === "swap" && <path d="M5 2.5 V13 M2.5 10.5 L5 13 L7.5 10.5 M11 13.5 V3 M8.5 5.5 L11 3 L13.5 5.5" {...p} />}
    </svg>
  );
}

export type PillKind = "in" | "out" | "frozen" | "wait" | "bad";
const PILL_ICON: Record<PillKind, IconName> = { in: "dot", out: "ring", frozen: "snow", wait: "clock", bad: "alert" };
/** A genuine state ("Logged in", "Frozen", "Waiting"): icon, word and colour together, never colour alone. */
export function Pill({ kind, children, line }: { kind: PillKind; children: React.ReactNode; line?: boolean }) {
  return (
    <span className={`pill ${kind}${line ? " line" : ""}`} role="status">
      <Icon name={PILL_ICON[kind]} />
      <span>{children}</span>
    </span>
  );
}

const NOTICE_ICON = { info: "info", ok: "check", warn: "alert", bad: "stop" } as const;
export function Notice({ tone = "info", title, children }: { tone?: "info" | "ok" | "warn" | "bad"; title?: string; children?: React.ReactNode }) {
  return (
    <div className={`notice ${tone}`} role={tone === "bad" ? "alert" : "note"}>
      <Icon name={NOTICE_ICON[tone]} className="icon notice-icon" />
      <div className="notice-body">
        {title && <span className="t">{title}</span>}
        {children}
      </div>
    </div>
  );
}

/** A failed action, never hidden: plain words first, the chain's own text under Details. */
export function Failure({ e }: { e: Explained }) {
  return (
    <Notice tone={e.kind === "declined" ? "warn" : "bad"} title={e.title}>
      <p>{e.plain}</p>
      <details>
        <summary>Details</summary>
        <pre>{e.detail}</pre>
      </details>
    </Notice>
  );
}

export function Details({ summary = "Details", children }: { summary?: string; children: React.ReactNode }) {
  return (
    <details>
      <summary>{summary}</summary>
      <div className="details-body">{children}</div>
    </details>
  );
}

/**
 * A small "i" next to the number or heading it explains; one click opens the detail in place (Escape or a click
 * elsewhere closes it). The words are always in the page, only hidden while closed. No text of its own in the
 * button, so a row's text stays exactly its label and number.
 */
export function Tip({ label, children, align = "end" }: { label: string; children: React.ReactNode; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); ref.current?.querySelector("button")?.focus(); } };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <span className="tip" ref={ref}>
      <button type="button" className="tip-btn" aria-expanded={open} aria-controls={id} aria-label={label} onClick={() => setOpen((o) => !o)}>
        <Icon name="info" />
      </button>
      <span id={id} className={`tip-pop ${align}`} data-open={open ? "" : undefined}>{children}</span>
    </span>
  );
}

/** "Available after deployment": an explicit empty state, never a made-up number. */
export function Unavailable({ what, why }: { what: string; why: string }) {
  return (
    <div className="unavailable" role="note">
      <b>{what}: available after deployment.</b>
      <div className="small">{why}</div>
    </div>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | null; children: (id: string, describedBy: string) => React.ReactNode }) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errId = `${id}-err`;
  const describedBy = [hint ? hintId : "", error ? errId : ""].filter(Boolean).join(" ");
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id, describedBy)}
      {hint && <div className="hint" id={hintId}>{hint}</div>}
      {error && <div className="field-error" id={errId} role="alert">{error}</div>}
    </div>
  );
}

/** A checkbox with its words: the whole row is the label (a 40px tap target). */
export function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

/** Style for a big figure: its length (number plus unit) lets CSS shrink a very long one to fit a phone. */
export const figureStyle = (figure: string, unit = "") => ({ "--chars": figure.length + Math.ceil(unit.length * 0.45) + 1 }) as React.CSSProperties;

export function Meter({ value, max, label, low }: { value: number; max: number; label: string; low?: boolean }) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div className={`meter ${low ? "low" : ""}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      <span style={{ transform: `scaleX(${pct / 100})` }} />
    </div>
  );
}
