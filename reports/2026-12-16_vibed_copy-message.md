# 2026-12-16 — vibed: copy buttons — per prompt, one per response (spec/021)

A message could only leave the chat by hand-selection, and a selection
copies the rendered HTML — fences lose their backticks, links their URLs —
and walks through Thinking and tool calls unless steered around. Every
mainstream chat UI has a copy button per message; vibed had none, and for
an Obsidian plugin the natural destination of an answer is a note, which
wants markdown. Released as 0.26.0. Spec: `spec/021-copy-message.md`.

## Two cuts

1. **Per message** (first commit, `80d54ec`): a button under every prompt
   and every assistant message. Too verbose in practice — one OpenCode
   turn is written as several assistant messages (one per step), so a
   single answer grew a button under each of its blocks.
2. **Per response** (rework): a prompt keeps its button; a response — the
   run of assistant messages since the previous prompt — has exactly one,
   under its last message, shown only once the response has finished, and
   it copies the text of all its steps.

## What is copied

| Unit | Payload |
| --- | --- |
| User prompt | its text, as typed |
| Response (all assistant messages after the previous prompt) | their **text parts** in order, joined by blank lines, each trimmed — the markdown source, not the rendered DOM |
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

## "Finished"

A run is unfinished while it holds a message of the running turn
(`liveStepIds`: step started, listing-delivered while busy, or the last run
adopted when a view opens mid-stream; cleared by `setBusy(false)`). Keyed
off turn bookkeeping rather than position, because position gets two cases
wrong: a queued prompt pinned under a streaming answer, and the moment
after sending where the session is busy but the turn's first step does not
exist yet (a position rule blanks the previous answer's button there).

## What changed

| Area | Change | Where |
| --- | --- | --- |
| Source tracking | `textPartSource` (`WeakMap`, element → markdown). `renderTextPart` and the streaming delta path are its only writers | `main.js` helpers + pane |
| Extraction | `messageTextParts(record)` (direct `.oc-text` children), `copyableMessageText(record)` (prompt), `copyableResponseText(run)`, `responseHasText(run)` — pure | `main.js` helpers |
| Placement | `syncCopyControls()` walks `this.order`, splits it into runs of assistant messages and shows one button under a run's last message iff the run is finished and has text; `scheduleCopySync()` coalesces it into a microtask; `loadOlder` runs it synchronously (rows add height before the viewport anchor is recomputed) | `main.js` pane |
| Turn bookkeeping | `liveStepIds` + `adoptLiveRun()`; hooks in `ensureAssistantMessage`, `upsertMessage` (new assistant record while busy), `setBusy`, `resetMessages`, `removeMessage`, `loadInitial` | `main.js` pane |
| UI | `renderCopyButton`, `copyMessage`, `flashCopied` (icon → check for 1.5 s) | `main.js` pane |
| Styles | `.oc-msg-actions` / `.oc-msg-copy`: flat 1.6rem hit box, xs icon; a response's button always visible, a prompt's fades in on hover / `:focus-within` | `styles.css` |
| Docs | README "Copy message" bullet + the clipboard privacy line; spec/021; AGENTS.md code map | `README.md`, `spec/021`, `AGENTS.md` |
| Test | extraction; transcript (one button under the last step of a three-step response with a tool-only tail); appended / removed step; running turn (announced, streamed, listing-delivered steps, queued prompt below); mid-stream adoption; click payloads. Stub DOM gained `insertBefore`, attribute recording, a resolving `MarkdownRenderer.render` | `scripts/dashboard-smoke.js` |

## Verification

- `node --check main.js` ok; `node scripts/dashboard-smoke.js` 59/59 (58 + 1).
- Mutation check: ignoring live ids, placing the button under the first
  step, not clearing live ids at turn end, skipping the listing hook and
  not hiding a superseded row each fail the check; all reverted.
- Installed for testing to `~/vaults/loomp-os/.obsidian/plugins/vibed/`
  (the vault's dev clone: the four-file overlay over `65624fd`, as every
  previous install there). The vault's hot-reload plugin reloads vibed on
  the `main.js`/`styles.css` mtime change.
- Released as 0.26.0: tag `0.26.0` → release workflow success; GitHub
  release is Latest with `main.js`/`manifest.json`/`styles.css`
  byte-identical to the tag.
- Not yet verified by hand in Obsidian (stubbed DOM only) — see below.

## To check by hand

- A multi-step answer: exactly one button, under its last block; copying
  gives the text of all steps; a code fence survives into a note.
- Send a prompt: the previous answer's button stays; the new one appears
  only when the turn ends (also after Stop / an error).
- Queue a prompt while a turn runs: the streaming answer stays
  button-less.
- Hover a prompt — the button fades in; Tab from the composer reaches it.
- Load older messages: the view stays put (rows placed before the anchor).
- Icon size / hit box of `.oc-msg-copy` next to the other icon buttons.

## Follow-ups (not done)

- Per-block copy buttons on tool Input / Output (IDE-style).
- Hand verification in Obsidian of the items above (released on the
  stubbed-DOM evidence alone).
