# 2026-12-07 — vibed: `opencode:` config generator and sync tool (spec/018)

Implementation of `spec/018-opencode-config-generator.md`, following the
key compatibility audit in `2026-12-07_vibed_mcp-parity.md`. Unreleased.

## Request

Mark the per-key block format (`mcp:` and friends) deprecated and replace it
with a generic `opencode.json` generator that supports every local config
key. Sync by merging top-level keys and replacing the rest, through a tool
in the toolbar menu that shows a side-by-side diff with an Apply button;
show a warning with a button to that tool in the widget when a sync is
needed; turn the `?` button into a tools (hammer) button.

## What changed

| Area | Change | Where |
| --- | --- | --- |
| Parser | `opencode:` opens the only indentation-aware section of the simple line format. It nests to any depth: `key: value` is a scalar (JSON when it parses, text otherwise), `key:` opens a nested block, `- item` lines make a list. Tabs and spaces both indent. Existing blocks are unaffected: indentation still does not matter outside the section | `parseOpenCodeValue`, `lineIndent`, `parseIndentedValue`, `parseBlockConfig` |
| Key knowledge | The published schema's top-level keys are bundled (31 current, 19 deprecated, `update` global-only) for autocomplete inside the section and for notes on deprecated, global-only and unknown keys (`mcps` → "did you mean mcp?"). Unknown keys are flagged, never blocked | `OPENCODE_CONFIG_KEYS`, `OPENCODE_DEPRECATED_KEYS`, `openCodeKeyNote` |
| Sync plan | Each declared top-level key replaces the file's value for that key; every other top-level key of the file is kept; nothing is removed. A missing file is created with `$schema` unless the block sets its own. Pure function | `planOpenCodeSync`, `topLevelJsonBlocks` |
| Sync tool | One section per directory: status chip, key rows with add / replace / unchanged chips and notes, **Current** vs **After apply** side by side with the changed keys' blocks highlighted, Apply and Apply all. Writes the file, asks the server to reload its config, re-reads | `OpenCodeSyncModal`, `openCodeSyncStatus`, `styles.css` `.oc-sync-*` |
| Widget warning | "OpenCode config from this block is not applied: …" with a **Sync** button that opens the tool; recomputed on every load and after an apply. Notices can now carry an action button. A non-object value, a non-OpenCode connector, an unreadable file, and a key declared both ways each produce their own notice | `pushOpenCodeSyncNotices`, `opencodeSyncDirectories`, `openOpenCodeSync`, `renderNotices` |
| Toolbar | The `?` button is a hammer **Tools** button; its menu leads with *Sync OpenCode config…* (disabled, with the reason, when the block has no `opencode:` key), then the existing help and authoring items | `SessionsDashboard.mount` |
| Session start | No dialogue. If the block's config is not applied in the session's directory, a notice names the tool. The config is applied only through the tool | `runSnippetConfigGate` |
| Autocomplete | Direct children of an `opencode:` opener get OpenCode's config keys (current first, deprecated with their replacement). The legacy keys' hints say deprecated | `inOpenCodeSection`, `VibedBlockSuggest`, `VIBED_BLOCK_KEYS` |
| Docs | README (feature list, authoring, options table, snippet-config section), `AGENT_REFERENCE_MD`, `VIBED_HELP_MD`, the repo `AGENTS.md` quick reference, spec/007 status note | README, `main.js`, `AGENTS.md`, `spec/007`, `spec/018` |

## Decisions

- **Keys are OpenCode's, not vibed's.** The request's example used `mcps`;
  OpenCode's key is `mcp` (no `mcps` exists in its schema or docs — `/mcps`
  is the TUI command). The generator passes keys through verbatim and flags
  `mcps` with a "did you mean mcp?" note.
- **Nesting to any depth.** The first draft allowed one level plus inline
  JSON. MCP servers sit four levels deep (`mcp.servers.<name>.headers.*`),
  so the section is parsed recursively.
- **The file is the baseline, not the server's effective config.** The
  legacy gate compares against `GET /api/config`; the sync tool compares
  against `.opencode/opencode.json`, because that file is what it writes.
  Keys a global config provides still count as "add" here.
- **`update` is the only documented global-only key** ("Project-level
  values are ignored", config docs). It is flagged, not blocked.
- **`skills` stays outside the generator.** Its `{id, install}` entries run
  installers, which a config file cannot express.
- **The tool shows the current file.** A diff needs both sides, so a
  directory config holding API keys shows them in the tool's Current column
  (local only). The README says so; the session-start dialogue keeps its
  no-live-values rule.
- **Nothing is written at session start for `opencode:`.** The request put
  the write behind the tool's Apply button; session start only points there.

## Verification

- `node --check main.js` passes.
- `node scripts/dashboard-smoke.js`: 41 of 41 checks (5 new): the section
  parser (nesting, lists, JSON-first scalars, tabs, inline and whole-block
  JSON, section end, no leak into top-level keys, existing-block
  behaviour), the planner (replace, keep, new file, own `$schema`, key
  order, notes), `topLevelJsonBlocks` and `inOpenCodeSection`, the snippet
  extraction, and a dashboard + tool run against a temp directory
  (warning with button, error cases, overlap warning, Apply writes the
  file, warning clears, a JSONC file is reported and never written).
- The docs check also asserts that both embedded guides show the
  `opencode:` section, mark the per-key format deprecated, and never
  mention `mcps`.

## Open items

- Not yet checked by hand in Obsidian: the hammer icon (the code falls back
  to `wrench` if the icon set lacks it), the side-by-side layout, and that
  the running server reloads its config after Apply.
- The insert-block form has no `opencode:` field; the section is written by
  hand, with autocomplete.
- Saved agent references in vault folders keep their old text until *Save AI
  agent reference (AGENTS.md)* is re-run.
- Release: spec/017 and spec/018 are committed but untagged. Both would
  ship together as the next version.
