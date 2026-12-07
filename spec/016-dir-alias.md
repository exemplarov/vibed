# spec/016 — `dir:` alias for `dirs:`

Status: implemented (unreleased)

## Problem

A vibed block lists directories with `dirs:` — and already accepts a
single directory without list syntax (`dirs: ~/spaces/my-project`). The
singular spelling, `dir: ~/spaces/my-project`, is what many people reach
for first, especially since the dashboard's own filter box speaks `dir:`.
But the key was silently ignored: the block fell back to the connector's
configured directories (or rendered as a pinned widget when combined with
`sessions:`), with no hint that `dir:` meant nothing.

## Design

`dir` is an alias of `dirs`, folded into it at parse time so every
consumer sees one canonical shape:

- `parseBlockConfig` runs both result paths (JSON body and the simple
  `key: value` format) through a pure `mergeDirAlias(config)`.
- Values are whatever `dirs` accepts: a string (`dir: ~/a`) or a list
  (`dir:` + `- item` lines, or a JSON array). No comma splitting —
  paths may contain commas and `dirs` does not split either.
- Both keys in one block merge into one list: `dirs` entries first, then
  `dir` entries, deduplicated after trimming. Blank entries drop.
- The `dir` key does not survive parsing; only `dirs` remains.

Because the fold happens before any consumer reads the options, a
`dir:` entry behaves exactly like a `dirs:` entry everywhere: listing
filters, the `~`/subtree/missing-directory notices, the New session
picker, copy-as-block (which emits the canonical `dirs:`), and pinned
widget mode (`sessions:` plus `dir:` is a full dashboard, not a widget).

Scope: the block DSL only. `globalThis.vibed` API calls keep taking
`dirs`; the undocumented `directories` fallback is unchanged.

## Authoring UX

- `dir` joins `VIBED_BLOCK_KEYS` (autocomplete shows it with a one-line
  description right after `dirs`).
- List-item completion under a `dir:` owner line offers the connector's
  configured directories, same as under `dirs:`.
- README option table, the embedded agent reference (`AGENT_REFERENCE_MD`),
  the in-app help (§2) and the AGENTS.md quick reference mention the alias.

## Testing

- `scripts/dashboard-smoke.js`: merge order and dedupe, alias removal,
  scalar and list forms, JSON bodies, untouched blocks without either
  key, canonical copy-as-block output, and a `sessions:` + `dir:` block
  leaving widget mode and feeding `rawDirEntries()`.
- Manual: type `dir` inside a vibed fence (autocomplete), render a block
  with both keys, copy it back and confirm only `dirs:` is emitted.
