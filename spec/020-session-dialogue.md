# spec/020 — Session dialogue (chat in a modal)

Status: implemented (v0.25.0)

## Problem

The chat only existed as a workspace tab. From the narrow sidebar
"OpenCode sessions" view a chat means a tab switch away from the note you
are reading; starting a session means a picker tab plus a chat tab. The
quick-start guide already showed the pattern that fits: a wide modal over
whatever is open.

## Design

### Session chat pane (`SessionChatPane extends Component`)

- The former `SessionChatView` body — header, transcript, composer,
  approvals, find, notes, MCP Apps — moved verbatim into a host-agnostic
  `Component` bound to any container element. It keeps the `contentEl`
  name it was written against; `onOpen`/`onClose` became `mount()` /
  `teardown()` (idempotent, repeated from `onunload()`).
- `SessionChatView` is a thin shell: constructs the pane in its
  constructor (ItemView creates `contentEl` there), `getState`/`setState`
  delegate to the pane, `getDisplayText` reads the pane's session. All
  `instanceof SessionChatView` checks and the persisted state shape are
  unchanged.
- Plugin broadcasts that used to iterate views (`refreshOpenSessions`,
  `refreshStaleSessions`, `refreshNoteBindings`, the `global` form event)
  now iterate `openChatPanes()` — live tab panes plus live dialogue panes.

### Session dialogue (`SessionChatModal extends Modal`)

- Wide modal (`.vibed-chat-modal`, `min(60rem, 80vw) × min(46rem, 85vh)`);
  the content is a flex column with `min-height: 0` so the transcript
  scrolls inside the chat, never the modal. The modal title bar carries
  the session title (`setPaneTitle` mirrors it); the pane's own title copy
  is hidden. Picker phase: auto height, scrollable content.
- One pane at a time. `showPane(options, { push })` disposes the previous
  pane (`teardown({ stash: false })` + `unload()`) and mounts a new one.
- **Open in separate page** — header button (`square-arrow-out-up-right`)
  between the environment (MCP) button and notes/⋮, dialogue mode only.
  `pane.handoff()` collects `{ sessionId, connectorId, draftDirectory,
  snippetConfig, prefill: { text, model, agent } }`; the dialogue closes;
  `plugin.continueInTab()` routes it: a bound session through `openSession`
  (an already-open tab is revealed and receives the prefill; the text
  joins its composer on a new line), a draft through `openSessionDraft`
  with the prefill.
- **Prefill** — text is applied right after `buildSkeleton`; model and
  agent after `loadModels()`/`loadAgents()` rebuild the options (they
  would otherwise reset the selects). A carried pick outranks the
  snippet default; the user's choice outranks everything.
- **Composer stash** — closing a dialogue with unsent text stashes it in
  memory under `composerStashKey(connectorId, sessionId, draftDirectory)`
  (`session:<connector>:<id>` / `draft:<connector>:<dir>`). The next
  composer for that key — dialogue or tab — restores it once. Handoffs and
  navigation steps carry the text instead and never stash. Empty text
  clears the entry.
- **In-place navigation** — session links inside the chat (subsession →
  main session, subagent ask / question / running cards) call
  `pane.openRelated(ref)`: a dialogue swaps to the target through
  `showPane(…, { push: true })`, recording a snapshot of the pane left
  behind (`getState()` + unsent text); a tab opens another tab as before.
  The header's back arrow pops the history (remounting the snapshot, notes
  panel state included) and closes the dialogue when the history is empty.
  Navigating to the session already shown is a no-op.

### Dashboard card button

- Every session card (cards layout: bottom-right of the third row; table
  layout: beside the note button in the title cell) gets a quiet square
  icon button — `picture-in-picture-2`, `aria-label` "Open in dialogue" —
  that opens `plugin.openSessionDialogue(ref)`. Missing rows get none.
  The row is a wrapping flex row and the button releases Obsidian's base
  `button` height, so the card's line height is untouched. Because the
  sidebar view and note embeds share `SessionsDashboard`, the button is
  in both. Card/row click still opens a tab.

### "+ New session" flow

- `plugin.newSession()` opens the dialogue for the whole flow: one
  configured directory → the draft chat; several → the directory picker
  inside the dialogue (the same `renderDirectoryPicker()` the tab picker
  used, without its in-content heading), and the draft chat replaces the
  cards in place. No setting. `NewSessionView` stays registered so a
  saved layout referencing it restores cleanly.

### Escape layering

Obsidian's modal scope closes on Escape unless the event is
`defaultPrevented`; the find bar, command menu, and history popup already
prevent + stop it, so Escape closes only the topmost piece of UI.

## Out of scope / follow-ups

- Transcript scroll position on "back" (the snapshot remounts at the
  latest message).
- Stash persisted across app restarts (in memory for v1).
- A setting to choose dialogue vs. tab for new sessions or card clicks.

## Checks

`scripts/dashboard-smoke.js` — seven spec/020 checks against the stubbed
DOM: the card button (incl. missing rows), `composerStashKey`, a dialogue
draft mounting with the handoff chrome and handing text/agent/model to
`continueInTab`, the picker → draft swap, stash on close and restore on
the next composer, in-place navigation + back history, and the plugin's
handoff routing / stash semantics / `openChatPanes()`.
