# 2026-12-07 — vibed: `dir:` alias for `dirs:` (spec/016)

## Report

A vibed block spelled its directory option only as `dirs:` — even for a
single directory. The singular `dir:` (what the dashboard's own filter
box uses, and what many reach for first) was silently ignored: the block
fell back to the connector's configured directories, or rendered as a
pinned widget when combined with `sessions:`. Counterintuitive, no hint.

## Changes (spec/016, `spec/016-dir-alias.md`)

- `parseBlockConfig` folds `dir` into `dirs` on both result paths (JSON
  body and simple `key: value` format) via a pure `mergeDirAlias`. Values
  are whatever `dirs` accepts (string or list); when both keys appear
  their entries merge — `dirs` first, then `dir`, deduplicated. Only the
  canonical `dirs` key survives parsing.
- Fold-at-parse means a `dir:` entry behaves exactly like `dirs:`
  everywhere: listing filters, `~`/subtree/missing-dir notices, the
  New-session picker, copy-as-block (emits `dirs:`), and pinned widget
  mode (`sessions:` + `dir:` is a full dashboard).
- Authoring UX: `dir` joins the autocomplete key list; list-item
  completion under a `dir:` owner line offers configured directories.
- Docs: README option table, `AGENT_REFERENCE_MD`, in-app help §2,
  AGENTS.md quick reference, `examples/sessions.md`.

## Checks

- `node --check main.js` — pass.
- `node scripts/dashboard-smoke.js` — pass, including the new
  "dir: is an alias for dirs: and merges with it (spec/016)" check.

## Notes

- Not released: version stays 0.23.0 — the release commit sets the spec's
  version and bumps the manifest/README badge. Before publishing, save the
  agent reference into vault folders again so `AGENTS.md` files carry the
  updated options line.
- Out of scope, unchanged: the `globalThis.vibed` API keeps taking
  `dirs`; the undocumented `directories` fallback is left alone. Repeated
  scalar `dir:` lines follow the simple parser's rule for every key (last
  one wins) — use list form for several entries.
