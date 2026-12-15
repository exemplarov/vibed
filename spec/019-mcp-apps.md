# spec/019 — MCP Apps in the chat view

Status: implemented (unreleased)

Context: OpenCode v2.5.0/v2.5.1 added the MCP Apps extension
(`io.modelcontextprotocol/ui`, stable spec 2026-01-26) behind the
`mcp_apps` flag, with two experimental endpoints —
`experimental.mcp.app.resource` and `experimental.mcp.app.call`. OpenCode's
own desktop app draws a server's view in a sandboxed frame under the call
(`packages/session-ui/src/tools/mcp-app.ts`, ported verbatim in
`opencode-mobile`). vibed renders the same views, with the same frame and
bridge, so an Obsidian chat matches the desktop app.

## Problem

A tool whose MCP server attaches a `ui://` view to it returns
`state.metadata.mcpApp` — where the view lives plus the input and result it
draws. vibed shows only the raw text: the chart, form or dashboard the
server built for the call never appears, and the view cannot call back into
its server.

## Design

### A. Client

- `mcpAppResource(server, uri, sessionID, directory)` →
  `POST /api/experimental/mcp/{server}/app/resource{?location[directory]}`
  body `{sessionID, uri}` → the unwrapped `data`
  (`{server, uri, contents: [{type: "text"|"blob", uri, text|blob,
  mimeType?, _meta?}]}`).
- `mcpAppCall(server, name, args, sessionID, directory)` →
  `POST …/app/call` body `{sessionID, name, arguments}` →
  `{isError, content, structuredContent?, _meta?}`.
- Both go through one `mcpAppRequest` that probes `/api/experimental/` then
  `/api/` — but only past a *bodiless* 404/405 (a route miss). The server's
  own 404s (unknown session, unknown MCP server) carry `{_tag, message}` and
  are the answer; so is a refusal, `403 {message}`. Verified on v2.5.1.
- Both get a ten-minute leash: a call waits on the chat's own permission
  banner while the server asks.
- `request()` errors now carry `status` and the raw `body`, so the banner
  text is what the view sees (`mcpAppErrorText`: the server's words, or how
  to act — 404 → "v2.5 or newer", "not enabled" → the flag).
- No client-side flag: the metadata only exists when the server runs with
  `mcp_apps`, and without it the endpoints refuse (the frame shows why).

### B. Where a view comes from

`mcpAppsFromTool(name, metadata, input)` normalizes both shapes to
`[{ server, resourceUri, input, result: {content, structuredContent?, _meta?}}]`:
the call's own `metadata.mcpApp`, or — for a Code Mode `execute` script —
one per tool the script called (`metadata.toolCalls[].metadata.mcpApp`,
input from the row). Stored parts read it from `state.metadata`; the live
`session.tool.success` event from `data.metadata`, with the input the
earlier `tool.called` event left on the part.

### C. Document, policy, frame

Mirrors the desktop app:

- `mcpAppDocument(contents, uri)` picks the part for the uri (else the
  first), requires `text/html` (or no mime type), takes `text` or a
  base64 `blob`, reads `_meta.ui.csp.*Domains` through a strict origin
  pattern (`https?`/`wss?`, optional `*.wildcard`, optional port, optional
  path — anything else is dropped), and `prefersBorder` (default on).
- `mcpAppPolicy(csp)` builds the document's CSP: `default-src 'none'`,
  scripts/styles/images/fonts/media/workers from `'self'`, inline, data and
  the declared `resourceDomains`, `connect-src`/`frame-src` only the
  declared domains else `'none'`, `object-src 'none'`, `form-action 'none'`,
  `base-uri` the declared domains else `'self'`.
- The frame is `<iframe sandbox="allow-scripts allow-forms"
  referrerpolicy="no-referrer" srcdoc="<!doctype html><meta http-equiv=…>${html}">`
  — no `allow-same-origin`, so the view runs on an opaque origin and can
  reach the vault only through `postMessage`.
- Known limit, **verified in Chromium with Obsidian's page policy** (from
  its `index.html`): a `srcdoc` document inherits it
  (`style-src 'unsafe-inline' 'self' https://fonts.googleapis.com`), so a
  stylesheet from another CDN stays blocked even when declared (the
  browser check records the `style-src-elem` violation). Bundled views —
  the SDK's single-file build, or CSS a script injects — are unaffected.

### D. Bridge

`McpAppBridge` answers the view's JSON-RPC (pure — `post` is a callback —
so the smoke test drives it):

- `ui/initialize` → `{protocolVersion (echoed when known, else 2026-01-26),
  hostInfo {name: "vibed", version}, hostCapabilities {openLinks,
  serverTools, serverResources, logging, sandbox {csp, permissions: {}}},
  hostContext}`; `hostContext` carries theme, locale, time zone,
  `displayMode: "inline"`, `availableDisplayModes: ["inline"]`,
  `containerDimensions {maxHeight}`, `platform: "desktop"`,
  `deviceCapabilities`, and `styles.variables` mapped from the vault theme
  (backgrounds, text, borders, fonts, radii).
