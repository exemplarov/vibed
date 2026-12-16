# 2026-12-16 — vibed: state badges say how long (spec/022)

A state badge said *Running…* or *Idle* and stopped. It now also says how
long — **`Running… · 1m`**, **`Idle · 1w2d`** — on cards, in the table's
State cell and in the chat header, and hovering it gives the exact moment
(*Idle for 1w2d · since 7 Dec 2026, 10:10 pm*). Nothing is fetched for it:
the server already stamps every session, and the plugin had been dropping
the stamps. Committed as `7e528e7` (unreleased, not pushed); installed for
testing to the loomp-os vault. Spec: `spec/022-state-badge-duration.md`.

## What the server returns

Checked against the live v2.5.1 server and the upstream schema. Each
session carries `time.busy` (start of the most recent turn) and
`time.idle` (end of the last completed one); "busy newer than idle"
matched `/api/session/active` on 4,482 of 4,482 sessions. Both are
optional fields — an older server may omit them. The SQLite mirror has
them as `time_busy` / `time_idle`, the newest columns of `session_v2`.

Two moments are stamped nowhere: when a session became blocked on an
approval or a question, and (through the API) when it was suspended.

## Decisions worth knowing

| Case | Counts from | Why |
| --- | --- | --- |
| Running | `time_busy` | The server's own stamp — exact even for a turn that began before the plugin connected |
| Idle, Interrupted, Error | `time_idle` | The last turn's end; a session that never ran counts from its last update |
| Needs approval / answer | the turn's start, hover says **"for up to"** | The ask is not stamped; counting the whole turn never under-reports a stuck session, and a client-side ask time would reset on every reconnect |
| Subagents running / needs … | the oldest subagent turn still open (active ones, or the blocked ones) | That is when the parent began reading that way |
| Suspended, Archived | their own stamps | Actions with a moment |
| Older server, v1, Claude / Codex / Cursor | last activity | No execution stamps; their "Running" is a freshness heuristic |
| The minute clock | badge **text only**, skipped while the window is hidden | A plugin change notification reloads every mounted dashboard (`main.js` `subscribe(() => this.load())`) — 4–43 ms from the DB, 82–105 ms over the API. The tick must not go through it. |

- The in-memory `liveStates.at` is deliberately not the "since": it is the
  client's receive time, and `syncActiveSessions` re-stamps every running
  session "now" on each reconnect.
- No CSS change: the badges were already `white-space: nowrap`.
- The state vocabulary is unchanged. `outcome` (succeeded / failed /
  interrupted) would allow a persistent *Interrupted* / *Error* label, but
  that is a state change, not a display one — out of scope.

## What changed

| Area | Change | Where |
| --- | --- | --- |
| Helpers | `formatDuration` (largest unit that fits; weeks keep their days — `1w2d`), `stateSinceMs` (when the shown state began), `oldestActiveSince`, `stateBadge` (text + hover note), `isMissingColumnError`; constants `CLOCK_TICK_MS`, `BLOCKED_STATES` | `main.js` helpers |
| Listing | `apiSessionRow` maps `time.busy` / `time.idle`; the DB listing selects `time_idle` / `time_busy` in a suffix and retries without them on sqlite's *no such column* | `main.js` OpenCode2Driver |
| Rows | `decorateRow` adds `stateSince` (0 = unknown); the vanished-id placeholder claims no moment; `groupSubsessions` sets a child-derived state's `stateSince` from the children that cause it, with the pre-derivation value kept aside like `rawState` | `main.js` plugin + dashboard |
| Dashboard | `paintBadge` / `relabelBadge` / `tickClock` over `badgeEls`; the card badge and the table's State cell go through them | `main.js` dashboard |
| Chat pane | `renderBadge` builds a row via `badgeRow`; `markSessionTime` stamps `busy` / `idle` from the execution events' envelope time, so the badge is right before the after-turn reconcile; `loadFromDb` maps the stamps; `reconcileNow` re-renders the badge with the server's session copy | `main.js` pane |
| Clock | `subscribeClock` (a second listener set beside `subscribe`) and `tickClock`; one interval in `onload`, cleared in `onunload` | `main.js` plugin |
| Docs | README feature bullet, `stateSince` in the API rows, a "How long" paragraph; the example note; AGENTS.md code map; spec/022 | `README.md`, `examples/sessions.md`, `AGENTS.md`, `spec/022` |
| Test | +9 checks (59 → 68), incl. a real temporary SQLite database | `scripts/dashboard-smoke.js` |

