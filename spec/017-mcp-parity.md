# spec/017 — MCP parity with OpenCode v2.4.x

Status: implemented (v0.24.0)

Context: `reports/2026-12-07_vibed_mcp-inventory.md` (audit of the plugin's
MCP surface against the live v2.4.5 server). This spec is direction **A**
of that report — the small fixes that bring the existing MCP features up to
the current server. Managing servers, auth via the Integrations API,
resources, and vibed-as-MCP-server are separate specs.

## Problem

1. **The list normalizer lags the server.** `GET /api/mcp` items now carry
   `title` (display name, e.g. `context7` → "Context7") and
   `integrationID`; `normalizeMcpList` keeps only `name/status/error`.
   The status enum is `connected | pending | disabled | failed |
   needs_auth` — `pending` has no label (renders as raw text in the
   `unknown` style).
2. **Statuses are stale.** The environment popup changes only on Refresh
   or after an action, although the server emits `mcp.status.changed`
   (`{server}` + the event's `location`) on every flip.
3. **The documented `mcp:` snippet shape is the deprecated one.** README and
   the agent reference show only `mcp: {"kangram": {…}}`. OpenCode's config
   schema still accepts servers directly under `mcp` (the entry is marked
   deprecated), but the canonical shape is `mcp.servers.<name>` — what the
   live config chain and spec/007's own marker example use. The gate wrote
   the snippet verbatim, so a legacy-shaped block was diffed and written as
   legacy paths. The server reports even legacy-shaped files as
   `mcp.servers.<name>` (verified), so those paths never match, and the
   gate kept offering the same write. The quick-start guide, meanwhile, had
   `mcp` only in a prose list — no example, no shape.

## Design

### A. Normalizer and labels

- `normalizeMcpList` additionally returns `title` and `integrationID`
  (strings, `""` when absent — the older name→status record shape never
  carries them). Item shape: `{ name, status, error, title, integrationID }`.
- `MCP_STATUS_META` gains `pending` → "Connecting…" with its own style
  class. `needs_client_registration` stays (older servers still emit it).
- New pure helper `mcpStatusMeta(status)` returns `{ label, cls }` for a
  status, falling back to the raw status with the `unknown` class — the
  popup no longer indexes the map directly.

### B. Popup row

When `title` is present and differs from `name`, the row shows the title
as its label and the name as muted secondary text (the name remains the
config key the actions use). Otherwise the row is unchanged.

### C. Live status

- A tiny `McpStatusHub` on the plugin holds listeners
  `{ driver, directory, refresh }`; `subscribe()` returns its unsubscribe.
- `handleServerEvent` routes `mcp.status.changed` to the hub. A listener
  is notified when the event came from its own driver and the event's
  `location.directory` is absent, or equals the listener's directory
  (normalized path compare; a listener without a directory matches any).
- `SessionEnvironmentModal` subscribes on open and unsubscribes on close.
  A notification re-fetches **only** the MCP list (not commands/skills)
  after a 300 ms debounce and re-renders. While a connect/disconnect is in
  flight the notification is skipped — that action re-fetches when it ends.
- The stream being down changes nothing: Refresh keeps working as before.

### D. `mcp:` snippet shape

- Docs corrected in every place the example appears: README,
  `AGENT_REFERENCE_MD`, the quick-start guide (which gains an "MCP servers"
  subsection: example, local/remote variants, the gate, the legacy note,
  where servers show up at runtime), and the `mcp` autocomplete detail
  (`{"servers": {"name": {…}}}`). Spec/007 gets a one-line erratum.
- `extractSnippetSessionConfig` normalizes instead of rejecting: a plain
  object with no `servers` key whose values are all server configs
  (`type`/`command`/`url` present) is rewritten to `{ servers: {…} }`.
  Blocks already written in the deprecated shape keep working, and the
  gate compares and writes canonical paths. This is required rather than
  cosmetic: `GET /api/config` reports a legacy-shaped server as
  `mcp.servers.<name>` (verified with a throwaway directory), so a
  legacy-shaped snippet never matches the effective config by path and the
  gate would offer the same write on every start. Anything else passes
  through untouched: other `mcp` sub-keys (`timeout`) are legal config and
  the gate's own verify pass reports them.
- **Key compatibility audit** (same day): every vibed root-state key
  (`default_agent`, `agents`, `mcp`, `providers`, `commands`, `references`,
  `skills`) is an OpenCode V2 config key, none deprecated, with the value
  passed through verbatim — the singular `agent`/`command`/`provider`/
  `reference` are V2's deprecated V1 names and are deliberately not used.
  `model`, `agent`, `permissions`, `environment` are session-level (session
  API), not config. One hint was wrong: `references` is a named map
  (`{"docs": "../docs"}`), not a list — the autocomplete detail now says so.

## Erratum (2026-12-15, after 0.24.0 — shipped in 0.24.1) — the actions were location-less

The popup's Connect/Disconnect called `POST …/mcp/{server}/{action}`
without `location[directory]`, while the list above the buttons is the
session's. The server applied the action in its **default location** (the
service's working directory, `~` here), so a connect succeeded where the
popup was not looking and the row stayed "disabled" — found in the manual
check after 0.24.0 (ai-elements: connected in `~`, disabled in the session's
directory).

- `mcpServerAction(name, action, directory)` carries the session's
  directory; none (a session without one) keeps the server-default
  behaviour.
- The prefix probe no longer falls past a 404 that carries the server's
  message (an unknown server is the answer, not a wrong path).
- Smoke test: the exact URL with and without a directory, the fallback, the
  server's own 404.

## Deferred — needs a live check

The elicitation poll uses the undocumented
`GET /api/session/global/form?location…`; v2.4.5 documents
`GET /api/form?location` ("pending forms for a location"). Both return
`{location, data}` and are empty right now, so their sets cannot be
compared without a real elicitation. Switching blind risks silencing a
shipped feature if the documented route labels location-owned forms
differently. Action: during a real elicitation, fetch both and switch
only on an identical result (documented route first, legacy on 404).

## Non-goals

Add/remove servers, Integrations-based auth, resources, MCP-aware
transcript rendering, client-hosted MCP, a status badge on the header's
plug button.

## Testing

- `scripts/dashboard-smoke.js`: `normalizeMcpList` keeps `title` /
  `integrationID`; `mcpStatusMeta` covers `pending` and unknown statuses;
  `McpStatusHub` matches by driver and directory and stops after
  unsubscribe; the `mcp:` normalizer wraps the unwrapped shape in
  `servers` and leaves `{"servers": …}` and unrelated sub-keys untouched;
  every `mcp:` example line in the guide and the agent reference uses the
  `servers` wrapper (the docs drifted once — "three places, one truth" is
  now checked).
- Manual: open the popup, connect/disconnect a server from the TUI (or
  let a server finish connecting) and watch the row update without
  Refresh; confirm the "Connecting…" label; start a session from a block
  with the unwrapped `mcp:` shape and confirm the gate compares canonical
  `mcp.servers.*` paths (proposing nothing when the server is already
  configured that way).
