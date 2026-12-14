#!/usr/bin/env node
// Dev fixture: a dependency-free MCP server with an MCP App view, for
// checking the chat's MCP Apps support (spec/019) by hand. stdio JSON-RPC,
// one message per line — no SDK, nothing to install.
//
//   1. Turn the flag on and point a directory's OpenCode config at this file:
//
//        // <dir>/.opencode/opencode.json
//        {
//          "experimental": { "mcp_apps": true },
//          "mcp": { "servers": { "probe": {
//            "type": "local",
//            "command": ["node", "/abs/path/to/scripts/mcp-app-probe.js"]
//          } } },
//          "permissions": [{ "action": "probe_refresh", "resource": "*", "effect": "ask" }]
//        }
//
//      (or set OPENCODE_FLAGS=mcp_apps before starting the server). The
//      permission rule makes the view's Refresh button ask, so the chat's
//      approval banner is part of the check; drop it to let it run freely.
//   2. In a session of that directory ask the model to call `probe_chart`
//      with a few points. The chat draws the view under the call.
//
// What the view does: initializes over the MCP Apps protocol without the
// SDK, draws the call's points, reports its size, and offers Refresh (an
// app-only tool, hidden from the model) — which calls back into this server
// through the host. Colors follow the host's style variables when it sends
// them, so in Obsidian the view matches the vault theme.

const readline = require("readline");

const VIEW = `<!doctype html><html><head><meta charset="utf-8"><title>Probe chart</title>
<style>
  body { font-family: var(--font-sans, system-ui); font-size: var(--font-text-md-size, 14px); margin: 12px;
         color: var(--color-text-primary, #ddd); background: var(--color-background-primary, transparent); }
  h4 { margin: 0 0 6px; font-weight: var(--font-weight-semibold, 600); }
  ol { margin: 0 0 8px; padding-left: 20px; }
  li { line-height: 1.4; }
  button { font: inherit; padding: 2px 10px; border-radius: var(--border-radius-sm, 4px);
           border: 1px solid var(--color-border-primary, #555); color: inherit; background: transparent; cursor: pointer; }
  .meta { color: var(--color-text-tertiary, #888); font-size: 0.85em; margin-top: 8px; }
</style>
</head><body>
<h4>Probe chart</h4>
<ol id="points"></ol>
<button id="refresh">Refresh</button>
<div class="meta" id="meta"></div>
<p class="meta">The list is the call's <code>structuredContent.points</code>, sent by the host after the view initialized. <b>Refresh</b> calls this server's <code>refresh</code> tool back through the host — with a permission rule it shows the chat's approval banner first. The box grew to fit this text: the view reported its size to the host.</p>
<script>
let nextId = 1; const pending = new Map();
function request(method, params) {
  const id = nextId++;
  window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
function notify(method, params) { window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*"); }
function size() { notify("ui/notifications/size-changed", { width: document.documentElement.clientWidth, height: document.documentElement.scrollHeight }); }
function draw(points) {
  document.getElementById("points").innerHTML = points.map((p) => "<li>" + p + "</li>").join("");
  size();
}
addEventListener("message", (event) => {
  const data = event.data; if (!data || data.jsonrpc !== "2.0") return;
  if (data.id !== undefined && pending.has(data.id)) {
    const p = pending.get(data.id); pending.delete(data.id);
    data.error ? p.reject(data.error) : p.resolve(data.result); return;
  }
  if (data.method === "ui/notifications/tool-result") draw((data.params.structuredContent || {}).points || []);
  if (data.method === "ui/notifications/host-context-changed") document.getElementById("meta").dataset.theme = data.params.theme || "";
});
(async () => {
  const init = await request("ui/initialize", { appInfo: { name: "probe-chart", version: "1.0.0" }, appCapabilities: {}, protocolVersion: "2026-01-26" });
  const meta = document.getElementById("meta");
  meta.textContent = "host " + init.hostInfo.name + "/" + init.hostInfo.version + " · theme " + init.hostContext.theme;
  meta.dataset.theme = init.hostContext.theme;
  notify("ui/notifications/initialized", {});
  document.getElementById("refresh").onclick = async () => {
    try {
      const result = await request("tools/call", { name: "refresh", arguments: {} });
      draw((result.structuredContent || {}).points || []);
    } catch (error) { meta.textContent = "refresh failed: " + error.message; }
  };
})();
</script></body></html>`;

const UI_META = {
  csp: { connectDomains: ["https://api.example.com"], resourceDomains: ["https://cdn.jsdelivr.net"] },
  prefersBorder: true,
};

const TOOLS = [
  {
    name: "chart",
    description: "Draw a chart of points (has an MCP App view)",
    inputSchema: { type: "object", properties: { points: { type: "array", items: { type: "number" } } } },
    _meta: { ui: { resourceUri: "ui://probe/chart", visibility: ["model", "app"] } },
  },
  {
    name: "refresh",
    description: "Refresh the chart data (callable by the view only)",
    inputSchema: { type: "object" },
    _meta: { ui: { resourceUri: "ui://probe/chart", visibility: ["app"] } },
  },
];

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

readline
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined) return; // notifications need no answer
    const { method, params = {} } = message;
    const fail = (code, text) => send({ jsonrpc: "2.0", id: message.id, error: { code, message: text } });
    let result;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: params.protocolVersion || "2026-01-26",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "vibed-probe", version: "1.0.0" },
        };
        break;
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "resources/list":
        result = {
          resources: [
            { uri: "ui://probe/chart", name: "Probe chart", mimeType: "text/html;profile=mcp-app", _meta: { ui: UI_META } },
            { uri: "docs://readme", name: "Readme", mimeType: "text/plain" },
          ],
        };
        break;
      case "resources/read":
        if (params.uri === "ui://probe/chart") {
          result = { contents: [{ uri: "ui://probe/chart", mimeType: "text/html;profile=mcp-app", text: VIEW, _meta: { ui: UI_META } }] };
        } else if (params.uri === "docs://readme") {
          result = { contents: [{ uri: "docs://readme", mimeType: "text/plain", text: "hello from readme" }] };
        } else {
          return fail(-32002, "Unknown resource");
        }
        break;
      case "tools/call":
        if (params.name === "chart") {
          const points = (params.arguments && params.arguments.points) || [1, 2, 3];
          result = {
            content: [{ type: "text", text: `chart: ${points.length} points` }],
            structuredContent: { points },
            _meta: { rendered: "chart" },
          };
        } else if (params.name === "refresh") {
          result = { content: [{ type: "text", text: "refresh: 3 points" }], structuredContent: { points: [3, 2, 1] }, _meta: { rendered: "refresh" } };
        } else {
          return fail(-32602, "Unknown tool");
        }
        break;
      default:
        return fail(-32601, "Method not found");
    }
    send({ jsonrpc: "2.0", id: message.id, result });
  });
