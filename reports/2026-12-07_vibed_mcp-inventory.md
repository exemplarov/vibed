# 2026-12-07 — vibed: MCP support inventory (pre-spec investigation)

Question: "add MCP support — what do we have so far?" Read-only audit of
`main.js` @ 0.23.1 against the live OpenCode **v2.4.5** server
(`/openapi.json`, 166 routes; GET-only probes, no state changed).

## 1. What exists today

MCP is not absent — five areas already touch it, all OpenCode v2 only:

| # | Capability | Code (`main.js`) | Server contract | Spec | State |
| --- | --- | --- | --- | --- | --- |
| 1 | **Server list + status** in the chat's environment popup (plug button): name, colored status, error text, `N connected · M total` | `mcpList` :2159, `normalizeMcpList` :5804, `MCP_STATUS_META` :5860, `SessionEnvironmentModal.renderMcpSection` :10261 | `GET /api/mcp?location[directory]=` | 009 §2 | works; **drops `title` + `integrationID`**, no label for `pending` |
| 2 | **Connect / Disconnect** per server | `mcpServerAction` :2192 (probes `/api/experimental/` then `/api/`), `runMcpAction` :10306 | `POST /api/experimental/mcp/{server}/connect\|disconnect` | 009 §2 | works; OAuth = opens `authorizationUrl`, no completion |
| 3 | **Elicitation forms** — an MCP server asking for input mid-tool-call renders as a "MCP server asks" banner (all field types incl. external URL) | `normalizeForms` :2075, `refreshPendingQuestion` :9031 (polls `"global"` forms), banner :9072 | `GET /api/session/global/form?location` (undocumented; v2.4.5 documents `GET /api/form?location`) | 012 §2 | works; **polling only** for elicitations |
| 4 | **Snippet config `mcp:`** — a block declares desired MCP servers; diffed at session start, written to `.opencode/opencode.json` on consent | `extractSnippetSessionConfig` :1409, `diffRootState` :1549, `applyRootStateToConfig` :9918 | local file write + `POST /api/location/reload` | 007 | works for the right shape; **docs show the wrong shape** (§3) |
| 5 | **Authoring/docs** — `mcp` key in fence autocomplete, insert-modal "Extra config lines", README, agent reference, help | `VIBED_BLOCK_KEYS` :973, `VibedInsertModal` :11072 | — | 008, 013 | fine |

Not MCP-aware: transcript tool rendering (MCP tool calls render as
generic tool parts), dashboards, settings.

## 2. Server surface the plugin does not use (v2.4.5)

| Route | What it offers | Relevance |
| --- | --- | --- |
| `PUT /api/experimental/mcp/{server}` (location-scoped) | Add an MCP server at runtime or replace one, connecting immediately. Body = local `{type:"local", command[], cwd, environment, …}` or remote `{type:"remote", url, headers, oauth, …}` | add servers without editing config files; runtime-only (until restart) |
| `DELETE /api/experimental/mcp/{server}` | Stop and remove from the runtime set until restart | remove |
| `GET /api/mcp/resource?location` | Resources + resource templates of connected servers (`{server, name, uri\|uriTemplate, description, mimeType}`) | browsing; live: context7 exposes 1 resource + 1 template. No read route, and **no tool- or prompt-listing route exists** |
| `GET /api/integration`, `GET /api/integration/{id}` | Catalog of integrations (model providers **and** MCP servers — ids `mcp_<hash>`, method `oauth`) with auth methods: `oauth`, `command`, `key`, `external`, `env`; plus existing connections | MCP servers in `/api/mcp` carry `integrationID` pointing here |
| `POST /api/integration/{id}/connect/oauth` → `GET …/oauth/{attemptID}` → `POST …/complete` / `DELETE` | Real OAuth lifecycle: begin (returns `url`, `instructions`, `mode: auto\|code`, `paste`), poll `pending\|complete\|failed`, complete with the pasted redirect URL, cancel | replaces "open the URL and hope" |
| `POST /api/integration/{id}/connect/key` · `/command` (+status, cancel) · `/external` | API-key auth; command-based auth (e.g. CLI login) with polled output; external credentials | non-OAuth servers |
| `POST /api/experimental/integration/wellknown` `{url}` | Discover and persist a well-known integration source | add a remote MCP by URL |
| `GET /api/experimental/client-mcp` + `POST …/client-mcp/token` | Upgrade to a WebSocket over which **the client hosts an MCP server**; its tools stay available while the socket is open (JSON-RPC, one message per frame). Explicitly experimental; ticket flow is described for browsers | vibed as an MCP server for the agent (vault/notes/session tools) — needs a feasibility probe for a Node/Basic-auth client |

