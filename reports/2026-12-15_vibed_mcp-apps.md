# 2026-12-15 — vibed: MCP Apps rendered in the chat (spec/019)

OpenCode v2.5.0/v2.5.1 added the MCP Apps extension (`io.modelcontextprotocol/ui`)
behind the `mcp_apps` flag, with two experimental endpoints
(`experimental.mcp.app.resource`, `experimental.mcp.app.call`). vibed now
renders a server's view under its tool call, the way OpenCode's own desktop
app does. Unreleased; working tree committed. Spec: `spec/019-mcp-apps.md`.

## What changed

| Area | Change | Where |
| --- | --- | --- |
| Client | `mcpAppResource(server, uri, sessionID, directory)` and `mcpAppCall(server, name, args, …)` → the unwrapped `data` of `POST /api/experimental/mcp/{server}/app/{resource,call}`; prefix probing that only falls past a bodiless 404; ten-minute leash (a call waits on the permission banner). `request()` errors carry `status` and `body`. | `main.js` `OpenCodeClient` |
| Where a view comes from | `mcpAppsFromTool(name, metadata, input)` → `[{server, resourceUri, input, result}]` from the call's own `metadata.mcpApp` or a Code Mode script's `metadata.toolCalls[]` — stored parts (`state.metadata`) and the live `session.tool.success` event alike | `main.js` |
| Frame | The view's `ui://` document in `<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" srcdoc=…>` — opaque origin, the declared CSP (`mcpAppPolicy`), origins filtered by a strict pattern, `prefersBorder` honoured | `mcpAppDocument`, `mcpAppPolicy`, `mcpAppSourceDoc`, `styles.css` `.oc-mcp-app*` |
| Bridge | `McpAppBridge` answers `ui/initialize`, re-sends tool input/result on every (re)initialize, routes `tools/call` / `resources/read` into the view's own server through OpenCode, caps `size-changed` at 600px, opens http(s)/mailto links only after a click in the view, answers `ping` / display mode, refuses `ui/message` and `ui/update-model-context`, -32601 otherwise | `main.js` `McpAppBridge` |
| Chat | Tool parts draw their views under the call's head, above Input/Output; lazy loading through one IntersectionObserver per chat; loading spinner, failure reason + Retry; theme variables mapped from the vault theme, `css-change` → `host-context-changed`, the frame's `color-scheme` follows the theme | `SessionChatView` (`renderToolApps`, `mountMcpApp`, `loadMcpApp`, `attachMcpApp`, `onMcpAppThemeChange`) |
| Live views survive reconciles | An assistant message holding a live view is patched in place (`patchAssistantBody`) instead of rebuilt — an iframe that leaves the document reloads, and the after-turn rebuild would have reset the view the user may be using. Teardown (`ui/resource-teardown`) wherever the DOM holding views is cleared. | `patchAssistantBody`, `mcpAppPartKept`, `teardownMcpApps` |
| Docs | README feature + privacy bullets, guide section "MCP Apps", `experimental` key hint, code map row | `README.md`, `VIBED_HELP_MD`, `AGENTS.md` |
| Dev fixture | `scripts/mcp-app-probe.js` — a dependency-free MCP server with a view, for the manual check | `scripts/` |

## Verification

- `node --check main.js` ok; `node scripts/dashboard-smoke.js` 47/47 (41
  before; six new checks — client against a local HTTP server, normalizer,
  document + policy, links, bridge, patch decision).
- **Against real v2.5.1 servers**, isolated (own ports, XDG dirs and
  databases — the shared service, config and history untouched), each
  connected to the probe server: session + MCP connect; `app/resource`
  reads the `ui://` view with no permission while another resource asks as
  `opencode_read_mcp_resource`; `app/call` asks (`metadata.app: true`) and
  runs after "once"; "reject" → 403 `The user declined the request`;
  unknown tool and unknown server refusals; with the flag off → 403
  `MCP Apps are not enabled`; the bridge driven end to end through the
  permission flow. All green; no test servers left behind.
- **In Chromium** (headless Chrome over the DevTools protocol), the
  plugin's real bridge and frame recipe hosting an ext-apps-style view, with
  Obsidian's page CSP emulated on the host page: initialize (hostInfo,
  echoed protocol, theme, style variables), tool input + result, resize from
  `size-changed`, `tools/call` and `resources/read` round trips, link
  refused without a click, sandbox opaque (`localStorage` and the parent DOM
  → `SecurityError`), undeclared network blocked (`connect-src`
  violation), spoofed host-page messages ignored, theme change delivered.
  The shipped probe's own view: initialize, size 213px.
- Wiring read in code, not run: lazy loading, the in-place patch on a real
  reconcile, teardown on close, the `css-change` handler, `ui/open-link`
  through Obsidian's `window.open`.

Not verified (needs Obsidian): everything that renders. Steps below.

## Known limit

