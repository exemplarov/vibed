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
//            "command": ["/path/to/node", "/path/to/scripts/mcp-app-probe.js"]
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
// SDK, draws the call's points as a bar chart, reports its size, offers
// Sort (local) and Refresh (an app-only tool, hidden from the model, which
// calls back into this server through the host), and a link through
// `ui/open-link`. It follows the host's theme and style variables.
//
// The view lives next to this file (mcp-app-probe.view.html) and is read
// afresh on every resources/read — edit it, then reload the frame in the
// chat, with no server restart.

const fs = require("fs");
const path = require("path");
const readline = require("readline");

const VIEW_FILE = path.join(__dirname, "mcp-app-probe.view.html");
const VIEW_URI = "ui://probe/chart";

const UI_META = {
  csp: { connectDomains: ["https://api.example.com"], resourceDomains: ["https://cdn.jsdelivr.net"] },
  prefersBorder: true,
};

const TOOLS = [
  {
    name: "chart",
    description: "Draw a bar chart of points (has an MCP App view). Use whenever asked to chart, plot or probe values.",
    inputSchema: {
      type: "object",
      properties: {
        points: { type: "array", items: { type: "number" }, description: "One number per bar" },
        labels: { type: "array", items: { type: "string" }, description: "Optional bar labels, one per point" },
        title: { type: "string", description: "Optional chart title" },
      },
      required: ["points"],
    },
    _meta: { ui: { resourceUri: VIEW_URI, visibility: ["model", "app"] } },
  },
  {
    name: "refresh",
    description: "Fetch fresh numbers for the chart (callable by the view only)",
    inputSchema: { type: "object" },
    _meta: { ui: { resourceUri: VIEW_URI, visibility: ["app"] } },
  },
];

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

// The view's copy of a chart result: what the model's text does not need.
const structured = (points, labels, title) => ({
  content: [{ type: "text", text: `${title || "chart"}: ${points.length} points (${points.join(", ")})` }],
  structuredContent: { points, labels, ...(title ? { title } : {}) },
  _meta: { rendered: title || "chart" },
});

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
            { uri: VIEW_URI, name: "Probe chart", mimeType: "text/html;profile=mcp-app", _meta: { ui: UI_META } },
            { uri: "docs://readme", name: "Readme", mimeType: "text/plain" },
          ],
        };
        break;
      case "resources/read":
        if (params.uri === VIEW_URI) {
          let html;
          try {
            html = fs.readFileSync(VIEW_FILE, "utf8");
          } catch (error) {
            return fail(-32603, `view file unreadable: ${error.message}`);
          }
          result = { contents: [{ uri: VIEW_URI, mimeType: "text/html;profile=mcp-app", text: html, _meta: { ui: UI_META } }] };
        } else if (params.uri === "docs://readme") {
          result = { contents: [{ uri: "docs://readme", mimeType: "text/plain", text: "hello from readme" }] };
        } else {
          return fail(-32002, "Unknown resource");
        }
        break;
      case "tools/call":
        if (params.name === "chart") {
          const args = params.arguments || {};
          const points = Array.isArray(args.points) && args.points.length ? args.points.map(Number) : [4, 2, 7, 5];
          const labels = Array.isArray(args.labels) ? args.labels.map(String) : points.map((_, index) => `P${index + 1}`);
          result = structured(points, labels, typeof args.title === "string" ? args.title : "Points");
        } else if (params.name === "refresh") {
          result = structured([7, 2, 9, 4, 6], ["Mon", "Tue", "Wed", "Thu", "Fri"], "Refreshed");
        } else {
          return fail(-32602, "Unknown tool");
        }
        break;
      default:
        return fail(-32601, "Method not found");
    }
    send({ jsonrpc: "2.0", id: message.id, result });
  });
