# spec/021 — Copy button: per prompt, one per response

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

The first cut put the button under every assistant message. That is too
verbose: one OpenCode turn is written as **several assistant messages**
(one per step — reasoning + tool call, text, tool call, text…), so a
single answer grew a button under each of its blocks. What reads as one
response to the user is the run of blocks since their previous prompt.

## Design

| Decision | Choice | Rationale |
| -------- | ------ | --------- |
| Prompt | A button under the bubble; copies the text as typed. Shown when the prompt has text. | One per prompt; nothing to aggregate. |
| Response unit | **The run of assistant messages since the previous prompt** (everything after the user's last input, up to the next one). | That is the block the user reads as "the answer", whatever number of steps the turn took. |
| Placement | **One button, under the last message of the run** — even when that step is a tool call and the text lives in earlier steps. | "At the end of the block". No button under the other steps. |
| Payload | The **text parts** of every message in the run, in order, joined by blank lines, each trimmed. | Blank lines reproduce the breaks between parts and between steps; outer whitespace of a part is model noise, inner formatting (indented lists, code) is untouched. |
| Source | The markdown the model wrote, not the rendered DOM | The paste target is usually a note: fences, lists and links must survive. Read from the parts on screen rather than the message payloads — while a turn streams, the text exists only in the DOM (`live:text` buffers), and right after a part ends it exists *only* there until the reconcile. |
| Thinking | Not copied | Explicitly out: it is the model's scratchpad, not the answer. |
| Tool calls | **Not copied at all** — not even as one-liners | Weighed both. A concise `bash: npm test` line between two paragraphs reads as context in the transcript, but the button's contract is "give me the answer", and in every destination (a note, an issue, another chat) a synthetic line the model never wrote is noise — and a format decision that is wrong for some paste target. The mainstream UIs copy prose only for the same reason. A call that *does* matter (the command the agent ran, a patch) is a select-away in its Input block. If a "what did the agent do" export is wanted later, that is a transcript-export feature, not this button. |
| Finished | The button appears **only once the response has finished**: no message of the run belongs to the turn that is still running. | A half-written answer is not worth copying yet, and a button that appears mid-stream invites a copy that is immediately stale. |
| Nothing to copy | No button | A run that only thought or only ran tools has no button; neither does a prompt without text. |
| Feedback | The icon flips to a check for 1.5 s | The common chat acknowledgement; no toast to dismiss. A clipboard failure is a notice. |
| Visibility | A response's button is always on show; a prompt's fades in on hover / keyboard focus | As in ChatGPT and Claude: the answer is what gets copied, the user's own prompt rarely. The row keeps its space so nothing shifts on hover. |

Out of scope: system / synthetic notes (nothing to copy), tool Input /
Output blocks (a per-block copy button is a possible follow-up), exporting
a whole transcript.

## What "finished" means

A run is finished unless it holds a message of the running turn. The pane
already knows which messages those are, so the rule keys off that rather
than off position — position alone gets two cases wrong:

- A **queued prompt** sits pinned under the answer that is streaming; a
  "closed by a later prompt" rule would call that answer finished.
- **Just-sent** prompts make the session busy before the turn's first
  step exists; a "busy ⇒ last run unfinished" rule would blank the
  *previous* answer's button for a moment.

`liveStepIds` is the set of assistant messages of the running turn:
`ensureAssistantMessage` (step started), a new assistant record the
listing delivers while busy (step event missed), or — when a view is
opened mid-stream — the last run adopted at load. `setBusy(false)` clears
it. Every run holding a live message is unfinished, which also covers a
steered turn (a prompt delivered mid-turn splits the transcript into
several runs; all of them stay button-less until the turn ends).

Read-only transcripts: a file-backed session the driver reports as active
is adopted the same way at load; otherwise everything on screen is
finished.

## Mechanism

```
renderMessageBody ──▶ record.copyRow = null; scheduleCopySync()   (microtask, coalesced)
  prompt             ──▶ renderCopyButton() when it has text
setBusy / removeMessage / loadOlder ──▶ scheduleCopySync()   (loadOlder: synchronous)

syncCopyControls ──▶ walk this.order (oldest → newest)
                     split into runs of assistant messages
                     per run: hide rows of non-tail members;
                              tail + no live member + run has text ⇒ show;
                              tail.copyRun = run

click ──▶ copyableResponseText(record.copyRun) ──▶ clipboard ──▶ ✓ 1.5 s
```

- `textPartSource` (a `WeakMap`, element → string) holds the markdown
  behind every rendered text part. `renderTextPart` and the streaming
  delta path are its only writers, so the source always follows the
  element — across the full render, the in-place MCP App patch, and the
  live stream.
- `messageTextParts(record)` reads a message's direct `.oc-text` children
  (direct only, so a stray `.oc-text` nested in markdown cannot double up;
  an unregistered element falls back to its rendered text).
  `copyableResponseText(run)` joins them across the run.
- The pass is coalesced into a microtask because a reconcile re-renders
  many messages in one tick; it lands before the paint, so a rebuilt row
  never blinks. `loadOlder` runs it synchronously: the rows add height,
  and the viewport anchor that keeps the reader in place has to see it.

## Testing

- `scripts/dashboard-smoke.js`: extraction (order, blank-line join,
  trimming, reasoning / tools / nested / blank parts skipped,
  rendered-text fallback, a run spanning several messages, prompt as
  typed, system notes empty); a transcript (prompt rows; one button under
  the *last* step of a three-step response whose tail is tool-only; none
  under the other steps, none for a tools-only response); an appended step
  takes the button over, a removed one hands it back; a running turn
  (sending alone changes nothing; announced, streamed, listing-delivered
  steps and a queued prompt below keep the run button-less; the turn's end
  leaves one button under the last step and no live ids); mid-stream
  adoption; click (clipboard payload for prompt, response and whole turn;
  check acknowledgement and revert). The stub DOM gained `insertBefore`,
  attribute recording and a resolving `MarkdownRenderer.render` for it.
- Mutation-checked: ignoring live ids, placing the button under the first
  step, not clearing live ids at turn end, skipping the listing hook, and
  not hiding a superseded row each fail the check.
- Manual: copy a multi-step answer with a code fence into a note (one
  button at its end, the fence survives); send a prompt and watch the
  previous answer's button stay put; copy right after a turn ends; hover a
  prompt (the button fades in); Tab from the composer reaches the button.