**Events emitted but not subscribed** (`main.js` handles `form.*` only):

- `mcp.status.changed` `{server}` + location → the popup could update live
  instead of relying on Refresh.
- `mcp.resources.changed` `{server}`; `integration.updated`; `credential.updated`.
- `experimental.mcp.event` — raw MCP protocol events (`{server, name, data}`).
- `form.created` carries the full form + `sessionID` (today elicitations
  are found by polling; spec/012 notes the live event lacks the chat id).

## 3. Findings

1. **Doc bug — `mcp:` snippet example shows the deprecated shape.** README
   :208 and `AGENT_REFERENCE_MD` show `mcp: {"kangram": {"type": "remote", …}}`.
   The gate writes the value verbatim, but OpenCode's canonical config shape
   is `mcp.servers.<name>` (verified against the live config chain, key paths
   only; spec/007's own marker example says `mcp.servers.kangram`). Correct
   form: `mcp: {"servers": {"kangram": {…}}}`.
   *Correction (same day, while implementing spec/017):* the first version of
   this finding called the unwrapped form invalid config that the server
   drops. That was an inference, and it is wrong — OpenCode's published
   config schema (`opencode.ai/config.json`) still accepts servers directly
   under `mcp`, with the entry marked `deprecated`. The real defects are the
   docs showing only the deprecated shape and a gate that compared and wrote
   legacy paths (which never match a canonical config). vibed therefore
   normalizes the legacy shape to `servers` instead of rejecting it.
   Verified afterwards with a throwaway directory: `GET /api/config` reports
   a server written directly under `mcp` as `mcp.servers.<name>` — the
   server normalizes V1 entries, so the gate must normalize the snippet too.
2. **List normalizer lags the server.** `normalizeMcpList` keeps only
   `name/status/error`; v2.4.5 also sends `title` (display name, e.g.
   "Context7") and `integrationID`. `MCP_STATUS_META` has no entry for
   `pending` (renders as raw text with the `unknown` style) and still
   carries `needs_client_registration`, which is no longer in the server's
   status enum (`connected | pending | disabled | failed | needs_auth`).
3. **No live updates.** Popup statuses change only on Refresh or after an
   action; `mcp.status.changed` is available and location-scoped.
4. **Auth is link-out only** (documented non-goal in spec/009). The
   Integrations API now makes in-app OAuth/key/command flows possible.
5. **Elicitations rely on an undocumented route + polling.** A documented
   location-scoped `GET /api/form` exists now.
6. **No way to add/remove a server** from the plugin; the only path is
   editing config or the snippet gate (file write + consent).
7. **No MCP resources, tools, or prompts UI.** Resources/templates are
   listable; tools and prompts are not exposed to HTTP clients at all.
8. **v2.4.5 is two minor versions past the last audit** (v2.2.6, report
   2026-11-09). The MCP deltas above came from that gap; other areas were
   not re-audited here.

## 4. Candidate directions

| | Direction | Size | Depends on |
| --- | --- | --- | --- |
| A | **Parity fixes**: findings 1–3, 5 — `title`/`integrationID`, `pending`, live status via `mcp.status.changed`, documented form route, doc fix | S | nothing |
| B | **Manage servers in the popup**: add/remove (`PUT`/`DELETE` runtime, or persistent via the existing config-write path), real auth via Integrations (key, OAuth begin→poll→complete, command), well-known-by-URL | M–L | A |
| C | **Resources browser**: per-server resources/templates in the popup, copy URI | S–M | A |
| D | **Vibed as an MCP server**: host tools for the agent over `client-mcp` WebSocket (search/read/write notes, session notes, dashboards) | L, experimental | feasibility probe (ticket auth from Node) |
| E | **MCP-aware transcript**: label/group tool calls by server, tie elicitations to the triggering call | M | nothing |
| F | **Snippet `mcp:` UX**: form-based server authoring in the insert modal, validation of the `servers` shape before the gate runs | S–M | A |

Recommendation: A first (it is small and two items are defects), then B —
it is the literal reading of "add MCP support" against what exists
(spec/009 explicitly deferred add/remove and OAuth completion). C and F
pair naturally with B in one spec. D is a separate product decision and
should start with a spike. E is independent.

## 5. Method

- `grep -i mcp` across `main.js`, specs, reports; read each region.
- `GET /openapi.json` → route + schema enumeration; `GET /api/info`
  (2.4.5), `GET /api/mcp`, `GET /api/mcp/resource`, `GET /api/integration`
  for live shapes (integration list summarized structurally).
- `GET /api/config` for the `mcp` key paths only — values were never
  printed (they contain credentials).
- Nothing was written, connected, disconnected, or removed.
