# spec/018 — `opencode:` config generator and replace-style sync

Status: implemented (unreleased)

Context: spec/007 introduced per-key "root state" config (`mcp`, `commands`,
`agents`, …) behind a subset-diff consent gate. spec/017's compatibility
audit confirmed those keys are OpenCode V2 config keys — and showed the cost
of the per-key design: every key needs its own vibed plumbing, docs and
hints, and only a fixed list is possible. This spec replaces it with one
generic key whose value is OpenCode's own config, and gives it a simpler
sync model with an explicit tool.

## Design

### A. Block key `opencode:`

- The value is an OpenCode config object, verbatim: what the block wants in
  the directory's `.opencode/opencode.json`, as far as the block is
  concerned. Keys are OpenCode's own (`mcp` with `servers`, `commands`,
  `agents`, `instructions`, `plugins`, …) — never vibed names.
- Simple line format: `opencode:` on its own line, then indented lines
  beneath it — the only place in the simple format where indentation
  matters. The section nests to any depth: `key: value` is a scalar, `key:`
  with nothing after it takes the more-indented lines beneath as a nested
  block, and `- item` lines beneath a key make a list. A value parses as
  JSON when it is valid JSON (`true`, `2000`, `"quoted"`, arrays, objects)
  and as plain text otherwise (`build`, `zai/glm-5.3`). Tabs and spaces both
  indent. Inline JSON on the `opencode:` line and the whole-block JSON form
  work too. The section ends at the next line indented no deeper than
  `opencode:` itself.
- Every OpenCode V2 config key is accepted. vibed bundles the published
  schema's key list (opencode.ai/config.json, 2026-12-07) for autocomplete
  inside the section and for warnings in the sync tool: deprecated V1 names
  (`agent`, `command`, `provider`, `reference`, …), the key OpenCode ignores
  in project config (`update`), and keys unknown to vibed's list. Warnings
  only — OpenCode may add keys before vibed's list catches up.
- A value that is not an object is a config error (dashboard error notice).

### B. Sync semantics

- Target: `<dir>/.opencode/opencode.json`, one per directory the block lists.
- **Merge top-level keys, replace the rest.** Each top-level key the block
  declares replaces the file's value for that key wholesale. Every other
  top-level key of the file is kept — including the spec/007 gate's
  `x-vibed` marker. No top-level key is ever removed.
- A missing file is created, with `$schema: https://opencode.ai/config.json`
  unless the block sets its own.
- A file vibed cannot parse (JSONC, non-object root) is reported and left
  alone.
- The plan is pure: `planOpenCodeSync(desired, current)` returns
  `{ inSync, after, keys: [{ key, kind: add | replace | same, note }] }`;
  `note` is the key's flag as a sentence (empty for a current key).

### C. Sync tool — toolbox menu → "Sync OpenCode config…"

- One section per directory: status, the declared keys with
  add / replace / unchanged chips and their flags, and — when not in sync —
  the file side by side: **Current** vs **After apply**, pretty-printed, with
  the blocks of keys that change highlighted.
- **Apply** writes one directory's file and asks the server to reload its
  config; **Apply all** covers every out-of-sync directory. Both are
  disabled when there is nothing to do.
- Offered whenever the block has an `opencode:` key; otherwise the menu item
  is disabled with a hint.

### D. Widget warning

The dashboard's notice strip shows "OpenCode config in this block is not
applied: `<dirs>`" with a **Sync** button that opens the tool. Recomputed on
every dashboard load and after an apply. Silent when in sync.

### E. Toolbox menu

The toolbar's `?` ("Help and authoring") button becomes a hammer **Tools**
button. Its menu lists the sync tool first, then the existing help and
authoring items.

### F. Session start

`opencode:` opens no dialogue. If a session starts in a directory where the
block's config is not applied, a Notice says so and points at the tool; the
config is applied only through the tool.

### G. Deprecation

- `mcp`, `commands`, `agents`, `providers`, `references`, `default_agent`
  are deprecated in favour of `opencode:`. They keep working unchanged
  through the spec/007 gate (deep merge + marker) and are marked deprecated
  in autocomplete, README, agent reference and guide.
- `skills` stays: its `{id, install}` entries run installers, which config
  cannot express. Plain skill sources may also be declared as
  `opencode.skills`.
- Both forms in one block are allowed; each is applied by its own mechanism.
  A top-level key declared both ways is flagged in the sync tool.

## Non-goals

- Removing the deprecated keys or migrating existing blocks automatically.
- Validating values against the full schema — OpenCode's loader validates
  nested shapes; vibed only knows top-level key names.
- Writing anywhere but the highest-precedence local slot; global config.
- Diffing against the server's effective config: the file is the target, so
  the file is the baseline.

## Testing

- `scripts/dashboard-smoke.js`: the parser's `opencode:` section (indented
  keys, JSON-first scalars, nested lists, inline JSON, section ends at the
  next unindented line, nothing leaks to top-level keys); the planner
  (replace declared keys, keep undeclared ones, new file + `$schema`, flags
  for deprecated / global-only / unknown keys, in-sync detection); the
  highlight ranges over pretty-printed JSON; the autocomplete section
  detection.
- Manual: a block with `opencode:` → warning strip → Sync tool → side-by-side
  → Apply → file written, warning gone, server picked up the config; hammer
  menu with the tool disabled for blocks without `opencode:`; a Notice on
  session start while out of sync.

## Implementation notes

- `main.js`: `parseOpenCodeValue`, `lineIndent`, `parseIndentedValue` (the
  section parser, used by `parseBlockConfig`); `OPENCODE_CONFIG_KEYS`,
  `OPENCODE_DEPRECATED_KEYS`, `OPENCODE_GLOBAL_ONLY_KEYS`,
  `openCodeKeyInfo` / `openCodeKeyNote`, `planOpenCodeSync`,
  `topLevelJsonBlocks`, `openCodeOverlapKeys`; `openCodeSyncStatus`,
  `shortDirectory`; `OpenCodeSyncModal`; on `SessionsDashboard`:
  `opencodeSyncDirectories`, `pushOpenCodeSyncNotices`,
  `openOpenCodeSync`, and notices that may carry an `action`; the
  `runSnippetConfigGate` notice; `inOpenCodeSection` + the `opencode`
  suggestion kind in `VibedBlockSuggest`.
- The bundled key list is a snapshot (2026-12-07). An unknown key is only
  flagged, never blocked, so a newer OpenCode key still syncs.
- A block that declares one key both ways gets a warning in the dashboard
  and in the tool.
- The sync tool renders the directory's current file (the diff needs both
  sides), so a file holding API keys shows them in the tool's **Current**
  column. The session-start dialogue keeps its no-live-values rule.
- Still to check by hand in Obsidian before release: the hammer icon
  renders (falls back to `wrench` otherwise), the side-by-side layout, and
  that a local server reloads after Apply.