- `ui/notifications/initialized` → `ui/notifications/tool-input
  {arguments}` then `ui/notifications/tool-result` (the descriptor's
  result). Sent again whenever a reloaded view initializes (Obsidian
  detaches a hidden pane's DOM; the frame reloads on return).
- `tools/call` → `mcpAppCall` on the view's **own** server only
  (cross-server calls are not possible through the endpoint); the result is
  returned as the call result, `isError` included. A refusal or a declined
  permission is a JSON-RPC error with the server's message.
- `resources/read` → `mcpAppResource`, parts without the transport-only
  `type` key.
- `ui/notifications/size-changed` → the box grows to the reported height,
  capped at `MCP_APP_MAX_HEIGHT` (600px; it starts at 160px and scrolls
  inside beyond the cap).
- `ui/open-link` → http(s)/mailto only, and only while the user has just
  interacted (`navigator.userActivation`), like the Android host — a view
  cannot pop a browser open on its own.
- `ui/request-display-mode` → `{mode: "inline"}`; `ping` → `{}`.
- `ui/message` and `ui/update-model-context` are refused (-32000): a view's
  text must not reach the model unseen. Same answer the OpenCode hosts give.
- Anything else → -32601; malformed params → -32602.
- Only messages whose `event.source` is the frame's own window are read.
- Theme: the frame element's `color-scheme` follows the vault theme (so the
  view's `prefers-color-scheme` matches Obsidian) and Obsidian's
  `css-change` event posts `ui/notifications/host-context-changed` to every
  live view.

### E. A live view survives the after-turn reconcile

`reconcileNow` upserts the finished message and `renderMessageBody` rebuilds
it — an iframe that leaves the document reloads, so every turn would reset
the view the user may already be using. When an assistant message holds a
live (or loading) view, `patchAssistantBody` updates it in place instead:
the meta/error lines are rebuilt around the body, and each rendered part is
matched by position with the stored item. A part is kept when its item is
unchanged or when it hosts the same app payload (server, resource, input,
result) as the stored call; anything else is replaced in place, extras
dropped. Records keep their part objects, so in-flight events still find
them.

### F. Lifecycle

- Views mount **lazily**: a box of the initial height that reads its
  resource when scrolled near (one IntersectionObserver per chat view,
  rooted at its scroller and recreated if `onOpen` rebuilds it), so a long
  transcript does not open every view at once.
- Loading shows a spinner, a failure the server's reason with **Retry**
  (404 → "needs OpenCode v2.5+", "not enabled" → how to turn the flag on).
- `teardownMcpApps(root)` runs wherever DOM holding views is cleared —
  full re-render, `resetMessages`, `removeMessage`, view close — and posts
  `ui/resource-teardown` before the frame goes. A frame whose element left
  the view tears itself down on its next message.

### G. Session state after a view's own ask

Found in the manual check: two finished sessions kept showing **running**.
A view's `tools/call` (and a non-`ui://` resource read) asks permission
like the model's call — the banner is how it is approved — but no agent
loop is involved. The server emits exactly `permission.asked`
(`metadata.app: true`) and `permission.replied` for it, and nothing else
(`/api/session/active` stays empty; verified on an isolated v2.5.1). The
driver read every reply as "the loop resumes → running", and only a stream
reconnect corrected it.

- The driver tracks `executing` (the sessions with an execution in
  flight): set by `session.execution.started`, cleared by its terminal
  events, and seeded from `/api/session/active` on every sync (a client
  that connected mid-turn never saw those starts).
- On a reply with an execution in flight the state is `running`, as
  before. Otherwise `settleAfterReply` asks the server: a session it still
  reports active is running (a start that was missed); else an ask still
  pending keeps `waiting`, a pending question `question`, otherwise the
  session is idle again. An unanswered probe keeps what is shown; a state
  that moved on meanwhile is left alone.
- The ask itself still shows `waiting` — the dashboard's "Needs approval"
  is how the user finds the banner.

## Non-goals / deferred

- `ui/message` → composer prefill; `ui/update-model-context`.
- A dedicated sandbox origin (a loopback server) to escape the inherited
  page policy — only worth it once a real view needs a CDN stylesheet.
- Fullscreen/PiP display modes, `ui/download-file`, resource `permissions`
  (camera, microphone… are not granted).

## Testing

- `scripts/dashboard-smoke.js` (47 checks): the client methods against a
  local HTTP server (path, bracket-encoded location, body, unwrapping,
  prefix fallback on a bodiless 404 only, long timeout, `status`/`body` on
  errors); the normalizer for own/Code Mode/live shapes; document
  extraction (uri pick, mime gate, blob, csp filtering, border); the policy
  string; link validation; the bridge (initialize echo, initialized →
  tool-input then tool-result, tools/call passthrough and refusal text,
  resources/read without `type`, size cap, display mode, refusals, method
  not found, foreign messages ignored, teardown).
- `mcpAppPartKept` decides the in-place patch: same app payload keeps a
  live part, a changed one does not, unchanged stored parts are kept.
- The driver's live state through a view's own ask (§G): asked → waiting,
  replied → idle on an idle session; `running` inside a turn and after a
  missed start; a second pending ask stays `waiting`, a pending question
  `question`; unreachable probes change nothing; sync seeds `executing`.
- Against real servers (see the report): isolated v2.5.1 instances with
  `scripts/mcp-app-probe.js` — a dependency-free MCP server with a view
  (the view is `scripts/mcp-app-probe.view.html`, read afresh on every
  resources/read), kept for the manual check in Obsidian.
- Manual (needs Obsidian + a server with `mcp_apps` on): see the report.
