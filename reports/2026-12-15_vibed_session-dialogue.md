# 2026-12-15 — vibed: session dialogue (spec/020)

The chat no longer exists only as a tab: every session card has a
picture-in-picture button that opens the full chat in a wide dialogue over
whatever is open, and the "+ New session" flow (directory picker → draft
chat) runs inside that dialogue. "Open in separate page" hands a dialogue
to a tab with the composer state carried along. Unreleased (0.25.0);
working tree committed. Spec: `spec/020-session-dialogue.md`.

## What changed

| Area | Change | Where |
| --- | --- | --- |
| Chat pane | The former `SessionChatView` body moved verbatim into `SessionChatPane extends Component` (keeps the `contentEl` name; `onOpen`/`onClose` → `mount()` / idempotent `teardown({ stash })`, repeated from `onunload()`). `getState()` / `applyState()` are the persisted shape and the navigation snapshot unit. | `main.js` `SessionChatPane` |
| Tab shell | `SessionChatView` constructs the pane in its constructor (ItemView creates `contentEl` there), delegates `getState`/`setState`/`getDisplayText`, `addChild` + `mount()` in `onOpen`, `teardown()` in `onClose`. `instanceof` checks and the persisted state shape unchanged. | `main.js` `SessionChatView` |
| Dialogue | `SessionChatModal` — wide modal (`min(60rem, 80vw) × min(46rem, 85vh)`), content a `min-height: 0` flex column so the transcript scrolls, not the modal; title bar = session title (pane copy hidden). One pane at a time; picker phase (auto height) → draft in place. | `main.js` `SessionChatModal`, `renderDirectoryPicker`, `styles.css` `.vibed-chat-*` |
| Open in separate page | Header button (`square-arrow-out-up-right`) between env (MCP) and notes/⋮, dialogue only. `pane.handoff()` → `{ sessionId, connectorId, draftDirectory, snippetConfig, prefill: {text, model, agent} }` → dialogue closes → `plugin.continueInTab()`: bound session via `openSession(ref, { prefill })` (existing tab revealed, text appended on a new line, picks applied), draft via `openSessionDraft(dir, connector, snippet, prefill)`. | `main.js` |
| Prefill | Text right after `buildSkeleton`; model/agent after `loadModels()`/`loadAgents()` rebuild the options (they reset the selects otherwise). Carried pick > snippet default. | `applyComposerPrefill`, `receivePrefill`, `loadModels`, `loadAgents` |
| Composer stash | Closing a dialogue with unsent text stashes it in memory under `composerStashKey()` (`session:<c>:<id>` / `draft:<c>:<dir>`); the next composer for that key (dialogue or tab) restores it once. Handoffs/navigation carry the text and never stash. | `plugin.stashComposerText` / `takeComposerStash` |
| In-place navigation | Session links in the chat (`openRelated`: subsession → main, subagent ask/question/running cards) swap the dialogue to the target through a snapshot history; the header's back arrow pops it (notes state included) and closes the dialogue when empty. Tabs still open tabs. Same-session navigation is a no-op. | `SessionChatModal.navigate/back/showPane` |
| Card button | Quiet square icon (`picture-in-picture-2`, "Open in dialogue") bottom-right of every card's third row; beside the note button in the table's title cell; none for missing rows. Row is a wrapping flex row; the button releases Obsidian's 30px base `button` height and uses the xs icon, so the line height is untouched. Sidebar view and note embeds share `SessionsDashboard`, so both get it. | `SessionsDashboard.dialogueButton`, `styles.css` |
| "+" flow | `plugin.newSession()` opens the dialogue for the whole flow (single dir → draft; several → picker inside, draft replaces it). `activateNewSessionPicker` removed; `NewSessionView` stays registered for saved layouts. | `main.js` |
| Broadcasts | `openChatPanes()` (live tab panes + dialogue panes) replaces view iteration in `refreshOpenSessions`, `refreshStaleSessions`, `refreshNoteBindings`, the `global` form event; `active-leaf-change` reaches the pane; plugin unload closes open dialogues. | `main.js` plugin |
| Docs | Spec 020; README feature bullets (session dialogue, new sessions); guide paragraph "Chat, in one paragraph"; code map row; version 0.25.0. | `spec/020-…`, `README.md`, `VIBED_HELP_MD`, `AGENTS.md`, `manifest.json` |

## Decisions (from the plan discussion)

- Card button on the third row, right-aligned; icon `picture-in-picture-2`.
- "+ New session" → dialogue, no setting.
- Close with unsent text → stash (no confirm), restored by the next
  composer of that session.
- Session links inside the dialogue navigate in place (back arrow walks the
  history, closes at the end).
- Icons verified present in Obsidian's bundled Lucide set (read from the
  installed `obsidian.asar`): `picture-in-picture-2`,
  `square-arrow-out-up-right`.

## Verification

- `node --check main.js` ok; `node scripts/dashboard-smoke.js` 58/58 (51
  before; seven spec/020 checks): card button incl. missing rows,
  `composerStashKey`, a dialogue draft mounting against the stubbed DOM
  with the handoff chrome and handing text/agent/model to
  `continueInTab`, picker → draft swap, stash on close / restore in a tab
  / idempotent teardown, in-place navigation + back history + tab
  fallback, plugin handoff routing / stash semantics / `openChatPanes()`.
  The stubbed `obsidian` module gained `Component`; its `Modal` stub now
  builds `contentEl`/`modalEl`/`titleEl`, `setTitle`, and `close()` →
  `onClose()` (`open()` stays inert for the older checks).
- Obsidian internals read from the installed app to size the modal right:
  `.modal` is a flex column (`max-height: 85vh`), `.modal-content` is
  `flex: 1 1 auto` (no `min-height: 0` — added by the plugin), the base
  `button` is `height: var(--input-height)`, `Modal.close()` calls
  `onClose()` synchronously, and the Escape scope respects
  `defaultPrevented`.
- **Not yet exercised in the running app** (no Obsidian session in this
  run) — manual QA list, in order:
  1. Tab chat regression: open from card, reload restore, notes, find,
     command menu, history popup, approvals, MCP Apps.
  2. Dialogue from a card in the sidebar view and a note embed; row
     height unchanged; table layout.
  3. "+" with one and with several directories; picker → draft in place.
  4. Handoff of a draft (text/model/agent) and of a running session; the
     already-open-tab case.
  5. Esc with the find bar / command menu / history popup open closes only
     that; Esc otherwise closes the dialogue.
  6. Nested modals (environment popup, snippet gate) over the dialogue.
  7. Back arrow through a subsession → main link; back closes with an
     empty history; notes panel open survives a back.
  8. Modal sizing in the narrow sidebar and with the notes split open.

## Follow-ups

- Transcript scroll position on "back" (snapshot remounts at the latest).
- Stash persisted across restarts (in memory for v1).
- Optional setting: dialogue vs. tab for card clicks / new sessions.