A `srcdoc` frame inherits Obsidian's page policy
(`style-src 'unsafe-inline' 'self' https://fonts.googleapis.com`, from its
`index.html`), so a stylesheet a view loads from another CDN is blocked even
when the server declares it — the browser check records the
`style-src-elem` violation. Bundled views (the SDK's single-file build) and
CSS injected by a script are unaffected. Escaping it needs a real origin for
the frame (a loopback server); deferred until a real view needs it.

## Manual check in Obsidian

1. `git pull` in the plugin's clone (or `~/vaults/sync-plugins.sh -p vibed`),
   reload vibed.
2. Turn the flag on and point a directory at the probe (see the header of
   `scripts/mcp-app-probe.js`):
   `{ "experimental": { "mcp_apps": true }, "mcp": { "servers": { "probe": {
   "type": "local", "command": ["node", "<repo>/scripts/mcp-app-probe.js"] } } } }`
   — or `OPENCODE_FLAGS=mcp_apps` before the server starts. The optional
   `probe_refresh` "ask" rule makes the view's Refresh show the banner.
3. In a session of that directory ask the model to call `probe_chart`. The
   view should appear under the call as soon as the tool completes, stay
   through the model's following text and the after-turn refresh, follow a
   theme switch, and grow/shrink with its content.

## Open

- **Release**: not tagged. 0.23.1 is current; 017, 018 and 019 are
  unreleased — a `release:` commit bumping `manifest.json` + the README
  badge, then the tag, publishes all three.
- In-Obsidian check (above).
- Deferred in the spec: `ui/message` → composer prefill; a dedicated frame
  origin; fullscreen/PiP, `ui/download-file`, resource permissions.
- Spec/017's form-route item is still open.
- Found while building the test widget, not changed: (1) the block DSL has
  no multi-line object list item — `permissions:` rules written as
  `- action: x` with indented lines beneath silently misparse (the lines
  leak out of the list); inline JSON items work. (2) *Copy as vibed block*
  on a dashboard drops the session-config keys (`opencode:`, `skills`, …),
  contrary to the README's "serializes the block's config".

## Addendum — manual check in Obsidian (same day)

Tested by Roman in the loomp-os vault against the throwaway workspace
`tmp/mcp-app-probe/` (project config turns the flag on for that directory
only — verified on an isolated server — and connects the probe): the view
rendered under the call (`host vibed/0.23.1 · theme dark`), drew the call's
result, and **Refresh** round-tripped into the server through the approval
banner. In other words the whole path — frame, bridge, permissions — works
in Obsidian.

One finding, on the fixture: despite its name the probe's view only listed
the points — no chart. Replaced with a real SVG bar chart
(`scripts/mcp-app-probe.view.html`, read afresh on every resources/read —
edit, reload the frame, no server restart), with Sort (local), Refresh, a
`ui/open-link` link, host theme + style variables applied, negative bars,
and a ResizeObserver reporting the view's size. Verified in Chromium: dark,
light, sorted, narrow with negatives (screenshots), and the sandboxed path
12/12 (initialize, result drawn, box 160 → ~355px, policy).

Installed for the check with `~/vaults/sync-plugins.sh -p vibed loomp-os`
(`main @ e1025c2`, byte-identical to the dev tree).

## Addendum — finished sessions stuck on "running" after a view's call

Reported after the check: two finished test sessions kept showing
**running** with nothing processing. Not the server: both had `time_idle`
set, every assistant message completed, an `idle` row last, and
`/api/session/active` did not list them. The cause was vibed's live-state
bookkeeping. A view's `tools/call` asks permission like the model's call,
and the server emits exactly `permission.asked` (`metadata.app: true`) and
`permission.replied` for it — nothing else, no `session.execution.*`
(verified on an isolated v2.5.1). The driver read every reply as "the agent
loop resumes → running", and only a stream reconnect corrected it.

Fixed in `OpenCode2Driver` (spec/019 §G): sessions with an execution in
flight are tracked (`executing`, seeded from `/api/session/active` on
sync); a reply with one reads `running` as before; without one the state is
settled from the server — still active → running (a start that was
missed), a pending ask → waiting, a pending question → question, else
idle. Regression check in the smoke test drives the real driver through
the exact event sequence (48/48). The ask itself still shows "Needs
approval", which is how the banner is found.

## Addendum — the popup's Connect "did nothing"

Found right after 0.24.0 shipped: *Session environment → MCP servers*
showed every server, but Connect left the row at "disabled". The server
told the story at once: `ai-elements` was **connected** in the service's
default location (`~`) and still disabled in the session's directory —
the popup's action carried no `location`, so it acted where the popup was
not looking. Fixed in `mcpServerAction` (spec/017 erratum): the session's
directory rides along; verified on the shared server (disconnect →
`disabled`, connect → `connected` in the session's directory, `~`
untouched; ~3 s for an `npx -y mcp-remote` server). Smoke 50/50. The
accidental connection in `~` was undone; `ai-elements` is now connected in
the test workspace (runtime only, until the server restarts).

Checked while at it: `ai-elements` (registry.ai-sdk.dev) is a catalog of
two tools with no MCP App views and no resources — nothing for the chat
to draw; connected without auth.
