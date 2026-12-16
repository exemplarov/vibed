# 2026-12-16 — vibed: copy button under every prompt and answer (spec/021)

A message could only leave the chat by hand-selection, and a selection
copies the rendered HTML — fences lose their backticks, links their URLs —
and walks through Thinking and tool calls unless steered around. Every
mainstream chat UI has a per-message copy button; vibed had none, and for
an Obsidian plugin the natural destination of an answer is a note, which
wants markdown. Unreleased (no version bump); working tree committed.
Spec: `spec/021-copy-message.md`.

## What is copied

| Message | Payload |
| --- | --- |
| User prompt | its text, as typed |
| Assistant answer | the **text parts** in order, joined by blank lines, each trimmed — the markdown source, not the rendered DOM |
| Thinking | never |
| Tool calls | **never — not even one-liners** |
| Nothing to copy | no button at all |

Tool calls were the open question (concise one-liners vs. skip). Skipped:
the button's contract is "give me the answer", and a synthetic
`bash: npm test` line the model never wrote is noise in every paste target
(note, issue, another chat) — ChatGPT and Claude copy prose only for the
same reason. A call that matters (the command, a patch) is a select-away in
its Input block. A "what did the agent do" export would be a different
feature.

## What changed

| Area | Change | Where |
| --- | --- | --- |
| Source tracking | `textPartSource` (`WeakMap`, element → markdown). `renderTextPart` and the streaming delta path are its only writers, so the source follows the element across the full render, the in-place MCP App patch and the live stream | `main.js` helpers + pane |
| Extraction | `copyableMessageText(record)` — pure: the prompt text, or the body's direct `.oc-text` children (direct only, so a nested `.oc-text` cannot double up; unregistered → rendered text) | `main.js` helpers |
| UI | `renderMessageActions` (row + icon button under the bubble/body, rebuilt with the message and after an in-place patch), `updateCopyControl` (the one place that flips visibility), `copyMessage`, `flashCopied` (icon → check for 1.5 s) | `main.js` pane |
| Streaming | the delta path registers the source and shows the row on the first text delta; thinking alone never does | `appendStreamDelta` |
| Styles | `.oc-msg-actions` / `.oc-msg-copy`: flat 1.6rem hit box, xs icon; an answer's button always visible, a prompt's fades in on hover / `:focus-within` | `styles.css` |
| Docs | README "Copy message" bullet + the clipboard privacy line; AGENTS.md code map | `README.md`, `AGENTS.md` |
| Test | extraction, rendering (row position, hidden when empty), streaming, click (payload, acknowledgement, revert); stub DOM gained `insertBefore`, attribute recording, a resolving `MarkdownRenderer.render` | `scripts/dashboard-smoke.js` |

## Verification

- `node --check main.js` ok; `node scripts/dashboard-smoke.js` 59/59 (58 + 1).
- Mutation check: removing the streaming reveal and changing the
  blank-line join each fail the new check; both reverted.
- Not yet verified by hand in Obsidian (stubbed DOM only) — see below.
- Installed for testing to `~/vaults/loomp-os/.obsidian/plugins/vibed/`
  (the vault's dev clone: the four-file overlay over `65624fd`, as every
  previous install there). The vault's hot-reload plugin reloads vibed on
  the `main.js`/`styles.css` mtime change.

## To check by hand

- Copy an answer with a code fence into a note — the fence survives.
- Hover a prompt — the button fades in; Tab from the composer reaches it.
- Copy mid-stream; open a tool-only step — no button.
- Icon size / hit box of `.oc-msg-copy` next to the other icon buttons.

## Follow-ups (not done)

- Per-block copy buttons on tool Input / Output (IDE-style).
- Release: bump manifest + README badge (0.26.0), tag, publish.
