# spec/022 — State badges say how long

Status: implemented (unreleased)

## Problem

A badge said *Running…* or *Idle* and stopped there. The two questions a
dashboard exists to answer are "is it still working?" and "how long has
it been sitting there?" — and for the second one the reader had to find
the last-activity date in the meta line and do the arithmetic. A "Dec 7"
among forty cards says nothing at a glance; "Idle · 1w2d" does. The
server already stamps both moments; the plugin threw them away.

## What the server returns

Verified against a live v2.5.1 server (4,482 sessions) and the upstream
schema (`packages/schema/src/session.ts`):

| Field | Meaning |
| ----- | ------- |
| `time.busy` | start of the most recent execution (one turn). While one runs, `time.idle` still holds the previous execution's end |
| `time.idle` | end of the last completed execution |
| `outcome` | `succeeded` / `failed` / `interrupted` — the last completed execution's result |
| `GET /api/session/active` | the running set as `{sessionID: {type: "running"}}` — no timestamp |
| `GET /api/event` | the transitions; the envelope carries `created`, the payloads don't |

"`busy` newer than `idle`" matched the active list on 4,482 of 4,482
sessions, and every active session had a `busy` stamp. All three fields
are optional in the schema, so an older server may omit them. The SQLite
mirror carries them as `time_busy`, `time_idle`, `idle_outcome` — the
newest columns of `session_v2`.

Two moments the server does **not** stamp: when a session became blocked
on a permission or a question (pending asks carry no time), and when it
was suspended (the column exists, the API field does not).

## Design

| Decision | Choice | Rationale |
| -------- | ------ | --------- |
| Where | The state badge itself — **`Running… · 1m`**, **`Idle · 1w2d`** — on cards, in the table's State cell and in the chat header. | The badge already is the status; a second place for the same state is noise. |
| Hover | The exact moment: *Idle for 1w2d · since Dec 7, 2026, 3:12 PM*. | "How long" answers at a glance; "when" is what correlates with logs and other tools. |
| Units | The largest that fits: `44s`, `1m`, `59m`, `1h`, `23h`, `1d`, `6d`, then weeks with their days — `1w`, `1w1d`, `2w`. | Coarser with age, like every file manager and inbox. Weeks keep the days past the first ("1w2d", not "9d"): the first week is what people count in. |
| Running since | `time_busy`. | The server's own stamp — exact even for a turn that began before the plugin connected. |
| Idle since | `time_idle`; a session that never ran has none, so its last update. | Idle for a never-run session means "untouched since". |
| Interrupted / Error since | `time_idle`. | An interrupted or failed execution still writes its end. |
| Blocked since | The turn's start; the hover says **"for up to"**. | The ask is stamped nowhere. Counting the whole turn never under-reports a stuck session (a client-side ask time would reset on every reconnect), and the wording stays honest about the bound. |
| Subagents since | The oldest turn still open among the active subagents. | That is when the parent began reading *Subagents running* / *Subagent needs …*. |
| Suspended / Archived since | Their own stamps. | Both are actions with a moment. |
| Older server, file backends, v1 | Last activity (`time_updated`). | Claude Code, Codex, Cursor and v1 have no execution stamps, and their "Running" is a freshness heuristic over message times — the last message is that state's honest bound. |
| Stale `busy` | Trusted only while it is the newest stamp; otherwise last activity. | A server that died mid-turn leaves `busy` as the last write. |
| Clock | One plugin-wide minute timer re-labels badge **text only**, skipped while the window is hidden. | "1m" must become "2m" on its own. A tick must never reload: a plugin change notification runs every mounted dashboard's `load()` — a SQL query, or ten API pages. |
| No usable stamp | The word alone, no hover note. | Never invent a time. |
| Stamp in the future | The word alone. | A remote server's clock ahead of ours would read "0s" for minutes. |

Out of scope: a duration on the compact subsession strip (dots only);
deriving a persistent *Interrupted* / *Error* state from `outcome` (a
state change, not a display one); the last-activity date in the meta line.

## Mechanism

```
listing ──▶ rows carry time_busy / time_idle ──▶ decorateRow: stateSince = stateSinceMs(row)
              (API: session.time.busy/idle · DB: columns, retried without on an old schema)
groupSubsessions ──▶ a child-derived state: stateSince = oldest active child's turn
render ──▶ paintBadge(el, row) = stateBadge(row) → text + title, registered in badgeEls
minute ──▶ plugin.tickClock() ──▶ dashboards: relabel the registered badges (no reload)
                                └─▶ open chat panes: renderBadge()
chat pane ──▶ execution started / ended: markSessionTime("busy" | "idle", event.created)
```

- `formatDuration`, `stateSinceMs`, `oldestActiveSince`, `stateBadge`,
  `isMissingColumnError` — pure, next to the other date helpers.
- The DB listing puts the two columns in a suffix after the fixed field
  list; on sqlite's *no such column* the query re-runs without them, so a
  database last written by an older server still lists.
- `subscribeClock(listener)` is a second listener set beside `subscribe()`
  on purpose: change listeners reload, clock listeners must not.
- The in-memory `liveStates.at` is **not** the "since": it is the
  client's receive time, and `syncActiveSessions` re-stamps every running
  session "now" on each reconnect.

## Cost

Measured at 4,482 sessions: +0.3 ms per load over all rows, +0.001 ms per
tick for a 10-row page (+0.05 ms with every row on screen), and the two
extra SQL columns within noise (43.0 → 45.1 ms across the whole table).
A dashboard `load()` costs 4–43 ms from the DB or 82–105 ms over the API
— which is exactly why the tick bypasses it.

## Testing

- `scripts/dashboard-smoke.js` (68 checks: 59 + 9):
  - `formatDuration` at every unit boundary, and on negative /
    not-a-number input.
  - `stateSinceMs` per state; the stale-`busy`, never-run and no-stamp
    fallbacks; the oldest-active-child rule.
  - `stateBadge`: text and hover note, the "for up to" wording, no stamp
    and a future stamp.
  - Rows carry `time.busy` / `time.idle`; `decorateRow` turns them into
    `stateSince`; an older server's absent stamps fall back to the last
    activity.
  - A real temporary SQLite database lists with the two columns, retries
    without them on a schema that lacks them, and still fails on any
    other missing column.
  - Card and table badges carry text and hover note; the minute tick
    re-labels them in place without calling `listSessions` again.
  - The plugin tick skips a hidden window, survives a failing listener,
    reaches chat panes; a destroyed dashboard leaves the clock.
  - A child-derived state counts from the subagents that cause it.
  - The chat badge follows the execution events.
- Mutation-checked (21, all killed): dropping the days off weeks;
  trusting a stale `busy`; idle falling back to `busy`; a future stamp
  getting a duration; losing "up to"; no retry on an old schema; treating
  every missing column as optional; `decorateRow` setting no `stateSince`;
  ticking a hidden window; a dashboard tick that reloads; `destroy`
  keeping the clock; turn start / end not stamped; a blocked state
  counting active children; the derived since never restored; the API row
  dropping either stamp; the chat badge without a hover note; newest
  instead of oldest active child; a duration invented for a no-stamp row;
  a broken pane ending the minute round.
- Real data (read-only): the DB and the API listing of 3,424 sessions give
  identical labels, with a stamp on every row.
- Manual: see `reports/2026-12-16_vibed_state-badge-duration.md`.
