# spec/021 — Copy button under every message

Status: implemented (unreleased)

## Problem

A prompt or an answer in the chat could only leave the transcript by
selecting it by hand — and a selection copies the *rendered* HTML: code
fences lose their backticks, headings their `#`, links their URLs, and the
selection walks straight through Thinking blocks and tool calls unless you
steer around them. Every mainstream chat UI (ChatGPT, Claude, LM Studio)
has a copy button per message; vibed had none. For an Obsidian plugin the
gap hurts more than usual: the natural destination of an agent's answer
is a note, and what a note wants is markdown.

## Design

One icon button in an action row under the message, for user prompts and
assistant answers alike — the chat tab, the session dialogue (spec/020)
and the read-only transcripts all share `SessionChatPane`, so all three
get it.

| Decision | Choice | Rationale |
| -------- | ------ | --------- |
| Payload | A prompt: its text as typed. An answer: its **text parts** in order, joined by blank lines, each trimmed. | Blank lines reproduce the visual breaks between parts; outer whitespace of a part is model noise, inner formatting (indented lists, code) is untouched. |
| Source | The markdown the model wrote, not the rendered DOM | The paste target is usually a note: fences, lists and links must survive. Read from the parts on screen rather than the message payload — while a turn streams, the text exists only in the DOM (`live:text` buffers), and right after a part ends it exists *only* there until the reconcile. |
| Thinking | Not copied | Explicitly out: it is the model's scratchpad, not the answer. |
| Tool calls | **Not copied at all** — not even as one-liners | Weighed both. A concise `bash: npm test` line between two paragraphs reads as context in the transcript, but the button's contract is "give me the answer", and in every destination (a note, an issue, another chat) a synthetic line the model never wrote is noise — and a format decision that is wrong for some paste target. The mainstream UIs copy prose only for the same reason. A call that *does* matter (the command the agent ran, a patch) is a select-away in its Input block. If a "what did the agent do" export is wanted later, that is a transcript-export feature, not this button. |
| Nothing to copy | No button | An answer that only thought or only ran tools, one that has not produced text yet, a prompt without text: the row is hidden rather than shown as a control that does nothing. |
| Streaming | The button copies what is on screen so far | It appears with the first text delta and tracks the part; thinking alone never shows it. |
| Feedback | The icon flips to a check for 1.5 s | The common chat acknowledgement; no toast to dismiss. A clipboard failure is a notice. |
| Visibility | An answer's button is always on show; a prompt's fades in on hover / keyboard focus | As in ChatGPT and Claude: the answer is what gets copied, the user's own prompt rarely. The row keeps its space so nothing shifts on hover. |

Out of scope: system / synthetic notes (nothing to copy), tool Input /
Output blocks (a per-block copy button is a possible follow-up), exporting
a whole transcript.

## Mechanism

```
renderMessageBody ──▶ body rendered ──▶ renderMessageActions(record)
                                          row + button, updateCopyControl()
patchAssistantBody ─▶ body patched in place ──▶ renderMessageActions(record)
text delta ─────────▶ source ← buffer ──▶ (row hidden? updateCopyControl)
click ──────────────▶ copyableMessageText(record) ──▶ clipboard ──▶ ✓ 1.5 s
```

- `textPartSource` (a `WeakMap`, element → string) holds the markdown
  behind every rendered text part. `renderTextPart` and the streaming
  delta path are its only writers, so the source always follows the
  element — across the full render, the in-place MCP App patch, and the
  live stream.
- `copyableMessageText(record)` is a pure function of the record: the
  prompt text, or the body's direct `.oc-text` children joined (direct
  children only, so a stray `.oc-text` nested in markdown cannot double
  up; an unregistered element falls back to its rendered text).
- The row is rebuilt with its message; `updateCopyControl` is the one
  place that flips its visibility, so the streaming path and the render
  paths share the rule.

## Testing

- `scripts/dashboard-smoke.js`: extraction (order, blank-line join,
  trimming, reasoning / tools / nested / blank parts skipped, rendered-text
  fallback, prompt as typed, system notes empty); rendering (the row is
  the last child under prompt and answer, hidden for tools-only and
  empty answers); streaming (thinking keeps it hidden, the first text
  delta shows it, it tracks the part to its end); click (clipboard
  payload, check acknowledgement and revert). The stub DOM gained
  `insertBefore`, attribute recording and a resolving
  `MarkdownRenderer.render` for it.
- Manual: copy an answer with a code fence into a note (the fence
  survives); hover a prompt (the button fades in); copy mid-stream; open a
  tool-only step (no button); Tab from the composer reaches the button.