## Verification

- `node --check main.js` ok; `node scripts/dashboard-smoke.js` 68/68.
- Mutation check, 21 mutations of `main.js`, all killed — among them:
  weeks dropping their days, a stale `busy` trusted, a future stamp given
  a duration, no retry on an old schema, every missing column treated as
  optional, `decorateRow` without `stateSince`, a hidden window ticked, a
  dashboard tick that reloads, a destroyed dashboard kept on the clock,
  the turn start / end not stamped, a blocked state counting the active
  children, the API row dropping either stamp.
- Real data (read-only, the actual driver and `decorateRow`, no vault):
  DB and API listings of 3,424 sessions give identical labels, with a
  stamp on every row. Sample: `Running… · 21m`, `Idle · 49m`,
  `Idle · 1w1d`, `Idle · 9w5d`, and for a session blocked since the
  afternoon `Needs approval · 53m` — *for up to 53m · turn started*.
- Cost at 4,482 sessions: +0.3 ms per load over all rows; +0.001 ms per
  tick for a 10-row page; the two SQL columns within noise.
- Installed to `~/vaults/loomp-os/.obsidian/plugins/vibed/` — the
  four-file overlay, as every previous install there; all four
  byte-identical to `7e528e7`; `data.json` untouched; the vault had 0.26.0
  before. The vault's hot-reload plugin reloads vibed on the mtime change.
  Rollback if needed (hot-reload picks it up):

  ```
  for f in main.js manifest.json styles.css README.md; do
    git -C ~/spaces/loomp-tools/obsidian/vibed show 9ba9507:$f > ~/vaults/loomp-os/.obsidian/plugins/vibed/$f
  done
  ```
- Not verified by hand in Obsidian — stubbed DOM and real data only.

## To check by hand

`obsidian-plugins/vibed/vibed-sessions-space.md` already lists this
project's sessions in that vault: one running (this session while it
works), recently idle ones, and older ones back to October — the week
labels. (`vibed-sessions-vault.md` beside it points at
`vaults/loomp-os/projects/vibed`, which has no sessions.) A blocked
session needs a dashboard whose directories cover one of the four now
waiting on an approval or an answer.

- A card, a table State cell and a chat header badge show the word, then
  "· 1m" / "· 1w2d"; hovering gives the date.
- Leave a dashboard open: within a minute a running session's label
  advances ("1m" → "2m") with no flicker and no scroll jump.
- A session waiting on an approval reads "Needs approval · …" and its
  hover says "for up to".
- The longest badge, "Subagents running · 12m", in the narrow sidebar
  view: the title should still read.
- After the laptop sleeps or the window was hidden: labels catch up within
  a minute of coming back.

## Follow-ups (not done)

- **Date formatting is the listing's real cost.** `formatDate`
  (`main.js:795`) calls `toLocaleString` with options, which builds a new
  `Intl.DateTimeFormat` every time: 82 ms per load at 4,482 rows. Reusing
  one formatter gives the same output in 2.3 ms (36×). Left out — a
  separate change, and one caveat to weigh: a cached formatter keeps its
  time zone for the app's lifetime.
- Weeks are the largest unit: a session idle for over a year reads
  "73w". Months would need a convention ("8w" vs "2mo").
- No duration on the compact subsession strip (dots only).
- A persistent *Interrupted* / *Error* label from `outcome`.
- Popout windows do not tick while the main window is hidden.
