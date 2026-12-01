# Keel front end: design notes

Keel is a money tool. The design aims to be careful and easy to read: dark, quiet surfaces, one accent colour for
actions and focus, and colour for state only when the state is real. Colours come from QoreChain's own dashboard.
The type is Figtree, the face QoreChain uses. Everything is hand-written CSS in two files:
`src/shared/styles.css` (tokens and shared components, used by both documents) and `src/approver/approver.css`
(the Approver's signing panel).

## Tokens (`:root` in styles.css)

| Token | Value | Use |
| --- | --- | --- |
| `--bg` | `#090917` | page background |
| `--surface` | `#121320` | sections (cards) |
| `--surface-2` | `#1a1c2c` | raised controls, the selected segment, neutral notices |
| `--sunken` | `#0c0d19` | inputs, addresses, code |
| `--line` | `#24273a` | dividers and section borders |
| `--control` | `#5d6580` | input and button borders (3.2:1 on the surface) |
| `--text` | `#ffffff` | headings, figures, emphasis |
| `--soft` | `#e8f0fa` | body text (16.0:1 on the surface) |
| `--muted` | `#a6b0c3` | secondary text, labels, hints (8.4:1) |
| `--faint` | `#6f7a89` | not used for text (4.2:1 is below AA) |
| `--accent` | `#3da8ff` | the one accent: primary buttons, links, focus ring (7.2:1) |
| `--brand-grad` | `#22c1dc → #2a55c8` | the brand mark and favicon only |
| `--ok` | `#1fc16b` | done, logged in, accepted (7.8:1) |
| `--warn` | `#f5a524` | waiting, needs your Approver, warnings (9.0:1) |
| `--bad` | `#ff6b7a` | refused, failed, danger buttons (6.7:1) |
| `--frozen` | `#22c1dc` | the frozen state only (8.5:1) |

The primary button is the accent with dark text (`#06101c` on `#3da8ff`, 7.5:1). White text on the accent would be
2.5:1, which fails, so it is not used. Danger buttons use dark text on coral (7.1:1).

Spacing uses a 4 px base (`--s1` to `--s7`: 4, 8, 12, 16, 24, 32, 48). Section radius is 14 px; control radius 10 px.

## Type

- One family: Figtree (self-hosted, `public/fonts/figtree-latin.woff2`, SIL OFL 1.1, licence beside it), with a
  system sans fallback. No request leaves the app for it, so it works offline.
- Three text sizes: 14 px (hints, labels, tables, meta), 16 px (body, inputs, buttons), 20 px (section headings,
  allowance figures). Subheadings, buttons and labels differ by weight and colour, not by size.
- Display sizes, exempt from the three: page title 30 px (26 px on phones), the balance and other big figures 52 px
  (40 px on phones), the wordmark 22 px bold. Display type has tight tracking (-0.03 em).
- One compact step, 13 px, only in the Earn table on phones and in the onboarding step numbers.
- Amounts use `font-variant-numeric: tabular-nums`, not a monospace font.
- Monospace (the system stack) only where every character matters: the Approver's signed text, addresses, hashes,
  the generated passphrase and the recovery words.
- Sentence case everywhere. No tracked capitals. Prose is kept to 65 characters per line.

## Components (`src/shared/ui.tsx` and styles.css)

- **Section** (`.card`): one surface, 1 px border, 24 px padding. Sections are never nested. Inside a section,
  groups are separated by a 1 px divider (`.section`, `.subcard`), not by another box.
- **Notice**: one pattern for info, success, warning and failure. An icon, a title and the text, on a tint of the
  state colour. Failures have `role="alert"`; the chain's own error text stays under "Details".
- **Pill**: only for real states (Logged in, Frozen, Waiting, Accepted, On/Off, a claim's state). It always has an
  icon and a word, never colour alone. The Thief view shows long results as a line of text in the same colours.
- **Buttons**: primary (accent), secondary (outline), danger (coral) and a quiet danger outline. At most one primary
  button per section. Row actions use the 40 px small size. Every button is at least 40 px tall.
- **Segmented control** (`.seg`): mode choices (Send / Withdraw / Pay links, 25 / 50 / 100 %, zap with fUSD or the
  token) are one connected group, not separate buttons.
- **Fields**: label above, hint and error below, all tied to the input with `aria-describedby`. Checkboxes are a
  whole-row label (`Check`).
- **Icons**: nine bespoke 16 px line icons in `Icon`, always decorative (`aria-hidden`), always next to words. No
  emoji. The one exception is the ❄ in "❄ Freeze now", kept because tests and scripts find the button by that name;
  it is drawn as text, not as an emoji.
- **Tip** (`Tip` in ui.tsx): a 16 px "i" beside the heading or number it explains (40 px hit area). One click opens
  the detail in place; Escape or a click elsewhere closes it. The words are always in the page (only hidden while
  closed), so tests and search still find them. On phones the detail spans its section under the heading. The
  button has no text of its own, so a row's text stays exactly label + number. Never put one inside a heading.
- **Details**: one disclosure per topic ("How this works", "Why a swap can be refused", "Build and contracts").
- **Motion**: see "Design rules" below. Only `transform` and `opacity` are animated, named explicitly. Nothing
  loops. `prefers-reduced-motion` turns it all off.
- **Focus**: a 2 px accent outline with a 2 px offset on every focusable element.

## Layout

- The header is one line on desktop: the wordmark (larger and bolder than the links), the links, then the login
  state. It is sticky with a 1 px border and a blurred background.
- On phones the links move to a second row that scrolls sideways inside itself (the page never scrolls sideways),
  with a fade at the edge to show there is more.
- Home opens on live content: the balance, then Waiting and Activity on the left; today's wallet-key allowance, the
  browser's login and Add money on the right. The DOM (and so the tab order) is the phone order: balance,
  allowance, waiting, login, add money, activity; a grid places it in two columns on wide screens.
- Other pages are one column of up to 760 px, aligned with the wordmark. Swap puts its allowance card (three live
  numbers and "Why a swap can be refused") beside the form on wide screens, below it on phones. Onboarding puts the six steps beside the current step, and on phones shows them as a progress bar
  with the current step's name.

## Layout prototypes

Built for real with the same components, shot from the design fixture at 1440 and 390, then the losers deleted.

- **Home.** A: two columns (balance, waiting, activity | allowance, login, add money). B: one 760 px column with the
  allowance as four tiles and login + add money side by side at the end. C: a summary band (balance beside the
  allowance), then waiting and activity beside holdings, login and add money. **A won.** B left half the desktop
  empty, the tiles broke "Send to new people" over two lines, and it pushed Waiting below the fold. C split the
  holdings from the balance they add up to and left a hollow balance card. A shows balance, allowance and anything
  waiting in the first screen at 1440, and reads in the right order on a phone.
- **Swap.** A: form, with the allowance card beside it. B: one card, the allowance rows inside the form under the
  quote. C: the allowance card above the form. **A won.** B made one long card that repeated the quote's own "uses
  X of today's allowance" and pushed the button down; C put the amount field below the fold, before the user had
  typed anything. A keeps the form first and the limits in view while typing.

## Design rules

- **One sentence of orientation per screen, at most.** Everything else visible is a label, a number, a state or an
  action. Why: a screen full of hints reads as a wall of text; people scan money screens for figures, not prose.
- **Detail is one click away, next to what it explains** (a Tip beside the number, or one Details per topic), never
  deleted. Why: the context is what makes Keel's limits trustworthy; hiding it is fine, losing it is not.
- **Show a fact as a row, not a sentence** ("Uses left 8", "Made by your Approver ✓"). Why: rows scan and compare;
  sentences have to be read.
- **Safety text stays visible, shortened only**: the signed text, look-alike warnings, "Nothing was signed", frozen
  states, "waits 24 hours / can be cancelled", the single-origin warning, the testnet notice, recovery-word
  warnings. Why: those are the moments a user can still stop a loss.
- **Plain words for a crypto user; Keel's names only inside Details/Tips** (KeelLedger, slow price, MODEL, D27).
  "Wallet key" and "Approver" are explained once, in the allowance Tip. A caveat ("measured on the testnet", "at
  most") survives every shortening. Why: honesty rules; the short version must not claim more than the long one.
- **Motion**: decide first whether a thing should move. Things seen constantly (nav, rows, figures) don't. Press:
  every button scales to 0.97 in 120 ms. Tips open from their button at 0.96 scale and fade in over 160 ms;
  disclosures slide 4 px and fade in over 180 ms; both close at once. One curve, `--ease`
  `cubic-bezier(0.23, 1, 0.32, 1)` (decelerating: arrives fast, settles). Transform and opacity only, never
  `transition: all`; hover styles only inside `@media (hover: hover)`; reduced motion turns it all off. Why: motion
  should confirm a touch or show where something came from, and never make anyone wait.
- **Worst-case data before calling a screen done**: 9+ digit balances, tiny amounts, many tokens, 10+ waiting items,
  50+ activity rows, empty states, long memos, full addresses, long error text, at 390 and 320 px
  (`node scripts/stress.mjs`). Found and fixed that way: a 9-digit balance ran 20 px off a phone (big figures now
  shrink with their length, `figureStyle`); a raw chain error filled the screen (now one line plus Details); Home's
  sections shrank to their content on phones once the prose was gone (`align-items: stretch`); hidden popovers
  widened the page (closed Tips are `display: none`).
- **DOM order is the phone's reading order**, and wide layouts place it with grid, never with `order`. Why: reordering
  with `order` makes Tab jump around the screen, as an earlier Home layout did on phones. (Cost: when logged out, the short
  allowance card leaves a gap above Add money on desktop.)
- **Hit targets at least 40 px on phones**, including disclosure summaries, link buttons and the Tip button.

## The Approver

- What you sign is on a light panel (`#e8f0fa`, text `#090917`), the brightest thing in the window, in 16 px
  monospace, wrapped and never truncated (`white-space: pre-wrap; overflow-wrap: anywhere`).
- Below it, on a dashed and tinted ground, "Not part of what you sign": the look-alike address warnings (failure
  notices titled "Careful"), the facts the Approver read for you, and who asked.
- A blocked request shows "Approving is disabled" as a failure notice, and the Approve button is disabled. A refused
  request ("Stopped. Nothing was signed.") is a failure notice with the reason.

## Removed from the earlier design

The cream paper, the brass accent and the serif; the tracked-capital kicker labels ("WITHOUT YOUR APPROVER...",
"KEEL ASKS FOR YOUR APPROVAL", "TAKEN SO FAR", "NOT PART OF WHAT YOU SIGN"); the em-dashes around that last label;
text symbols used as icons (●, ○, ❄, ⏳, ⚠, ✓, ✕, ⇅); the striped "unavailable" box; separate bordered buttons for
mode choices; the bordered quote box inside the Swap form; the card inside the onboarding card (safe acceptance).
Numbers stay only where they are a real sequence: the six onboarding steps, the items of a batched approval, and
the Thief view's attempts (in that order, and the tests read them).

## Checklist, and where it was checked

Screens were captured with `node scripts/screens.mjs` (built app and Approver, the real Keel contracts with pools on a
local Hardhat node; 1440x900 and 390x844, full page) and looked at one by one. The pictures are in `docs/redesign/`.
Worst-case data comes from `node scripts/stress.mjs`: the real screens fed made-up data by the design fixture in
`scripts/stress/` (served by the dev server only, never built), into `docs/redesign/stress/`.

| Check | Screens |
| --- | --- |
| No cream, brass or serif left; only the tokens above | all |
| One accent; status colours only on real states, each with an icon and a word | all; Home (waiting), Safety (frozen), Thief (refused / worked), Approver (facts) |
| At most one primary button per section | Home, Send, Withdraw, Pay links, Swap, Earn (add, zap, remove are separate sections), Borrowing, Safety, Thief, Approver |
| Mode choices are one segmented control | Send / Withdraw / Pay links, Earn 25/50/100 %, Earn zap token |
| No nested cards | Swap quote, onboarding safe acceptance, Earn sub-sections |
| No eyebrow labels, no tracked capitals, sentence case | allowance heading, Approver request title, Thief figure label, "Not part of what you sign" |
| Header on one line at 1440; wordmark stronger than links | all desktop shots |
| Phone: no sideways scrolling (the script measures `scrollWidth`), nav scrolls inside its own row, buttons at least 40 px | all mobile shots (one overflow found and fixed: a long transaction hash in a notice) |
| Text contrast AA (values at the top of styles.css), focus ring visible on dark | computed from the tokens; the focus ring is visible in the screenshots where a field has focus (Swap amount) |
| The signed text: verbatim, full, wrapped, the brightest element | Approver register (a very long text), send, withdraw, look-alike |
| Security warnings at least as prominent as before | look-alike ("Careful", failure notice), mismatch ("Stopped. Nothing was signed."), frozen pill and notice, "chain login still open" (now a warning notice), single-origin limitation (now a warning notice) |
| Empty, busy, failure and success states use the same Notice / Unavailable / hint patterns | Home (nothing waiting, reading), Send (sent, held, refused), Approver (refused), Thief (running, result) |
