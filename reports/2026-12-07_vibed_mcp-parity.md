# 2026-12-07 — vibed: MCP parity shipped (spec/017)

Implementation of `spec/017-mcp-parity.md` — direction A ("parity fixes")
of `2026-12-07_vibed_mcp-inventory.md`. Unreleased; working tree committed.

## What changed

| Area | Change | Where |
| --- | --- | --- |
| MCP list | `normalizeMcpList` keeps `title` and `integrationID` (`""` when the server does not send them) | `main.js` `normalizeMcpList` |
| Status labels | `pending` → "Connecting…" with its own style; `mcpStatusMeta(status)` is the single lookup, unknown statuses fall back to raw text + muted style | `MCP_STATUS_META`, `mcpStatusMeta`, `styles.css` `.oc-env-status-pending` |
| Popup row | Shows the server's display title when it differs from the config name; the name stays beside it in muted monospace (it is what config files and the actions use) | `SessionEnvironmentModal.renderMcpSection`, `styles.css` `.oc-env-row-main .oc-env-item-desc` |
| Live status | `mcp.status.changed` events re-fetch the MCP list of open environment popups (300 ms debounce, same connector + same directory only; skipped while a connect/disconnect is in flight; unsubscribed on close) | `McpStatusHub`, `mcpStatusEventMatches`, `handleServerEvent`, `SessionEnvironmentModal` |
| `mcp:` snippet | Legacy shape (servers directly under `mcp`) is normalized to `{"servers": {…}}` before the gate sees it — nothing is rejected | `normalizeMcpSnippetValue`, `extractSnippetSessionConfig` |
| Quick-start guide | New "MCP servers" subsection: example, remote/local variants, what the gate does, the legacy note, where servers show up at runtime | `VIBED_HELP_MD` |
| Other docs | README example + note, agent reference example + key list, `mcp` autocomplete detail — all on the canonical shape; spec/007 erratum | README, `AGENT_REFERENCE_MD`, `VIBED_BLOCK_KEYS` |

## Correction to the inventory report

The inventory called the unwrapped `mcp: {"name": {…}}` form invalid config
that "the server drops". That was an inference from the live config chain's
key paths, never tested — and it is wrong. OpenCode's published config schema
(`opencode.ai/config.json`) defines the top-level `mcp` object as
`{ timeout, servers }` **plus** `additionalProperties` matching a server
config, marked `deprecated: true`. Servers directly under `mcp` are the
legacy shape: still accepted, just deprecated.

Consequences, applied:

- The first implementation of spec/017 §D *rejected* the unwrapped shape
  with an error at session start. Since vibed's own README documented
  exactly that form until today, any block written from the docs would have
  started failing. Replaced by normalization: legacy and canonical blocks
  now produce the same desired state (verified — see below).
- The inventory report's finding 1 and spec/017 §Problem 3 / §D carry the
  corrected statement.

Why the normalization is needed (verified, not inferred): a throwaway
directory with `mcp: {"vibed-probe-legacy": {…}}` (no `servers`) in its
`.opencode/opencode.json` is reported by `GET /api/config` as
`mcp.servers.vibed-probe-legacy`. The server normalizes V1 entries. vibed's
consent dialogue compares the block's paths against that report, so without
the same normalization a legacy-shaped block would never match and would be
offered for writing on every start — even after consent.

## Key compatibility audit

Question raised: is the block format the same as OpenCode's config format?
Checked every snippet key against the published V2 config schema
(`opencode.ai/config.json`), the docs, and Context7.

- No `mcps` key exists; the key is `mcp` and V2 groups servers under
  `mcp.servers` ("V2 does not place server names directly under `mcp`").
  `/mcps` is the TUI command for managing servers.
- All seven root-state keys (`default_agent`, `agents`, `mcp`, `providers`,
  `commands`, `references`, `skills`) are OpenCode V2 config keys, none
  deprecated; values are passed through verbatim. The singular
  `agent`/`command`/`provider`/`reference` are V2's deprecated V1 names.
- `model`, `agent`, `permissions`, `environment` are session-level values
  sent to the session API, not config keys.
- One mismatch, in a hint: `references` was described as "(list)"; OpenCode
  expects a named map (`{"docs": "../docs"}`). Autocomplete detail fixed.

## Verification

- `node --check main.js` — ok. `node scripts/dashboard-smoke.js` — 36/36.
  New checks: normalizer keeps `title`/`integrationID` + `pending` label;
  `McpStatusHub` fan-out by driver and directory, unsubscribe, throwing
  listener isolation; `mcp:` normalization (legacy → `servers`, canonical
  and `timeout` pass through); every `mcp:` example line in the guide and
  the agent reference uses the `servers` wrapper (negative-tested: a legacy
  example line is flagged).
- End-to-end in Node: the guide's example parses as real DSL and reaches the
  gate as `mcp.servers.kangram`; a legacy-shaped block yields the identical
  desired state; `diffRootState` against a directory that already has the
  server canonically returns no changes (nothing offered).
- Wiring assumptions checked in code: `ConnectorDriver` stores `plugin`;
  the event stream is constructed with the driver itself, so hub identity
  matches the chat view's `driver`; `load()`/`loadMcp()` guard a popup closed
  mid-fetch.
- Caught in review: the muted secondary-text style was scoped to plain list
  rows only — the MCP row's config name would have rendered unmuted. Added
  a scoped rule.

Not verified (needs Obsidian + a live server): the live refresh in the
popup, the "Connecting…" label, and the gate dialogue for a legacy block.

## Open

- **Release**: not tagged. Suggested `0.23.2` (parity fixes, one of them a
  regression-risk fix) once the manual checks above pass.
- **Form route** (spec/017 "Deferred"): switch the elicitation poll to the
  documented `GET /api/form` only after comparing both routes during a real
  elicitation.
- **Vault agent references**: folders with a saved AI agent reference still
  carry the pre-alias, pre-`servers` text; re-run *Save AI agent reference
  (AGENTS.md)* to refresh them.
- Next MCP directions (inventory §4): B manage servers + Integrations auth,
  C resources browser, F snippet `mcp:` form authoring.
