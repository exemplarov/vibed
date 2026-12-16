#!/usr/bin/env node
// Dashboard smoke test: runs SessionsDashboard's mount/load/render paths
// against a stubbed DOM + driver, outside Obsidian. Catches "infinite
// Loading…" class regressions (a render() throw aborts mount and freezes
// the status line — exactly what v0.11.0 shipped by accident).
//
// Usage: node scripts/dashboard-smoke.js   (exit 0 = pass)

const fs = require("fs");
const path = require("path");

const mainPath = path.join(__dirname, "..", "main.js");
let src = fs.readFileSync(mainPath, "utf8");
const obsidianLine = src.split("\n").find((l) => l.includes('require("obsidian")'));
if (!obsidianLine) throw new Error("obsidian require not found in main.js");
src = src.replace(
  obsidianLine,
  `const { Plugin = class {}, ItemView = class {}, Component = class { registerEvent() {} registerDomEvent() {} register() {} load() {} unload() {} }, MarkdownRenderChild = class {}, MarkdownRenderer = class { static render() { return Promise.resolve(); } }, Modal = class { constructor(app){ if (!app) throw new Error("Modal constructed without an App — pass plugin.app at the call site"); this.opened = false; this.closed = false; this.contentEl = globalThis.__smokeEl("div"); this.modalEl = globalThis.__smokeEl("div"); this.titleEl = globalThis.__smokeEl("div"); } open(){ this.opened = true; return this; } close(){ if (this.closed) return; this.closed = true; return this.onClose ? this.onClose() : undefined; } setTitle(t){ this.titleEl.setText(t); return this; } }, Menu = class { constructor(){ (globalThis.__smokeMenus = globalThis.__smokeMenus || []).push(this); this.items = []; } addItem(fn){ const item = { _title: "", setTitle(t){ this._title = t; return this; }, setIcon(){ return this; }, setDisabled(){ return this; }, onClick(handler){ this._onClick = handler; return this; } }; if (fn) fn(item); this.items.push(item); return this; } addSeparator(){ return this; } showAtMouseEvent() {} }, Notice = class { constructor(m){this.m=m} }, PluginSettingTab = class {}, Setting = class {}, setIcon = () => {}, EditorSuggest = class {}, FuzzySuggestModal = class { setPlaceholder() {} open() {} }, TFile = class {}, TFolder = class {} } = {};`,
);
src += `\nconst __OpenCodeSessionsPlugin = module.exports;\nmodule.exports = { OpenCodeSessionsPlugin: __OpenCodeSessionsPlugin, SessionChatPane, SessionChatModal, SessionsDashboard, SessionNotes, parseBlockConfig, extractSnippetSessionConfig, normalizeModelRef, resolveDefaultModelRef, deepMerge, deepEqual, mergeConfigChain, diffRootState, missingSkillSources, normalizeInstallCommand, checkSkillInstalls, expandHomePath, splitDirGlobs, directoryInSubtree, directoryMatchesFilter, composeVibedBlock, applyAgentReference, analyzeVibedLine, normalizeTagList, composerCommandQuery, filterCommands, parseComposerCommand, mergePromptHistory, normalizeMcpList, normalizeCommandList, normalizeSkillList, normalizeInboxItem, inboxMessageFrom, mcpStatusMeta, mcpStatusEventMatches, McpStatusHub, VIBED_HELP_MD, AGENT_REFERENCE_MD, planOpenCodeSync, openCodeKeyNote, topLevelJsonBlocks, inOpenCodeSection, openCodeSyncStatus, OpenCodeSyncModal, OpenCodeClient, McpAppBridge, mcpAppsFromTool, mcpAppDocument, mcpAppPolicy, mcpAppSourceDoc, mcpAppLink, mcpAppErrorText, mcpAppPartKept, contentPartKey, isRenderablePart, hasLiveMcpApps, copyableMessageText, copyableResponseText, MCP_APP_INITIAL_HEIGHT, MCP_APP_MAX_HEIGHT, OpenCode2Driver, composerStashKey, formatDuration, stateSinceMs, oldestActiveSince, stateBadge, isMissingColumnError };`;

const tmp = path.join(require("os").tmpdir(), "vibed-dashboard-smoke.js");
fs.writeFileSync(tmp, src);
const {
  OpenCodeSessionsPlugin,
  SessionChatPane,
  SessionChatModal,
  SessionsDashboard,
  SessionNotes,
  parseBlockConfig,
  extractSnippetSessionConfig,
  normalizeModelRef,
  resolveDefaultModelRef,
  deepMerge,
  deepEqual,
  mergeConfigChain,
  diffRootState,
  missingSkillSources,
  checkSkillInstalls,
  expandHomePath,
  splitDirGlobs,
  directoryInSubtree,
  directoryMatchesFilter,
  composeVibedBlock,
  applyAgentReference,
  analyzeVibedLine,
  normalizeTagList,
  composerCommandQuery,
  filterCommands,
  parseComposerCommand,
  mergePromptHistory,
  normalizeMcpList,
  normalizeCommandList,
  normalizeSkillList,
  normalizeInboxItem,
  inboxMessageFrom,
  mcpStatusMeta,
  mcpStatusEventMatches,
  McpStatusHub,
  VIBED_HELP_MD,
  AGENT_REFERENCE_MD,
  planOpenCodeSync,
  openCodeKeyNote,
  topLevelJsonBlocks,
  inOpenCodeSection,
  openCodeSyncStatus,
  OpenCodeSyncModal,
  OpenCodeClient,
  McpAppBridge,
  mcpAppsFromTool,
  mcpAppDocument,
  mcpAppPolicy,
  mcpAppSourceDoc,
  mcpAppLink,
  mcpAppErrorText,
  mcpAppPartKept,
  contentPartKey,
  isRenderablePart,
  hasLiveMcpApps,
  copyableMessageText,
  copyableResponseText,
  MCP_APP_INITIAL_HEIGHT,
  MCP_APP_MAX_HEIGHT,
  OpenCode2Driver,
  composerStashKey,
  formatDuration,
  stateSinceMs,
  oldestActiveSince,
  stateBadge,
  isMissingColumnError,
} = require(tmp);

function makeEl(tag, opts = {}) {
  const el = {
    tagName: tag,
    children: [],
    style: {},
    value: "",
    title: "",
    disabled: false,
    listeners: {},
    classes: new Set(),
    dataset: {},
    // <select> bookkeeping for the chat pane's model/agent selectors (an
    // option inside an optgroup counts, as in a real DOM).
    get options() {
      return collect(el, (e) => e.tagName === "option");
    },
    classList: {
      add: (...names) => names.forEach((c) => el.classes.add(c)),
      remove: (...names) => names.forEach((c) => el.classes.delete(c)),
      contains: (c) => el.classes.has(c),
      toggle(c, force) {
        if (force === undefined) force = !el.classes.has(c);
        if (force) el.classes.add(c);
        else el.classes.delete(c);
        return force;
      },
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
    setAttribute(name, value) {
      // Recorded so checks can read what a render put on the element.
      (el.attrs = el.attrs || {})[name] = String(value);
    },
    focus() {
      this.focused = true;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    insertBefore(node, ref) {
      const index = this.children.indexOf(ref);
      if (index < 0) this.children.push(node);
      else this.children.splice(index, 0, node);
      return node;
    },
    createDiv(o = {}) {
      return this.appendChild(makeEl("div", o));
    },
    createEl(t, o = {}) {
      return this.appendChild(makeEl(t, o));
    },
    createSpan(o = {}) {
      return this.appendChild(makeEl("span", o));
    },
    empty() {
      this.children = [];
    },
    remove() {},
    addClass(c) {
      this.classes.add(c);
    },
    removeClass(c) {
      this.classes.delete(c);
    },
    setText(t) {
      this._text = String(t);
    },
    appendText(t) {
      this._text = (this._text || "") + t;
    },
    contains() {
      return false;
    },
    querySelector() {
      return null; // no icons in the stub DOM — exercises the icon fallback
    },
  };
  if (opts.text) el._text = String(opts.text);
  // The real createEl applies `attr` through setAttribute; checks read the
  // result (creation options and later updates alike) on `attr`/`attrs`.
  if (opts.attr) {
    for (const [name, value] of Object.entries(opts.attr)) el.setAttribute(name, value);
    el.attr = el.attrs;
  }
  if (opts.value !== undefined) el.value = String(opts.value);
  if (opts.cls) String(opts.cls).split(/\s+/).filter(Boolean).forEach((c) => el.classes.add(c));
  return el;
}
// The obsidian stub's Modal builds its elements with this (the stub lives
// inside the evaluated module, outside this file's scope).
globalThis.__smokeEl = makeEl;

const rows = [
  { id: "ses_1", titleLabel: "Fix parser", stateLabel: "Idle", state: "idle", directoryLabel: "proj", directory: "/x/proj", modelLabel: "Sonnet 4.5", model: "anthropic/sonnet-4-5", agent: "build", tokensLabel: "1k", updatedLabel: "now" },
  { id: "ses_2", titleLabel: "Deploy", stateLabel: "Running…", state: "running", directoryLabel: "proj", directory: "/x/proj", modelLabel: "GPT-5", model: "openai/gpt-5", agent: "build", tokensLabel: "2k", updatedLabel: "now" },
  // Subsession family: ses_2 gains a running child + a finished one —
  // grouping nests both under the parent and derives "delegating".
  { id: "ses_2a", parent_id: "ses_2", titleLabel: "Review diff", stateLabel: "Running…", state: "running", directoryLabel: "proj", directory: "/x/proj", modelLabel: "GPT-5", model: "openai/gpt-5", agent: "explore", tokensLabel: "1k", updatedLabel: "now", time_created: 200 },
  { id: "ses_2b", parent_id: "ses_2", titleLabel: "Old scan", stateLabel: "Idle", state: "idle", directoryLabel: "proj", directory: "/x/proj", modelLabel: "GPT-5", model: "openai/gpt-5", agent: "explore", tokensLabel: "1k", updatedLabel: "then", time_created: 100 },
  // Orphan child (parent not listed) stays a top-level card.
  { id: "ses_3", parent_id: "ses_gone", titleLabel: "Orphan", stateLabel: "Idle", state: "idle", directoryLabel: "proj", directory: "/x/proj", modelLabel: "GPT-5", model: "openai/gpt-5", agent: "build", tokensLabel: "1k", updatedLabel: "then", time_created: 50 },
];
const driver = {
  capabilities: () => ({ listing: "db", live: "sse", chat: true }),
  streamConnected: () => true,
  listSessions: async () => rows,
  loadSessionRowsByIds: async (ids) => ({ rows: rows.filter((r) => ids.includes(r.id)), missing: [] }),
};
const connector = { id: "c1", name: "opencode", kind: "opencode2", enabled: true };
const plugin = {
  // Toolbar-launched modals receive this via SessionsDashboard's app getter.
  app: {},
  settings: { pageSize: 10, notesDir: "vibed-notes" },
  registry: {
    byName: () => ({ connector, driver }),
    defaultConnector: () => ({ connector, driver }),
  },
  notes: new SessionNotes({
    app: { vault: { getMarkdownFiles: () => [] }, metadataCache: { getFileCache: () => ({}) } },
    scheduleListRefresh: () => {},
  }),
  subscribe: () => () => {},
  openSession: () => {},
  openSessionDialogue: () => {},
  newSession: () => {},
  openSettings: () => {},
  driverForOptions: () => driver,
  missingSessionRow: (id) => ({ id, titleLabel: id, stateLabel: "", state: "", missing: true }),
  // Directory resolution for the sync notices: identity plus `~` expansion.
  resolveDirectories: ({ dirs } = {}) => ({
    basedir: "",
    directories: (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean).map((entry) => expandHomePath(entry)),
  }),
};

function findStatus(el) {
  for (const c of el.children) {
    if (c.tagName === "span" && /session/.test(c._text || "")) return c;
    const deep = findStatus(c);
    if (deep) return deep;
  }
  return null;
}

// Every element under `el` (inclusive) satisfying `predicate`.
function collect(el, predicate, found = []) {
  if (predicate(el)) found.push(el);
  for (const c of el.children) collect(c, predicate, found);
  return found;
}

// A plugin stand-in for the chat pane/dialogue checks (spec/020): registry,
// subscriptions, the real stash methods, and a recording continueInTab.
function makeChatPlugin() {
  const chatConnector = { id: "c1", name: "opencode", kind: "opencode2", enabled: true };
  const client = {
    models: async () => ({
      data: [
        { id: "m1", providerID: "prov", name: "M1" },
        { id: "m2", providerID: "prov", name: "M2", type: "image" }, // not chat → skipped
      ],
    }),
    agents: async () => ({ data: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }, { id: "ghost", hidden: true }] }),
    commands: async () => ({ data: [] }),
  };
  const chatDriver = {
    connector: chatConnector,
    client,
    capabilities: () => ({ chat: true, messages: true, models: true, agents: true, commands: true, drafts: true }),
    streamConnected: () => true,
  };
  const chat = {
    app: { vault: { on: () => ({}) }, metadataCache: { on: () => ({}) }, workspace: { on: () => ({}) } },
    vaultRoot: "/vault",
    registry: {
      get: (id) => (id === "c1" ? { connector: chatConnector, driver: chatDriver } : null),
      byName: () => ({ connector: chatConnector, driver: chatDriver }),
      defaultConnector: () => ({ connector: chatConnector, driver: chatDriver }),
    },
    composerStash: new Map(),
    stashComposerText: OpenCodeSessionsPlugin.prototype.stashComposerText,
    takeComposerStash: OpenCodeSessionsPlugin.prototype.takeComposerStash,
    subscribe: () => () => {},
    subscribeSession: () => () => {},
    resolveDefaultModel: async () => null,
    dialogueModals: new Set(),
    continued: [],
    continueInTab(handoff) {
      chat.continued.push(handoff);
      return Promise.resolve(null);
    },
    resolveSessionRef: (ref) =>
      ref && typeof ref === "object"
        ? { connectorId: ref.connectorId || null, sessionId: ref.sessionId || null }
        : { connectorId: null, sessionId: String(ref || "") || null },
  };
  return chat;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
// The stub Modal.open() only marks the modal open (older checks rely on
// modals staying inert); the dialogue checks drive onOpen() themselves.
const openModal = async (modal) => {
  modal.open();
  await modal.onOpen();
};

let failures = 0;
// Async fns must be awaited here: a rejected async check would otherwise
// surface as an unhandled rejection after the summary line, not a FAIL.
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`ok — ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL — ${name}\n  ${error.stack.split("\n").slice(0, 3).join("\n  ")}`);
  }
};

(async () => {
  await check("directory dashboard mounts and renders a status line", async () => {
    const container = makeEl("div");
    const dash = new SessionsDashboard(plugin, container, {});
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("load never settled")), 3000));
    await Promise.race([dash.mount(), timeout]);
    // 3 top-level sessions (parent absorbs its 2 children; orphan stays).
    const status = (findStatus(container) || {})._text;
    if (!/3 of 5 sessions/.test(status || "")) throw new Error(`unexpected status: ${status}`);
  });

  await check("widget mode (pinned sessions) mounts", async () => {
    const dash = new SessionsDashboard(plugin, makeEl("div"), { sessions: ["ses_1"] });
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("load never settled")), 3000));
    await Promise.race([dash.mount(), timeout]);
  });

  await check("every session card carries the open-in-dialogue button (spec/020)", async () => {
    const container = makeEl("div");
    const dash = new SessionsDashboard(plugin, container, {});
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("load never settled")), 3000));
    await Promise.race([dash.mount(), timeout]);
    // One per top-level card (3 — the parent absorbs its two children; the
    // nested subsession strips carry none).
    const buttons = collect(container, (el) => el.tagName === "button" && el.attr?.["aria-label"] === "Open in dialogue");
    if (buttons.length !== 3) throw new Error(`expected 3 dialogue buttons, found ${buttons.length}`);
    // Missing rows (widget pinned to a vanished session) get none.
    const gone = {
      ...plugin,
      registry: {
        byName: () => ({ connector, driver: { ...driver, loadSessionRowsByIds: async () => ({ rows: [], missing: ["ses_gone"] }) } }),
        defaultConnector: () => ({ connector, driver: { ...driver, loadSessionRowsByIds: async () => ({ rows: [], missing: ["ses_gone"] }) } }),
      },
    };
    const missingContainer = makeEl("div");
    const missingDash = new SessionsDashboard(gone, missingContainer, { sessions: ["ses_gone"] });
    await Promise.race([missingDash.mount(), timeout]);
    const ghostButtons = collect(missingContainer, (el) => el.tagName === "button" && el.attr?.["aria-label"] === "Open in dialogue");
    if (ghostButtons.length !== 0) throw new Error(`missing rows must not offer a dialogue, found ${ghostButtons.length}`);
  });

  await check("composerStashKey separates sessions and drafts (spec/020)", () => {
    if (composerStashKey("c1", "ses_1", null) !== "session:c1:ses_1") throw new Error("session key wrong");
    if (composerStashKey("c1", null, "/p") !== "draft:c1:/p") throw new Error("draft key wrong");
    if (composerStashKey(null, null, null) !== null) throw new Error("no session, no draft → null");
    // Same directory under two connectors, or the same id, never collide.
    if (composerStashKey("c1", null, "/p") === composerStashKey("c2", null, "/p")) throw new Error("connectors must be part of the key");
    // A bound session wins over its (former) draft directory.
    if (composerStashKey("c1", "ses_1", "/p") !== "session:c1:ses_1") throw new Error("session must outrank draft");
  });

  await check("session dialogue: a draft mounts with the handoff chrome and carries its composer to a tab (spec/020)", async () => {
    const chat = makeChatPlugin();
    const modal = new SessionChatModal(chat.app, chat, { pane: { draftDirectory: "/p", connectorId: "c1" } });
    await openModal(modal);
    await settle();
    const pane = modal.pane;
    if (!pane?.mounted || !pane.isDraft()) throw new Error("draft pane did not mount");
    if (!chat.dialogueModals.has(modal)) throw new Error("an open dialogue must be registered for the open-chat broadcasts");
    if (modal.titleEl._text !== "New session") throw new Error(`modal title: ${modal.titleEl._text}`);
    if (!pane.openTabButton) throw new Error("dialogue panes need the open-in-tab button");
    if (pane.backButton.attr["aria-label"] !== "Back") throw new Error("the dialogue's back arrow must be labelled Back");
    if (pane.inputEl.focused !== true) throw new Error("the dialogue must focus the composer");
    // Selectors populated: Default + the one chat model (the image model is skipped); Default + visible agents.
    if (pane.modelSelect.options.length !== 2) throw new Error(`model options: ${pane.modelSelect.options.length}`);
    if (pane.agentSelect.options.length !== 3) throw new Error(`agent options: ${pane.agentSelect.options.length}`);
    pane.inputEl.value = "hello from the dialogue";
    pane.agentSelect.value = "plan";
    pane.modelSelect.value = pane.modelSelect.options[1].value;
    modal.openInTab();
    if (!modal.closed) throw new Error("open in tab must close the dialogue");
    if (chat.dialogueModals.has(modal)) throw new Error("a closed dialogue must unregister");
    if (!pane.tornDown) throw new Error("the pane must be torn down before the tab opens");
    if (chat.continued.length !== 1) throw new Error(`continueInTab calls: ${chat.continued.length}`);
    const handoff = chat.continued[0];
    if (handoff.sessionId !== null || handoff.draftDirectory !== "/p" || handoff.connectorId !== "c1") {
      throw new Error(`handoff identity: ${JSON.stringify(handoff)}`);
    }
    if (handoff.prefill.text !== "hello from the dialogue" || handoff.prefill.agent !== "plan" || handoff.prefill.model?.id !== "m1") {
      throw new Error(`handoff composer: ${JSON.stringify(handoff.prefill)}`);
    }
    if (chat.composerStash.size) throw new Error("a carried text must not also be stashed");
  });

  await check("session dialogue: the + flow picks a directory in place, then shows the draft (spec/020)", async () => {
    const chat = makeChatPlugin();
    const modal = new SessionChatModal(chat.app, chat, { picker: { directories: ["/a", "/b"], connectorId: "c1", snippetConfig: null } });
    await openModal(modal);
    if (modal.titleEl._text !== "New session") throw new Error(`picker title: ${modal.titleEl._text}`);
    if (!modal.modalEl.classes.has("vibed-chat-picker")) throw new Error("picker phase class missing");
    const cards = collect(modal.contentEl, (el) => el.classes.has("opencode-sessions-card"));
    if (cards.length !== 2) throw new Error(`picker cards: ${cards.length}`);
    if (collect(modal.contentEl, (el) => el.tagName === "h2").length) throw new Error("the dialogue picker must not repeat the heading");
    cards[1].listeners.click[0](); // pick /b
    await settle();
    if (!modal.pane?.mounted || modal.pane.draftDirectory !== "/b" || modal.pane.connectorId !== "c1") {
      throw new Error(`picked draft: ${JSON.stringify(modal.pane?.getState())}`);
    }
    if (modal.modalEl.classes.has("vibed-chat-picker")) throw new Error("the chat phase must drop the picker class");
    if (collect(modal.contentEl, (el) => el.classes.has("opencode-sessions-card")).length) throw new Error("the picker cards must be replaced");
  });

  await check("session dialogue: closing with unsent text stashes it once; the next composer restores it (spec/020)", async () => {
    const chat = makeChatPlugin();
    const dialogue = new SessionChatModal(chat.app, chat, { pane: { draftDirectory: "/p", connectorId: "c1" } });
    await openModal(dialogue);
    await settle();
    dialogue.pane.inputEl.value = "unsent draft";
    dialogue.close();
    if (chat.composerStash.get("draft:c1:/p") !== "unsent draft") throw new Error(`stash: ${JSON.stringify([...chat.composerStash])}`);
    // A tab draft for the same directory restores and consumes it.
    const tab = new SessionChatPane(makeEl("div"), chat, { draftDirectory: "/p", connectorId: "c1" });
    tab.load();
    await tab.mount();
    await settle();
    if (tab.inputEl.value !== "unsent draft") throw new Error(`restored: ${tab.inputEl.value}`);
    if (chat.composerStash.size) throw new Error("the stash must be consumed on restore");
    // A tab is not dialogue mode.
    if (tab.openTabButton) throw new Error("tab panes must not show the open-in-tab button");
    if (tab.backButton.attr["aria-label"] !== "Back to sessions") throw new Error("tab back arrow mislabelled");
    // The restored text is still unsent: closing again re-stashes it, and
    // teardown is idempotent (one entry, never two).
    tab.teardown();
    tab.teardown();
    if (chat.composerStash.get("draft:c1:/p") !== "unsent draft" || chat.composerStash.size !== 1) {
      throw new Error(`re-stash: ${JSON.stringify([...chat.composerStash])}`);
    }
    if (tab.mounted) throw new Error("torn-down pane still mounted");
    // An empty composer leaves no entry behind.
    tab.inputEl.value = "";
    tab.tornDown = false;
    tab.teardown();
    if (chat.composerStash.size) throw new Error("an empty composer must not stash");
  });

  await check("session dialogue: session links navigate in place and the back arrow walks the history (spec/020)", async () => {
    const realMount = SessionChatPane.prototype.mount;
    // A skeleton mount: the history mechanics need the mounted/tornDown
    // flags, getState(), and an inputEl seeded from the carried text — not
    // the full chat DOM (covered by the checks above).
    SessionChatPane.prototype.mount = async function () {
      this.mounted = true;
      this.tornDown = false;
      this.inputEl = makeEl("textarea");
      this.inputEl.value = this.prefill?.text || "";
    };
    try {
      const chat = makeChatPlugin();
      const modal = new SessionChatModal(chat.app, chat, { pane: { sessionId: "ses_1", connectorId: "c1" } });
      await openModal(modal);
      const first = modal.pane;
      first.inputEl.value = "typed in ses_1";
      // The header's subsession → main link.
      first.openRelated({ connectorId: "c1", sessionId: "ses_0" });
      await settle();
      if (modal.pane === first) throw new Error("navigate must swap the pane");
      if (!first.tornDown) throw new Error("the pane left behind must be torn down");
      if (modal.pane.sessionId !== "ses_0") throw new Error(`navigated to ${modal.pane.sessionId}`);
      if (chat.composerStash.size) throw new Error("navigation carries the text — it must not stash");
      // Back: remounts the snapshot with its unsent text.
      modal.back();
      await settle();
      if (modal.pane.sessionId !== "ses_1") throw new Error(`back landed on ${modal.pane.sessionId}`);
      if (modal.pane.inputEl.value !== "typed in ses_1") throw new Error(`restored text: ${modal.pane.inputEl.value}`);
      if (modal.history.length) throw new Error("the history must be consumed");
      // Back at the end of the history closes the dialogue.
      modal.back();
      if (!modal.closed) throw new Error("back with an empty history must close the dialogue");
      // A tab pane's session link opens a tab instead.
      const tabCalls = [];
      const tab = new SessionChatPane(makeEl("div"), { ...chat, openSession: (ref) => tabCalls.push(ref) }, { sessionId: "ses_1", connectorId: "c1" });
      tab.openRelated({ connectorId: "c1", sessionId: "ses_0" });
      if (tabCalls.length !== 1 || tabCalls[0].sessionId !== "ses_0") throw new Error("tab panes must open tabs for session links");
    } finally {
      SessionChatPane.prototype.mount = realMount;
    }
  });

  await check("plugin: handoff routing, composer stash, live chat panes (spec/020)", async () => {
    const calls = [];
    const fake = {
      openSessionDraft: (...args) => (calls.push(["draft", ...args]), Promise.resolve("leaf")),
      openSession: (...args) => (calls.push(["session", ...args]), Promise.resolve("leaf")),
    };
    await OpenCodeSessionsPlugin.prototype.continueInTab.call(fake, {
      sessionId: null,
      draftDirectory: "/p",
      connectorId: "c1",
      snippetConfig: { ephemeral: {} },
      prefill: { text: "t", model: null, agent: null },
    });
    await OpenCodeSessionsPlugin.prototype.continueInTab.call(fake, {
      sessionId: "ses_1",
      connectorId: "c1",
      prefill: { text: "t", model: null, agent: "a" },
    });
    await OpenCodeSessionsPlugin.prototype.continueInTab.call(fake, null);
    await OpenCodeSessionsPlugin.prototype.continueInTab.call(fake, { sessionId: null, draftDirectory: null });
    if (calls.length !== 2) throw new Error(`routed calls: ${calls.length}`);
    if (calls[0][0] !== "draft" || calls[0][1] !== "/p" || calls[0][2] !== "c1" || calls[0][4]?.text !== "t") {
      throw new Error(`draft handoff: ${JSON.stringify(calls[0])}`);
    }
    if (calls[1][0] !== "session" || calls[1][1].sessionId !== "ses_1" || calls[1][2].prefill.agent !== "a") {
      throw new Error(`session handoff: ${JSON.stringify(calls[1])}`);
    }
    // Stash semantics: empty text clears, take restores once.
    const stash = { composerStash: new Map() };
    OpenCodeSessionsPlugin.prototype.stashComposerText.call(stash, "k", "x");
    OpenCodeSessionsPlugin.prototype.stashComposerText.call(stash, "k", "y");
    if (stash.composerStash.get("k") !== "y") throw new Error("stash must keep the latest text");
    if (OpenCodeSessionsPlugin.prototype.takeComposerStash.call(stash, "k") !== "y") throw new Error("take must restore");
    if (stash.composerStash.size) throw new Error("take must consume");
    OpenCodeSessionsPlugin.prototype.stashComposerText.call(stash, "k", "z");
    OpenCodeSessionsPlugin.prototype.stashComposerText.call(stash, "k", "");
    if (stash.composerStash.size) throw new Error("empty text must clear the stash");
    // Live panes: mounted tab panes + dialogue panes only.
    const panes = OpenCodeSessionsPlugin.prototype.openChatPanes.call({
      openSessionViews: () => [{ pane: { mounted: true } }, { pane: { mounted: false } }],
      dialogueModals: new Set([{ pane: { mounted: true } }, { pane: null }]),
    });
    if (panes.length !== 2) throw new Error(`live panes: ${panes.length}`);
  });

  // Copy button (spec/021): what goes to the clipboard is a pure function
  // of what is on screen — a prompt as typed, a response's text parts only
  // — and the button is one per response, at its end, shown once the
  // response has finished.
  await check("copy button: one per response at its end once finished — text parts only, no thinking or tool calls (spec/021)", async () => {
    // The stub DOM's querySelector knows nothing: give an element one that
    // finds its body the way `:scope > .oc-msg-body` does.
    const scoped = (el) => {
      el.querySelector = (selector) =>
        /(^|\s|>)\.oc-msg-body$/.test(selector)
          ? el.children.find((c) => c.classes.has("oc-msg-body")) || null
          : null;
      return el;
    };
    const messageEl = (build) => {
      const node = scoped(makeEl("div", { cls: "oc-msg" }));
      build(node.createDiv({ cls: "oc-msg-body" }));
      return node;
    };
    const renderText = (el, text) => SessionChatPane.prototype.renderTextPart.call({ app: {} }, el, text, false);
    const expect = (actual, wanted, what) => {
      if (actual !== wanted) throw new Error(`${what}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(wanted)}`);
    };
    const assistantOf = (el) => ({ el, msg: { type: "assistant", content: [] } });

    // Extraction: direct text parts in order, blank-line joined and
    // trimmed; reasoning, tools (and anything nested in them) and blank
    // parts skip; an unregistered source falls back to the rendered text.
    const mixed = messageEl((body) => {
      renderText(body.createDiv({ cls: "oc-text" }), "First.");
      body.createEl("details", { cls: "oc-reasoning" });
      renderText(body.createDiv({ cls: "oc-tool" }).createDiv({ cls: "oc-text" }), "nested in a tool, not a part");
      renderText(body.createDiv({ cls: "oc-text" }), "\n\nSecond.\n");
      renderText(body.createDiv({ cls: "oc-text" }), "   ");
      const plain = body.createDiv({ cls: "oc-text" });
      plain.textContent = "no source registered";
    });
    expect(copyableMessageText(assistantOf(mixed)), "First.\n\nSecond.\n\nno source registered", "mixed answer");
    const toolsOnly = messageEl((body) => {
      body.createEl("details", { cls: "oc-reasoning" });
      body.createDiv({ cls: "oc-tool" });
    });
    // A response spans its messages; a tools-only step adds nothing.
    expect(
      copyableResponseText([assistantOf(toolsOnly), assistantOf(mixed)]),
      "First.\n\nSecond.\n\nno source registered",
      "response text",
    );
    expect(copyableResponseText([assistantOf(toolsOnly)]), "", "thinking + tools only");
    expect(copyableMessageText({ el: mixed, msg: { type: "user", text: "  as typed  " } }), "  as typed  ", "prompt");
    expect(copyableMessageText({ el: mixed, msg: { type: "system", text: "note" } }), "", "a system note");

    // A transcript: each prompt opens a response; a response is the run of
    // assistant messages up to the next prompt. Response buttons are placed
    // by one coalesced pass after the renders of a tick.
    const pane = new SessionChatPane(makeEl("div"), makeChatPlugin(), { sessionId: "ses_1", connectorId: "c1" });
    pane.chatEl = makeEl("div");
    const createDiv = pane.chatEl.createDiv.bind(pane.chatEl);
    pane.chatEl.createDiv = (o) => scoped(createDiv(o)); // what upsertMessage renders into
    pane.chatAtBottom = () => true;
    pane.renderBadge = () => {};
    pane.updateComposer = () => {};
    const add = (msg) => {
      const record = { el: scoped(makeEl("div", { cls: "oc-msg" })), msg, json: "", parts: new Map() };
      pane.messages.set(msg.id, record);
      pane.order.push(msg.id);
      pane.renderMessageBody(record);
      return record;
    };
    const shown = (record) => Boolean(record.copyRow) && record.copyRow.style.display !== "none";
    const buttonOf = (record) => record.copyRow.children[0];
    const prompt = add({ id: "u1", type: "user", text: "the prompt" });
    const a1 = add({
      id: "a1",
      type: "assistant",
      content: [
        { type: "reasoning", text: "thinking…" },
        { type: "tool", id: "t1", name: "bash", state: { status: "completed", input: { cmd: "npm test" } } },
      ],
    });
    const a2 = add({ id: "a2", type: "assistant", content: [{ type: "text", text: "**Answer**" }] });
    const a3 = add({ id: "a3", type: "assistant", content: [{ type: "tool", id: "t2", name: "read", state: { status: "completed", input: {} } }] });
    add({ id: "u2", type: "user", text: "next prompt" });
    const a4 = add({ id: "a4", type: "assistant", content: [{ type: "text", text: "Tail." }] });
    if (shown(a2) || shown(a4)) throw new Error("no response button before the placing pass");
    await settle();
    for (const record of pane.messages.values()) {
      if (record.msg.type !== "user") continue;
      const button = record.copyRow && buttonOf(record);
      if (!shown(record) || record.el.children.at(-1) !== record.copyRow) throw new Error("a prompt shows its button under its bubble");
      if (!record.copyRow.classes.has("oc-msg-actions") || button.tagName !== "button" || !button.classes.has("oc-msg-copy")) {
        throw new Error("the copy row must hold the icon button");
      }
      if (button.attr["aria-label"] !== "Copy message" || button.attr.title !== "Copy") throw new Error("copy button labels");
    }
    // Response 1 is a1..a3: one button, under its last message — itself a
    // tool-only step; the text lives in a2. Nothing under the other steps.
    if (!shown(a3) || a3.el.children.at(-1) !== a3.copyRow) throw new Error("a response's button sits under its last message");
    if (a1.copyRow || a2.copyRow) throw new Error("a step that is not the end of its response gets no button");
    if (!shown(a4)) throw new Error("a single-step response shows its button");
    expect(copyableResponseText(a3.copyRun), "**Answer**", "response text");
    expect(copyableResponseText(a4.copyRun), "Tail.", "single-step response");
    if (a3.copyRun.length !== 3 || a3.copyRun[0] !== a1) throw new Error("a response runs back to the previous prompt");

    // A step appended to a finished response takes its button over; a
    // removed one hands it back.
    const a6 = add({ id: "a6", type: "assistant", content: [{ type: "text", text: "More." }] });
    await settle();
    if (shown(a4) || !shown(a6)) throw new Error("the new last step takes the button over");
    expect(copyableResponseText(a6.copyRun), "Tail.\n\nMore.", "appended step");
    pane.removeMessage("a6");
    await settle();
    if (!shown(a4)) throw new Error("a removed step hands the button back");

    // A response of tool calls only has nothing to copy.
    add({ id: "u3", type: "user", text: "tools only" });
    const a5 = add({ id: "a5", type: "assistant", content: [{ type: "tool", id: "t3", name: "bash", state: { status: "completed", input: {} } }] });
    await settle();
    if (a5.copyRow) throw new Error("a response of tool calls only has no button");

    // A running turn: sending alone changes nothing (no step is live yet);
    // every step the turn writes is live — announced, streamed, or
    // delivered by the listing — so its response shows no button, whatever
    // arrives below it (a queued prompt), until the turn ends.
    add({ id: "u4", type: "user", text: "live turn" });
    pane.setBusy(true);
    pane.syncCopyControls();
    if (!shown(a4)) throw new Error("sending must not unfinish the previous response");
    pane.ensureAssistantMessage("a7", "build", null);
    const a7 = pane.messages.get("a7");
    pane.beginStreamPart("a7", "text", 0);
    pane.appendStreamDelta("a7", "text", "Streaming…");
    pane.upsertMessage({ id: "a8", type: "assistant", content: [{ type: "text", text: "Listed." }] });
    if (!pane.liveStepIds.has("a8")) throw new Error("a step the listing delivers mid-turn is live");
    add({ id: "u5", type: "user", text: "queued" });
    await settle();
    if (a7.copyRow || pane.messages.get("a8").copyRow) throw new Error("a running turn shows no response button");
    pane.endStreamPart("a7", "text", "Streaming done.");
    pane.setBusy(false, "succeeded");
    await settle();
    const a8 = pane.messages.get("a8");
    if (!shown(a8) || a7.copyRow) throw new Error("a finished turn leaves one button, under its last step");
    expect(copyableResponseText(a8.copyRun), "Streaming done.\n\nListed.", "finished turn");
    if (pane.liveStepIds.size) throw new Error("a finished turn keeps no live steps");

    // Opened mid-stream: the steps came with the listing, so the last
    // response is the running turn.
    add({ id: "u6", type: "user", text: "adopt" });
    const a9 = add({ id: "a9", type: "assistant", content: [{ type: "text", text: "Mid-stream." }] });
    await settle();
    if (!shown(a9)) throw new Error("the last response reads as finished until the turn is adopted");
    pane.adoptLiveRun();
    pane.setBusy(true);
    pane.syncCopyControls();
    if (shown(a9) || !pane.liveStepIds.has("a9")) throw new Error("an adopted running turn keeps its response unfinished");

    // Click: the clipboard gets exactly that text; the icon flips to a
    // check and back.
    const written = [];
    const timers = [];
    const globals = { navigator: { clipboard: { writeText: (t) => (written.push(t), Promise.resolve()) } }, window: { setTimeout: (fn) => (timers.push(fn), timers.length), clearTimeout() {} } };
    const saved = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    try {
      const button = buttonOf(prompt);
      for (const listener of button.listeners.click) listener();
      await settle();
      expect(written.join("|"), "the prompt", "clipboard");
      if (!button.classes.has("is-copied") || button.attr["aria-label"] !== "Copied" || button.attr.title !== "Copied") {
        throw new Error("the button must acknowledge the copy");
      }
      for (const listener of buttonOf(a3).listeners.click) listener();
      await settle();
      expect(written.join("|"), "the prompt|**Answer**", "clipboard after the response");
      // The whole finished turn, both of its steps.
      for (const listener of buttonOf(a8).listeners.click) listener();
      await settle();
      expect(written.join("|"), "the prompt|**Answer**|Streaming done.\n\nListed.", "clipboard after the turn");
      timers[0]();
      if (button.classes.has("is-copied") || button.attr["aria-label"] !== "Copy message" || button.attr.title !== "Copy") {
        throw new Error("the acknowledgement must revert");
      }
    } finally {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    }
  });

  // The toolbar's Tools button (spec/013 help + spec/018 sync tool): clicking
  // must build the menu, and every item's modal must receive a real App — the
  // stubbed Modal throws otherwise. This is the regression shape where a call
  // site used `this.app` on a class that only carries `plugin`.
  await check("tools button opens a menu whose modals get the App", async () => {
    const menus = (globalThis.__smokeMenus = []);
    const container = makeEl("div");
    const dash = new SessionsDashboard(plugin, container, {});
    dash.mount().catch(() => {});
    const findButton = (el, label) => {
      for (const child of el.children || []) {
        if (child.tagName === "button" && child.attr && child.attr["aria-label"] === label) {
          return child;
        }
        const deep = findButton(child, label);
        if (deep) return deep;
      }
      return null;
    };
    const button = findButton(container, "Tools");
    if (!button) throw new Error("tools button not found in the toolbar");
    if (findButton(container, "Help and authoring")) throw new Error("the old ? button must be gone");
    (button.listeners.click || []).forEach((fn) => fn({}));
    const menu = menus.at(-1);
    if (!menu) throw new Error("click did not open a menu");
    if (!menu.items.length) throw new Error("menu has no items");
    // The sync tool leads the menu and is disabled without an `opencode:` key.
    if (!/^Sync OpenCode config/.test(menu.items[0]._title)) throw new Error("sync tool must be the first item");
    if (!/no opencode: key/.test(menu.items[0]._title)) throw new Error("sync item must explain why it is disabled");
    for (const item of menu.items) item._onClick(); // constructs modals — Modal stub asserts app
  });

  await check("filtered render with every criterion set", async () => {
    const dash = new SessionsDashboard(plugin, makeEl("div"), {});
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("load never settled")), 3000));
    await Promise.race([dash.mount(), timeout]);
    dash.filterQuery = { tags: ["x"], states: ["running"], dirs: ["proj"], models: ["sonnet"], phrases: ["fix"] };
    dash.render();
    dash.filterToolsEl = makeEl("div");
    dash.filterMenuEl = dash.filterToolsEl.createDiv();
    dash.renderFilterMenu();
  });

  check("stale filterQuery shape (missing keys) must not crash render", () => {
    const container = makeEl("div");
    const dash = new SessionsDashboard(plugin, container, {});
    dash.sessions = rows;
    dash.listEl = makeEl("div");
    dash.errorEl = makeEl("div");
    dash.moreButton = makeEl("button");
    dash.filterQuery = { tags: [] }; // old shape — regression guard for v0.11.0
    dash.render();
  });

  check("subsessions nest under the parent and derive delegating state", () => {
    const container = makeEl("div");
    const dash = new SessionsDashboard(plugin, container, {});
    dash.sessions = rows;
    dash.listEl = makeEl("div");
    dash.errorEl = makeEl("div");
    dash.moreButton = makeEl("button");
    dash.statusEl = makeEl("span");
    dash.filterQuery = { tags: [], states: [], dirs: [], models: [], phrases: [] };
    dash.render();
    // Three cards: parent absorbed both children; orphan stays top-level.
    const walk = (el, out) => {
      for (const child of el.children || []) {
        if (child._text) out.push(child._text);
        walk(child, out);
      }
    };
    const texts = [];
    walk(dash.listEl, texts);
    if (!texts.includes("Deploy")) throw new Error("parent card missing");
    if (texts.includes("Review diff") === false) throw new Error("active subsession not listed");
    if (texts.includes("Old scan")) throw new Error("finished subsession visible while collapsed");
    if (!texts.some((t) => /1 of 2 subagents running/.test(t))) throw new Error("subs summary missing");
    if (!texts.includes("Subagents running")) throw new Error("delegating state label missing");
    // Expand: all children now listed.
    dash.expandedSubs.add("ses_2");
    dash.render();
    const texts2 = [];
    walk(dash.listEl, texts2);
    if (!texts2.includes("Old scan")) throw new Error("expand does not show finished subsession");
    if (!texts2.some((t) => /1 of 2 subagents running/.test(t))) throw new Error("subs summary missing after expand");
    // Orphan child still rendered as its own card.
    if (!texts2.includes("Orphan")) throw new Error("orphan subsession dropped");
  });

  check("idle parent with running child derives delegating (async subagents)", () => {
    const dash = new SessionsDashboard(plugin, makeEl("div"), {});
    // Async delegation: the parent's own turn is done (idle) while a
    // background child keeps running — the card must not read "Idle".
    const parent = { id: "p1", state: "idle", time_created: 10 };
    const child = { id: "c1", parent_id: "p1", state: "running", time_created: 20 };
    const grouped = dash.groupSubsessions([parent, child]);
    const row = grouped.find((r) => r.id === "p1");
    if (!row || row.subsessionsActive !== 1) throw new Error("active child not counted");
    if (row.state !== "delegating") throw new Error(`expected delegating, got ${row.state}`);
    if (row.stateLabel !== "Subagents running") throw new Error("delegating label missing");
    // Terminal parent states keep their label despite active children.
    const errored = { id: "p2", state: "error", time_created: 10 };
    const child2 = { id: "c2", parent_id: "p2", state: "running", time_created: 20 };
    const grouped2 = dash.groupSubsessions([errored, child2]);
    if (grouped2.find((r) => r.id === "p2")?.state !== "error") {
      throw new Error("error parent must keep its own state");
    }
  });

  check("parseBlockConfig parses inline JSON values and list items", () => {
    const config = parseBlockConfig(
      [
        "connector: opencode",
        'mcp: {"kangram": {"type": "remote", "url": "https://k.example"}}',
        "skills:",
        "  - ./skills/analysis",
        '  - {"install": "npx skills add owner/repo"}',
      ].join("\n"),
    );
    if (config.connector !== "opencode") throw new Error("plain key lost");
    if (config.mcp?.kangram?.type !== "remote") throw new Error("inline JSON value not parsed");
    if (config.skills[0] !== "./skills/analysis") throw new Error("string list item lost");
    if (config.skills[1]?.install !== "npx skills add owner/repo") throw new Error("JSON list item not parsed");
  });

  check("extractSnippetSessionConfig splits ephemeral/root/installs", () => {
    const snippet = extractSnippetSessionConfig({
      connector: "opencode",
      model: "zai/glm-5.3#fast",
      permissions: [{ action: "edit", resource: "*", effect: "allow" }],
      environment: { API_SCOPE: "research" },
      mcp: { servers: { kangram: { type: "remote", url: "https://k.example" } } },
      skills: [
        "./skills/analysis",
        { install: "npx skills add owner/repo" },
        { id: "deep-research", install: "npx skills add zema/skill" },
      ],
    });
    if (!snippet) throw new Error("snippet not detected");
    if (snippet.ephemeral.model !== "zai/glm-5.3#fast") throw new Error("ephemeral model lost");
    if (!Array.isArray(snippet.ephemeral.permissions)) throw new Error("permissions lost");
    if (snippet.rootState.mcp?.servers?.kangram?.type !== "remote") throw new Error("root mcp lost");
    if (snippet.rootState.skills.join(",") !== "./skills/analysis") throw new Error("skills sources wrong");
    if (snippet.installs.length !== 2) throw new Error("installs wrong");
    if (snippet.installs[1].id !== "deep-research") throw new Error("declared id lost");
    if (extractSnippetSessionConfig({ connector: "x", dirs: ["a"] }) !== null) {
      throw new Error("no-config block should yield null");
    }
    let threw = false;
    try {
      extractSnippetSessionConfig({ skills: [{ nope: true }] });
    } catch {
      threw = true;
    }
    if (!threw) throw new Error("malformed skill entry should throw");
  });

  check("mcp: snippet normalizes the unwrapped legacy shape to servers (spec/017)", () => {
    // OpenCode still accepts servers directly under `mcp` (deprecated), and
    // vibed's docs showed only that form — so it must keep working, rewritten
    // to the canonical shape the gate compares and writes.
    const legacy = extractSnippetSessionConfig({
      mcp: { kangram: { type: "remote", url: "https://k.example" }, ctx: { type: "local", command: ["npx", "x"] } },
    });
    const servers = legacy.rootState.mcp.servers;
    if (!servers || Object.keys(servers).join(",") !== "kangram,ctx") throw new Error("legacy mcp must be wrapped in servers");
    if (servers.ctx.command.join(" ") !== "npx x") throw new Error("legacy server config must survive the rewrite");
    if ("kangram" in legacy.rootState.mcp) throw new Error("no server may stay at the top level");
    // The canonical shape is returned as-is; other `mcp` sub-keys pass through.
    const canonical = { servers: { kangram: { type: "remote" } } };
    if (extractSnippetSessionConfig({ mcp: canonical }).rootState.mcp !== canonical) {
      throw new Error("canonical mcp must pass through untouched");
    }
    const other = extractSnippetSessionConfig({ mcp: { timeout: { startup: 5000 } } });
    if (other.rootState.mcp.timeout.startup !== 5000 || "servers" in other.rootState.mcp) {
      throw new Error("other mcp sub-keys must pass through untouched");
    }
    if (extractSnippetSessionConfig({ mcp: {} }).rootState.mcp === undefined) throw new Error("empty mcp must pass");
  });

  check("docs agree on the canonical mcp example (spec/017)", () => {
    // "Three places, one truth" for the block DSL: every `mcp:` example line
    // (column 0, as fenced blocks show it) must use the `servers` wrapper.
    for (const [name, text] of [["VIBED_HELP_MD", VIBED_HELP_MD], ["AGENT_REFERENCE_MD", AGENT_REFERENCE_MD]]) {
      const examples = String(text).match(/^mcp: \{.*$/gm) || [];
      if (!examples.length) throw new Error(`${name} shows no mcp example`);
      for (const example of examples) {
        if (!/^mcp: \{"servers": /.test(example)) throw new Error(`${name} has a non-canonical mcp example: ${example}`);
      }
      if (!text.includes("mcp")) throw new Error(`${name} lost its mcp coverage`);
    }
    if (!/^### MCP servers$/m.test(VIBED_HELP_MD)) throw new Error("quick-start guide lost its MCP servers section");
    // spec/018: the generator is the documented way; `mcps` (not an OpenCode
    // key) must not appear anywhere in the docs, and the per-key format is
    // marked deprecated wherever it is shown.
    for (const [name, text] of [["VIBED_HELP_MD", VIBED_HELP_MD], ["AGENT_REFERENCE_MD", AGENT_REFERENCE_MD]]) {
      if (!/\nopencode:\n/.test(text)) throw new Error(`${name} shows no opencode: section`);
      if (/\bmcps\b/.test(text.replace(/\/mcps\b/g, ""))) throw new Error(`${name} mentions the non-existent key "mcps"`);
      if (!/deprecated/i.test(text)) throw new Error(`${name} does not mark the per-key format deprecated`);
    }
  });

  check("parseBlockConfig builds the opencode: section from indented lines (spec/018)", () => {
    const config = parseBlockConfig(
      [
        "dirs:",
        "  - ~/spaces/my-project",
        "opencode:",
        "  # servers live under mcp.servers",
        "  mcp:",
        "    servers:",
        "      kangram:",
        "        type: remote",
        "        url: https://kangram.example/mcp",
        "        headers:",
        "          Authorization: Bearer secret",
        "",
        "  model: zai/glm-5.3",
        "  instructions:",
        "    - AGENTS.md",
        '    - {"template": "x"}',
        "  snapshots: false",
        "  compaction:",
        "title: My sessions",
        "archived: true",
      ].join("\n"),
    );
    if (config.dirs?.[0] !== "~/spaces/my-project") throw new Error("top-level list lost");
    if (config.title !== "My sessions" || String(config.archived) !== "true") throw new Error("keys after the section leaked into it");
    const expected = {
      mcp: {
        servers: {
          kangram: {
            type: "remote",
            url: "https://kangram.example/mcp",
            headers: { Authorization: "Bearer secret" },
          },
        },
      },
      model: "zai/glm-5.3",
      instructions: ["AGENTS.md", { template: "x" }],
      snapshots: false,
      compaction: {},
    };
    if (!deepEqual(config.opencode, expected)) throw new Error(`unexpected section: ${JSON.stringify(config.opencode)}`);
    if ("servers" in config || "model" in config) throw new Error("section keys must not become top-level keys");
    // Tabs indent like spaces; inline JSON and the whole-block JSON form work.
    const tabbed = parseBlockConfig(["opencode:", "\tmcp:", "\t\tservers: {}", "\tinstructions:", "\t\t- AGENTS.md"].join("\n"));
    if (!deepEqual(tabbed.opencode, { mcp: { servers: {} }, instructions: ["AGENTS.md"] })) {
      throw new Error(`tabs: ${JSON.stringify(tabbed.opencode)}`);
    }
    if (parseBlockConfig('opencode: {"mcp": {"servers": {}}}').opencode.mcp.servers === undefined) throw new Error("inline JSON");
    if (parseBlockConfig('{"opencode": {"model": "a/b"}}').opencode.model !== "a/b") throw new Error("whole-block JSON");
    // Indentation stays insignificant outside the section (existing blocks).
    const flat = parseBlockConfig(["mcp:", "  servers: {}"].join("\n"));
    if (!Array.isArray(flat.mcp) || !deepEqual(flat.servers, {})) throw new Error("indentation leaked outside the section");
    // A `- item` child makes the section a list — a config error downstream.
    if (!deepEqual(parseBlockConfig("opencode:\n  - a").opencode, ["a"])) throw new Error("list section");
  });

  check("planOpenCodeSync replaces declared keys, keeps the rest, flags odd keys (spec/018)", () => {
    const current = { $schema: "custom", model: "a/b", mcp: { servers: { a: { type: "remote" } } }, "x-vibed": { managed: true } };
    const desired = { mcp: { servers: { b: { type: "local", command: ["npx"] } } }, model: "a/b" };
    const plan = planOpenCodeSync(desired, current);
    const kindOf = (key) => plan.keys.find((entry) => entry.key === key)?.kind;
    if (kindOf("mcp") !== "replace" || kindOf("model") !== "same") throw new Error(`kinds: ${JSON.stringify(plan.keys)}`);
    if (plan.inSync) throw new Error("a replace is not in sync");
    if (!deepEqual(plan.after.mcp, desired.mcp)) throw new Error("a declared key must replace the file's value wholesale");
    if (plan.after["x-vibed"]?.managed !== true || plan.after.$schema !== "custom") throw new Error("undeclared keys must be kept");
    if (Object.keys(plan.after).join(",") !== "$schema,model,mcp,x-vibed") throw new Error("file key order changed");
    // Object key order inside a value does not matter.
    const reordered = planOpenCodeSync({ mcp: { servers: { a: { type: "remote" } } } }, current);
    if (!reordered.inSync) throw new Error("same value in another key order must count as in sync");
    // A missing file gets the schema reference unless the block sets its own.
    const fresh = planOpenCodeSync({ mcp: { servers: {} } }, undefined);
    if (fresh.after.$schema !== "https://opencode.ai/config.json") throw new Error("fresh file");
    if (fresh.keys[0].kind !== "add" || Object.keys(fresh.after)[0] !== "$schema") throw new Error("fresh file keys");
    if (planOpenCodeSync({ $schema: "mine" }, null).after.$schema !== "mine") throw new Error("own $schema");
    if (!planOpenCodeSync({}, { a: 1 }).inSync) throw new Error("no declared keys = in sync");
    // Key notes: global-only, deprecated, unknown with a near match.
    if (openCodeKeyNote("mcp") !== "") throw new Error("current key must carry no note");
    if (!/global only/.test(openCodeKeyNote("update"))) throw new Error("update is global-only");
    if (!/deprecated.*"agents"/.test(openCodeKeyNote("agent"))) throw new Error("agent → agents");
    if (!/did you mean "mcp"/.test(openCodeKeyNote("mcps"))) throw new Error("mcps → mcp");
    if (!/not a known/.test(openCodeKeyNote("nope"))) throw new Error("unknown key");
    if (!/did you mean "mcp"/.test(planOpenCodeSync({ mcps: {} }, {}).keys[0].note)) throw new Error("plan carries the note");
  });

  check("topLevelJsonBlocks and inOpenCodeSection split by indentation (spec/018)", () => {
    const blocks = topLevelJsonBlocks({ a: 1, b: { c: [1, 2] } });
    if (blocks.map((block) => block.key).join(",") !== ",a,b,") throw new Error(`keys: ${blocks.map((b) => b.key)}`);
    if (blocks[2].lines.join("|") !== '  "b": {|    "c": [|      1,|      2|    ]|  }') throw new Error("nested block lines");
    if (blocks.at(-1).lines.join("") !== "}") throw new Error("closing brace");
    if (deepEqual(topLevelJsonBlocks({}), [{ key: null, lines: ["{}"] }]) === false) throw new Error("empty object");
    const lines = ["opencode:", "  mcp:", "    servers: {}", "", "  # comment", "  instructions:", "dirs:", "  - x"];
    if (!inOpenCodeSection(lines, 1) || !inOpenCodeSection(lines, 5)) throw new Error("direct children must be in the section");
    if (inOpenCodeSection(lines, 2)) throw new Error("a nested line is not a direct child");
    if (inOpenCodeSection(lines, 0) || inOpenCodeSection(lines, 6) || inOpenCodeSection(lines, 7)) throw new Error("outside");
  });

  check("extractSnippetSessionConfig carries opencode: and rejects a non-object (spec/018)", () => {
    const snippet = extractSnippetSessionConfig({ opencode: { model: "a/b" } });
    if (snippet?.opencode?.model !== "a/b") throw new Error("opencode not carried");
    let threw = false;
    try {
      extractSnippetSessionConfig({ opencode: true });
    } catch {
      threw = true;
    }
    if (!threw) throw new Error("a non-object opencode must throw");
  });

  await check("dashboard warns with a Sync button until the opencode: config is applied (spec/018)", async () => {
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "vibed-smoke-sync-"));
    try {
      const file = path.join(dir, ".opencode", "opencode.json");
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, JSON.stringify({ $schema: "custom", instructions: ["AGENTS.md"] }));
      const desired = { instructions: ["AGENTS.md", "docs/CONVENTIONS.md"] };
      const container = makeEl("div");
      const dash = new SessionsDashboard(plugin, container, { dirs: [dir], opencode: desired });
      const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("load never settled")), 3000));
      await Promise.race([dash.mount(), timeout]);
      const syncWarning = (notices) => notices.warnings.find((entry) => entry && typeof entry === "object" && /not applied/.test(entry.text));
      if (!syncWarning(dash.notices)) throw new Error(`no warning: ${JSON.stringify(dash.notices)}`);
      const findText = (el, predicate) => {
        if (predicate(el)) return el;
        for (const child of el.children || []) {
          const deep = findText(child, predicate);
          if (deep) return deep;
        }
        return null;
      };
      if (!findText(container, (el) => el.tagName === "button" && el._text === "Sync")) throw new Error("the warning has no Sync button");
      // A malformed value and a non-OpenCode connector are errors instead.
      const broken = new SessionsDashboard(plugin, makeEl("div"), { dirs: [dir], opencode: true });
      broken.refreshConnectorBinding();
      if (!broken.computeNotices().errors.some((text) => /must be an object/.test(text))) throw new Error("no error for a non-object");
      // One key declared both ways is flagged.
      const twice = new SessionsDashboard(plugin, makeEl("div"), { dirs: [dir], opencode: { ...desired, commands: { a: 1 } }, commands: { a: 2 } });
      twice.refreshConnectorBinding();
      if (!twice.computeNotices().warnings.some((text) => /"commands" declared both/.test(text))) throw new Error("no overlap warning");
      const other = new SessionsDashboard({ ...plugin, registry: { ...plugin.registry, defaultConnector: () => ({ connector: { ...connector, kind: "claude", name: "claude" }, driver }) } }, makeEl("div"), { dirs: [dir], opencode: desired });
      other.refreshConnectorBinding();
      if (!other.computeNotices().errors.some((text) => /claude/.test(text))) throw new Error("no error for a non-OpenCode connector");
      // The tool: plans the directory, applies on request, and the warning
      // clears once the file carries the config.
      let changes = 0;
      const modal = new OpenCodeSyncModal({}, { directories: [dir], desired, client: null, onChange: () => (changes += 1) });
      modal.titleEl = makeEl("div");
      modal.contentEl = makeEl("div");
      modal.modalEl = makeEl("div");
      modal.onOpen();
      if (modal.statuses[0].plan.keys[0].kind !== "replace") throw new Error("tool did not plan a replace");
      if (!findText(modal.bodyEl, (el) => el.tagName === "button" && el._text === "Apply")) throw new Error("no Apply button");
      await modal.apply(modal.statuses);
      const written = JSON.parse(fs.readFileSync(file, "utf8"));
      if (written.$schema !== "custom" || !deepEqual(written.instructions, desired.instructions)) throw new Error(`file: ${JSON.stringify(written)}`);
      if (changes !== 1) throw new Error("onChange not called once");
      if (!openCodeSyncStatus(dir, desired).plan.inSync) throw new Error("status must be in sync after apply");
      if (syncWarning(dash.computeNotices())) throw new Error("warning must clear once applied");
      if (findText(modal.bodyEl, (el) => el.tagName === "span" && el._text === "In sync") === null) throw new Error("tool must show In sync");
      // An unparseable (JSONC) file is reported and never written.
      fs.writeFileSync(file, '{ "$schema": "custom", // comment\n "instructions": [] }');
      const unreadable = openCodeSyncStatus(dir, desired);
      if (!unreadable.error || unreadable.plan) throw new Error("JSONC must be reported as an error");
      await modal.apply([unreadable]);
      if (!fs.readFileSync(file, "utf8").includes("// comment")) throw new Error("an unreadable file must not be written");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check("mergeConfigChain honors precedence; diffRootState is subset-only", () => {
    const chain = [
      { type: "document", path: "/global.json", info: { mcp: { servers: { a: { url: "1" }, b: { url: "2" } } } } },
      { type: "directory", path: "/home" },
      { type: "document", path: "/proj/.opencode/opencode.json", info: { mcp: { servers: { b: { url: "3" } } } } },
    ];
    const effective = mergeConfigChain(chain);
    if (effective.mcp.servers.a.url !== "1") throw new Error("ancestor lost");
    if (effective.mcp.servers.b.url !== "3") throw new Error("local did not override");
    const desired = { mcp: { servers: { b: { url: "3" }, kangram: { url: "4" } } } };
    const changes = diffRootState(desired, effective);
    if (changes.length !== 1 || changes[0].path !== "mcp.servers.kangram.url" || changes[0].kind !== "add") {
      throw new Error(`unexpected diff: ${JSON.stringify(changes)}`);
    }
    if (diffRootState({ mcp: { servers: { b: { url: "3" } } } }, effective).length) {
      throw new Error("satisfied subset should not diff");
    }
    const changed = diffRootState({ mcp: { servers: { b: { url: "9" } } } }, effective);
    if (changed.length !== 1 || changed[0].kind !== "change") throw new Error("value change not detected");
  });

  check("missingSkillSources is subset-of-array", () => {
    const effective = { skills: ["./a", "./b"] };
    if (missingSkillSources(["./b"], effective).length) throw new Error("present source flagged");
    const missing = missingSkillSources(["./b", "./c"], effective);
    if (missing.join(",") !== "./c") throw new Error(`unexpected missing: ${missing}`);
    if (missingSkillSources(["./c"], {}).length !== 1) throw new Error("no-skills config must miss everything");
  });

  check("checkSkillInstalls: declared id, learned manifest, unknown", () => {
    const result = checkSkillInstalls(
      [
        { id: "deep-research", install: "npx skills add zema/skill" },
        { id: null, install: "npx skills add owner/repo" }, // whitespace differs from manifest — must still match
        { id: null, install: "npx skills add unknown/pkg" },
      ],
      new Set(["deep-research", "other"]),
      { installs: [{ command: "npx   skills add owner/repo", ids: ["other"] }] },
    );
    if (!result[0].satisfied) throw new Error("declared id should satisfy");
    if (!result[1].satisfied) throw new Error("learned manifest should satisfy");
    if (result[2].satisfied) throw new Error("unknown command must stay a diff");
  });

  check("normalizeModelRef parses string and object refs", () => {
    const ref = normalizeModelRef("zai/glm-5.3#fast");
    if (!ref || ref.providerID !== "zai" || ref.id !== "glm-5.3" || ref.variant !== "fast") {
      throw new Error(`string ref: ${JSON.stringify(ref)}`);
    }
    const obj = normalizeModelRef({ providerID: "zai", model: "glm-5.3" });
    if (!obj || obj.id !== "glm-5.3") throw new Error("object ref");
    if (normalizeModelRef("not-a-ref") !== null) throw new Error("garbage should be null");
  });

  check("resolveDefaultModelRef: config model outranks last-used; unlisted entries are skipped", () => {
    const models = [
      { providerID: "zai-coding-plan", id: "glm-5.4", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
      { providerID: "lmstudio", id: "qwen4-35b-a3b-uncensored", variants: [] },
      { providerID: "agw", id: "glm-5.4", variants: [{ id: "high" }] },
    ];
    const chain = [{ type: "document", path: "~/.config/opencode/opencode.json", info: { model: { providerID: "zai-coding-plan", model: "glm-5.4" } } }];
    const state = {
      // The stale entry the TUI wrote last — what vibed used to show as Default.
      recent: [{ providerID: "lmstudio", modelID: "qwen4-35b-a3b-uncensored" }, { providerID: "agw", modelID: "glm-5.4" }],
      variants: { "zai-coding-plan/glm-5.4": "default", "agw/glm-5.4": "high" },
    };
    const json = (value) => JSON.stringify(value);
    // Config set → GLM wins over the last-used qwen; a variant the model does not offer is dropped.
    const fromConfig = resolveDefaultModelRef({ chain, serverDefault: models[0], models, state });
    if (json(fromConfig) !== json({ id: "glm-5.4", providerID: "zai-coding-plan" })) throw new Error(`config: ${json(fromConfig)}`);
    // No config → last used wins: the first entry still listed, with its persisted variant.
    const fromRecent = resolveDefaultModelRef({
      chain: [],
      serverDefault: models[0],
      models,
      state: { ...state, recent: [{ providerID: "gone", modelID: "x" }, { providerID: "agw", modelID: "glm-5.4" }] },
    });
    if (json(fromRecent) !== json({ id: "glm-5.4", providerID: "agw", variant: "high" })) throw new Error(`recent: ${json(fromRecent)}`);
    // A config model that is not listed is skipped, as the TUI does.
    const unlisted = resolveDefaultModelRef({ chain: [{ type: "document", info: { model: "nope/missing" } }], serverDefault: null, models, state });
    if (json(unlisted) !== json({ id: "qwen4-35b-a3b-uncensored", providerID: "lmstudio" })) throw new Error(`unlisted: ${json(unlisted)}`);
    // Neither config nor TUI state → the server's default; nothing at all → null.
    const fromServer = resolveDefaultModelRef({ chain: [], serverDefault: { id: "glm-5.4", providerID: "zai-coding-plan" }, models, state: null });
    if (json(fromServer) !== json({ id: "glm-5.4", providerID: "zai-coding-plan" })) throw new Error(`server: ${json(fromServer)}`);
    if (resolveDefaultModelRef({}) !== null) throw new Error("empty inputs must give null");
  });

  check("expandHomePath expands ~ and ~/, leaves the rest", () => {
    const home = require("os").homedir();
    if (expandHomePath("~") !== home) throw new Error("bare ~ not expanded");
    if (expandHomePath("~/spaces") !== path.join(home, "spaces")) throw new Error("~/… not expanded");
    if (expandHomePath("/abs/path") !== "/abs/path") throw new Error("absolute touched");
    if (expandHomePath("~other") !== "~other") throw new Error("foreign tilde touched");
  });

  check("splitDirGlobs separates exact entries from /* subtrees", () => {
    const { exact, subtree } = splitDirGlobs(["/a/b", "/a/c/*", "/*", "", "/a/d/*/"]);
    if (!exact.has("/a/b")) throw new Error("exact entry lost");
    if (!subtree.has("/a/c")) throw new Error("subtree base wrong");
    if (!subtree.has("")) throw new Error("root glob should degrade to ''");
    if (exact.has("/a/d/*") || subtree.has("/a/d")) throw new Error("trailing-slash glob mishandled");
  });

  check("directoryInSubtree is boundary-safe", () => {
    if (!directoryInSubtree("/a/b", "/a")) throw new Error("child rejected");
    if (!directoryInSubtree("/a", "/a")) throw new Error("self rejected");
    if (directoryInSubtree("/a-b", "/a")) throw new Error("sibling accepted");
  });

  check("directoryMatchesFilter honors subtrees (path + encoded slug)", () => {
    const empty = new Set();
    if (!directoryMatchesFilter({ directory: "/a/b/c" }, empty, empty, new Set(["/a"]))) {
      throw new Error("real-cwd subtree rejected");
    }
    if (directoryMatchesFilter({ directory: "/x/b" }, empty, empty, new Set(["/a"]))) {
      throw new Error("outside subtree accepted");
    }
    if (!directoryMatchesFilter({ encodedDir: "-Users-roman-spaces-kangram" }, empty, empty, new Set(["/Users/roman/spaces"]))) {
      throw new Error("encoded subtree rejected");
    }
    if (directoryMatchesFilter({ encodedDir: "-Users-roman-spaces-other" }, new Set(["/nope"]), new Set(["nope"]), new Set(["/unrelated"]))) {
      throw new Error("encoded non-match accepted");
    }
    if (!directoryMatchesFilter({ directory: "/any" }, empty, empty, empty)) {
      throw new Error("empty filter must list everything");
    }
  });

  check("dashboards surface ~ errors and /* warnings for API-only connectors", () => {
    const remoteDriver = Object.assign({}, driver, {
      directoryCapabilities: () => ({ home: false, subtree: false }),
    });
    const remoteEntry = { connector: Object.assign({}, connector), driver: remoteDriver };
    const remotePlugin = {
      ...plugin,
      registry: {
        byName: () => remoteEntry,
        defaultConnector: () => remoteEntry,
      },
    };
    const collect = (options) => {
      const dash = new SessionsDashboard(remotePlugin, makeEl("div"), options);
      dash.refreshConnectorBinding(); // load() does this before computing notices
      return dash.computeNotices();
    };
    const homeNotices = collect({ dirs: ["~/*"] });
    if (!homeNotices.errors.length || !/not supported for remote/.test(homeNotices.errors[0])) {
      throw new Error(`~ entry must error: ${JSON.stringify(homeNotices)}`);
    }
    if (homeNotices.warnings.length) throw new Error("~ error should take precedence over glob warning");
    const globNotices = collect({ dirs: ["/srv/*"] });
    if (globNotices.errors.length) throw new Error("absolute glob must not error");
    if (!globNotices.warnings.length || !/Subtree dirs/.test(globNotices.warnings[0])) {
      throw new Error(`subtree entry must warn: ${JSON.stringify(globNotices)}`);
    }
    // Remote connectors never run the missing-dir check (spec/015): /srv
    // does not exist here, but its filesystem is not ours to stat.
    if (globNotices.warnings.some((text) => /Not found on this machine/.test(text))) {
      throw new Error(`remote connector must not warn about local dirs: ${JSON.stringify(globNotices)}`);
    }
    // Local-capable drivers raise no notices for entries that exist here.
    const home = require("os").homedir();
    const dash = new SessionsDashboard(plugin, makeEl("div"), { dirs: [`${home}/*`, "~"] });
    dash.connectorEntry = plugin.registry.defaultConnector();
    const localNotices = dash.computeNotices();
    if (localNotices.errors.length || localNotices.warnings.length) {
      throw new Error(`local connector should be quiet: ${JSON.stringify(localNotices)}`);
    }
  });

  check("dashboards warn when configured dirs are missing locally (spec/015)", () => {
    const home = require("os").homedir();
    const missing = path.join(home, "vibed-smoke-does-not-exist");
    const dash = new SessionsDashboard(plugin, makeEl("div"), {
      dirs: [home, `${missing}/*`],
    });
    dash.connectorEntry = plugin.registry.defaultConnector();
    const notices = dash.computeNotices();
    if (notices.errors.length) throw new Error(`unexpected errors: ${JSON.stringify(notices)}`);
    const warning = notices.warnings.find((text) => /Not found on this machine/.test(text));
    if (!warning) throw new Error(`missing dir must warn: ${JSON.stringify(notices)}`);
    // The raw entry (with its /* marker) is what the user typed — the
    // warning quotes it, not the stripped base; the existing home dir
    // must not be flagged.
    if (!warning.includes(`"${missing}/*"`) || warning.includes(`"${home}"`)) {
      throw new Error(`warning must quote only the missing raw entry: ${warning}`);
    }
  });

  check("mergePromptHistory merges newest-first, dedupes, and caps", () => {
    const merged = mergePromptHistory(
      ["attempt-that-failed", "first"],
      ["first", "second-from-server"],
    );
    // In-window log walks newest-first (its tail is newest), then the
    // transcript's user prompts, deduped by exact text.
    if (merged.join("|") !== "first|attempt-that-failed|second-from-server") {
      throw new Error(`merge order wrong: ${JSON.stringify(merged)}`);
    }
    if (mergePromptHistory(["a"], ["a"]).length !== 1) throw new Error("exact-text dedupe failed");
    const capped = mergePromptHistory(
      Array.from({ length: 30 }, (_, i) => `p${i}`),
      [],
      10,
    );
    if (capped.length !== 10 || capped[0] !== "p29") throw new Error("limit/newest-first wrong");
    if (mergePromptHistory(null, null).length) throw new Error("null inputs must yield []");
    if (mergePromptHistory(["  ", ""], [" x "])[0] !== "x") throw new Error("blank/whitespace entries must drop");
  });

  check("deepMerge replaces arrays and recurses objects", () => {
    const merged = deepMerge({ a: { x: 1, y: 2 }, list: [1, 2] }, { a: { y: 9 }, list: [3] });
    if (merged.a.x !== 1 || merged.a.y !== 9) throw new Error("object merge wrong");
    if (merged.list.length !== 1 || merged.list[0] !== 3) throw new Error("arrays must replace");
    if (!deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })) throw new Error("equal rejected");
    if (deepEqual({ a: 1 }, { a: 2 })) throw new Error("unequal accepted");
  });

  check("composeVibedBlock emits minimal, ordered, parseable blocks", () => {
    const body = composeVibedBlock({
      connector: "claude",
      basedir: "~/spaces",
      dirs: ["kangram", "kangram", ""],
      tags: "urgent, ops,urgent",
      sessions: [],
      layout: "table",
      pageSize: 20,
      title: "Ops",
    });
    const expected = [
      "connector: claude",
      "basedir: ~/spaces",
      "dirs:",
      "  - kangram",
      "tags:",
      "  - urgent",
      "  - ops",
      "layout: table",
      "pageSize: 20",
      "title: Ops",
    ].join("\n");
    if (body !== expected) throw new Error(`composed block wrong:\n${body}`);
    // Round-trip: composed output must parse back to the same values.
    const parsed = parseBlockConfig(body);
    if (parsed.connector !== "claude" || parsed.layout !== "table") throw new Error("round-trip parse failed");
    if (JSON.stringify(parsed.dirs) !== JSON.stringify(["kangram"])) throw new Error("dirs round-trip failed");
    if (JSON.stringify(parsed.tags) !== JSON.stringify(["urgent", "ops"])) throw new Error("tags round-trip failed");
    // Defaults are omitted, comments survive.
    const minimal = composeVibedBlock({ layout: "cards", comment: "active filter: is:running" });
    if (minimal !== "# active filter: is:running") throw new Error(`minimal block wrong: ${minimal}`);
  });

  check("dir: is an alias for dirs: and merges with it (spec/016)", () => {
    // Both keys in one block: entries merge, deduped, `dirs` first; the
    // alias never survives as its own key.
    const merged = parseBlockConfig("dir: ~/a\ndirs:\n  - ~/b\n  - ~/a\nlayout: table");
    if (JSON.stringify(merged.dirs) !== JSON.stringify(["~/b", "~/a"])) throw new Error(`merge wrong: ${JSON.stringify(merged)}`);
    if ("dir" in merged) throw new Error("dir must fold into dirs, not survive as its own key");
    if (merged.layout !== "table") throw new Error("unrelated keys must survive the merge");
    // dir alone — as a scalar and in list form — takes the same values as dirs.
    if (JSON.stringify(parseBlockConfig("dir: ~/a").dirs) !== JSON.stringify(["~/a"])) throw new Error("scalar dir wrong");
    if (JSON.stringify(parseBlockConfig("dir:\n  - a\n  - b").dirs) !== JSON.stringify(["a", "b"])) throw new Error("list-form dir wrong");
    // JSON bodies get the same treatment.
    const json = parseBlockConfig('{"dir": "~/a", "dirs": ["~/b"], "layout": "table"}');
    if (JSON.stringify(json.dirs) !== JSON.stringify(["~/b", "~/a"]) || "dir" in json || json.layout !== "table") {
      throw new Error(`json alias wrong: ${JSON.stringify(json)}`);
    }
    // Blocks without either key are untouched: no `dirs` key appears.
    if ("dirs" in parseBlockConfig("layout: table")) throw new Error("dirs must stay absent without dir/dirs");
    if (JSON.stringify(parseBlockConfig("dirs:\n  - x").dirs) !== JSON.stringify(["x"])) throw new Error("plain dirs must be unchanged");
    // Copy-as-block emits the canonical key, so a dir-only block round-trips.
    const body = composeVibedBlock({ dirs: parseBlockConfig("dir: ~/a").dirs });
    if (!body.includes("dirs:\n  - ~/a") || /^dir:/m.test(body)) throw new Error(`canonical block wrong:\n${body}`);
    // A `dir:` entry counts like `dirs:` everywhere: it leaves pinned-widget
    // mode and feeds the config-level notices.
    const dash = new SessionsDashboard(plugin, makeEl("div"), parseBlockConfig("sessions:\n  - ses_1\ndir: ~/a"));
    if (dash.sessionsOnlyMode()) throw new Error("a dir: entry must leave widget mode like dirs: does");
    if (JSON.stringify(dash.rawDirEntries()) !== JSON.stringify(["~/a"])) throw new Error("raw entries must include dir:");
  });

  check("analyzeVibedLine classifies key, value, and list positions", () => {
    const keyPos = analyzeVibedLine("conn", 4);
    if (keyPos.kind !== "key" || keyPos.query !== "conn" || keyPos.start !== 0) throw new Error("key position wrong");
    const valuePos = analyzeVibedLine("connector: cla", 14);
    if (valuePos.kind !== "value" || valuePos.key !== "connector" || valuePos.query !== "cla") {
      throw new Error("value position wrong");
    }
    if (valuePos.start !== 11) throw new Error(`value replacement start wrong: ${valuePos.start}`);
    const emptyValue = analyzeVibedLine("connector: ", 11);
    if (emptyValue.kind !== "value" || emptyValue.query !== "") throw new Error("empty value position wrong");
    const listPos = analyzeVibedLine("  - ~/spa", 9);
    if (listPos.kind !== "list" || listPos.query !== "~/spa" || listPos.start !== 4) throw new Error("list position wrong");
    const midWord = analyzeVibedLine("layout: table", 11);
    if (midWord.kind !== "value" || midWord.query !== "tab") throw new Error("mid-word query wrong");
  });

  check("applyAgentReference is idempotent and non-destructive", () => {
    const section = "<!-- vibed:begin -->\nreference body\n<!-- vibed:end -->";
    const fresh = applyAgentReference("", section);
    if (!fresh.includes(section) || !fresh.endsWith("\n")) throw new Error("fresh file wrong");
    const appended = applyAgentReference("# My rules\n", section);
    if (!appended.startsWith("# My rules\n\n")) throw new Error("append must keep user content first");
    const updated = applyAgentReference(appended, "<!-- vibed:begin -->\nnew body\n<!-- vibed:end -->");
    if (updated.includes("reference body") || !updated.includes("new body")) throw new Error("marker replace failed");
    if (!updated.startsWith("# My rules\n\n")) throw new Error("update must not touch user content");
    if (!updated.includes("new body") || updated.includes("reference body")) throw new Error("re-apply must replace, not stack");
  });

  check("normalizeTagList accepts arrays and comma strings", () => {
    if (JSON.stringify(normalizeTagList(["a", "b", "a"])) !== JSON.stringify(["a", "b"])) throw new Error("array input wrong");
    if (JSON.stringify(normalizeTagList("a, b ,a")) !== JSON.stringify(["a", "b"])) throw new Error("string input wrong");
    if (normalizeTagList("").length) throw new Error("empty input must yield empty list");
  });

  check("composerCommandQuery detects a leading slash word only", () => {
    if (composerCommandQuery("/ini") !== "ini") throw new Error("slash word must extract");
    if (composerCommandQuery("/") !== "") throw new Error("bare slash is a valid empty query");
    if (composerCommandQuery("/init arg") !== null) throw new Error("space must close the command word");
    if (composerCommandQuery("/ini\nmore") !== null) throw new Error("newline must close the command word");
    if (composerCommandQuery("hi /ini") !== null) throw new Error("mid-text slash must not match");
    if (composerCommandQuery("") !== null || composerCommandQuery(null) !== null) throw new Error("empty input must be null");
  });

  check("filterCommands matches substrings case-insensitively", () => {
    const commands = [{ name: "init" }, { name: "review" }, { name: null }];
    if (filterCommands(commands, "in").length !== 1 || filterCommands(commands, "in")[0].name !== "init") {
      throw new Error("substring match wrong");
    }
    if (filterCommands(commands, "REV").length !== 1) throw new Error("case-insensitive match wrong");
    if (filterCommands(commands, "").length !== 2) throw new Error("empty query lists all named commands");
    if (filterCommands(null, "x").length) throw new Error("null list must be empty");
  });

  check("parseComposerCommand splits name and multi-line arguments", () => {
    const simple = parseComposerCommand("/init");
    if (!simple || simple.name !== "init" || simple.args !== "") throw new Error("bare command wrong");
    const withArgs = parseComposerCommand("/review branch main\nextra line");
    if (!withArgs || withArgs.name !== "review") throw new Error("name wrong");
    if (withArgs.args !== "branch main\nextra line") throw new Error(`args wrong: ${JSON.stringify(withArgs.args)}`);
    const multilineOnly = parseComposerCommand("/cmd\nline one\nline two");
    if (multilineOnly.args !== "line one\nline two") throw new Error("newline args wrong");
    if (parseComposerCommand("plain text") !== null) throw new Error("plain text must not parse");
    if (parseComposerCommand("/ spaced") !== null) throw new Error("empty name must not parse");
    if (parseComposerCommand("//x") === null || parseComposerCommand("//x").name !== "/x") {
      throw new Error("double slash is a (weird) name — must still parse deterministically");
    }
  });

  check("normalizeMcpList accepts wrapped arrays and status records", () => {
    const v1 = normalizeMcpList({
      location: { directory: "/x" },
      data: [
        { name: "zed", status: { status: "connected" } },
        { name: "abc", status: { status: "failed", error: "boom" } },
      ],
    });
    if (v1.length !== 2 || v1[0].name !== "abc") throw new Error("v1 shape or sort wrong");
    if (v1[0].status !== "failed" || v1[0].error !== "boom") throw new Error("v1 failure fields wrong");
    if (v1[1].status !== "connected" || v1[1].error !== "") throw new Error("v1 connected fields wrong");
    const record = normalizeMcpList({ data: { one: { status: "disabled" }, two: "needs_auth" } });
    if (record.length !== 2 || record[1].name !== "two" || record[1].status !== "needs_auth") {
      throw new Error("record shape wrong");
    }
    const bare = normalizeMcpList({ three: { status: "connected" } });
    if (bare.length !== 1 || bare[0].status !== "connected") throw new Error("unwrapped record must work");
    if (normalizeMcpList(null).length || normalizeMcpList({}).length) throw new Error("empty inputs must yield []");
  });

  check("normalizeMcpList keeps title/integrationID; statuses have labels (spec/017)", () => {
    const live = normalizeMcpList({
      data: [
        { name: "context7", status: { status: "connected" }, title: "Context7", integrationID: "mcp_abc" },
        { name: "zed", status: { status: "pending" } },
      ],
    });
    const context7 = live.find((server) => server.name === "context7");
    if (context7?.title !== "Context7" || context7.integrationID !== "mcp_abc") throw new Error("title/integrationID lost");
    const zed = live.find((server) => server.name === "zed");
    if (zed?.title !== "" || zed.integrationID !== "" || zed.status !== "pending") throw new Error("absent fields must be empty strings");
    if (mcpStatusMeta("pending").label !== "Connecting…" || mcpStatusMeta("pending").cls !== "pending") {
      throw new Error("pending status must have its own label and class");
    }
    if (mcpStatusMeta("needs_auth").cls !== "auth") throw new Error("existing labels must survive");
    const future = mcpStatusMeta("some_new_state");
    if (future.label !== "some_new_state" || future.cls !== "unknown") throw new Error("unknown statuses must fall back");
  });

  check("McpStatusHub fans events out by driver and location (spec/017)", () => {
    const hub = new McpStatusHub();
    const driverA = { connector: { id: "a" } };
    const driverB = { connector: { id: "b" } };
    const hits = [];
    const listen = (driver, directory, tag) =>
      hub.subscribe({ driver, directory, refresh: () => hits.push(tag) });
    const stopA = listen(driverA, "/proj", "a:/proj");
    listen(driverA, null, "a:any");
    listen(driverB, "/proj", "b:/proj");
    // Same driver, same directory (trailing slash and `..` normalize equal).
    hub.notify(driverA, { type: "mcp.status.changed", location: { directory: "/proj/" }, data: { server: "x" } });
    if (hits.join(",") !== "a:/proj,a:any") throw new Error(`same-driver match wrong: ${hits}`);
    // Same driver, other directory: only the directory-less listener fires.
    hits.length = 0;
    hub.notify(driverA, { location: { directory: "/elsewhere" }, data: { server: "x" } });
    if (hits.join(",") !== "a:any") throw new Error(`other directory must not reach /proj: ${hits}`);
    // Another connector's server never reaches this popup, whatever the location.
    hits.length = 0;
    hub.notify(driverB, { location: { directory: "/proj" } });
    if (hits.join(",") !== "b:/proj") throw new Error(`cross-driver leak: ${hits}`);
    // An event without a location reaches every listener of its driver.
    hits.length = 0;
    hub.notify(driverA, { data: { server: "x" } });
    if (hits.join(",") !== "a:/proj,a:any") throw new Error(`location-less event wrong: ${hits}`);
    // Unsubscribed listeners are gone; a throwing listener is reported and
    // does not block the listeners after it.
    stopA();
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    try {
      hub.subscribe({
        driver: driverA,
        directory: "/proj",
        refresh: () => {
          throw new Error("boom");
        },
      });
      listen(driverA, "/proj", "after-throw");
      hits.length = 0;
      hub.notify(driverA, { location: { directory: "/proj/../proj" } });
      if (hits.join(",") !== "a:any,after-throw") throw new Error(`after unsubscribe wrong: ${hits}`);
      if (!errors.length) throw new Error("a throwing listener must be reported");
    } finally {
      console.error = originalError;
    }
    hub.clear();
    hits.length = 0;
    hub.notify(driverA, {});
    if (hits.length) throw new Error("clear() must drop every listener");
    if (mcpStatusEventMatches({ location: { directory: "/a" } }, "/b") || !mcpStatusEventMatches({}, "/b")) {
      throw new Error("match helper wrong");
    }
  });

  check("normalizeCommandList and normalizeSkillList normalize wraps", () => {
    const wrapped = normalizeCommandList({ data: [{ name: "init", description: "setup" }, { name: "review" }, {}] });
    if (wrapped.length !== 2 || wrapped[0].name !== "init" || wrapped[0].description !== "setup") {
      throw new Error("command wrap wrong");
    }
    if (wrapped[1].description !== "") throw new Error("missing description must default to empty");
    const bare = normalizeCommandList([{ name: "x" }]);
    if (bare.length !== 1 || bare[0].name !== "x") throw new Error("bare array must work");
    const skills = normalizeSkillList({ data: [{ id: "b" }, { id: "a", description: "does things" }, { }] });
    if (skills.length !== 2 || skills[0].name !== "a" || skills[0].description !== "does things") {
      throw new Error("skill normalization wrong");
    }
  });

  check("normalizeInboxItem and inboxMessageFrom shape pending inbox items", () => {
    const user = normalizeInboxItem({
      id: "msg_1",
      type: "user",
      payload: { text: "fix the login bug", files: [{ name: "auth.ts" }] },
      delivery: "queue",
      time: { created: 1760000000000 },
    });
    if (!user || user.delivery !== "queue" || user.text !== "fix the login bug") {
      throw new Error("user item wrong");
    }
    if (!Array.isArray(user.files) || user.files[0].name !== "auth.ts") throw new Error("files must pass through");
    const message = inboxMessageFrom(user);
    if (message.id !== "msg_1" || message.type !== "user" || message.time.created !== 1760000000000) {
      throw new Error("user projection wrong");
    }
    // Steer is the default delivery; missing time falls back to now.
    const steer = normalizeInboxItem({ id: "msg_2", type: "user", payload: { text: "hi" } });
    if (steer.delivery !== "steer" || !Number.isFinite(steer.created)) throw new Error("defaults wrong");
    // Control items keep type + label text and project to note messages.
    const compaction = normalizeInboxItem({ id: "msg_3", type: "compaction", payload: {}, delivery: "steer" });
    if (compaction.text !== "" || compaction.delivery !== "steer") throw new Error("compaction wrong");
    const note = inboxMessageFrom(compaction);
    if (note.type !== "compaction" || "files" in note) throw new Error("note projection wrong");
    const synthetic = normalizeInboxItem({
      id: "msg_4",
      type: "synthetic",
      payload: { description: "summarize", text: "irrelevant" },
    });
    if (synthetic.text !== "summarize") throw new Error("synthetic must prefer description");
    // Junk and unknown types are rejected, never crash.
    if (normalizeInboxItem(null) || normalizeInboxItem({}) || normalizeInboxItem({ id: "x", type: "weird", payload: {} })) {
      throw new Error("invalid input must yield null");
    }
  });

  await check("OpenCodeClient reaches the MCP App endpoints, unwraps data, probes the prefix (spec/019)", async () => {
    const http = require("http");
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
        const reply = (status, payload) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(payload === undefined ? "" : JSON.stringify(payload));
        };
        if (req.url === "/api/info") return reply(200, { version: "test" });
        const route = /^\/api\/(?:experimental\/)?mcp\/([^/]+)\/app\/(resource|call)(\?.*)?$/.exec(req.url);
        if (!route) return reply(404);
        const [, serverName, action, query = ""] = route;
        const experimental = req.url.startsWith("/api/experimental/");
        if (serverName === "old") return experimental ? reply(404) : reply(200, { data: { legacy: true, query } }); // moved route
        if (serverName === "declined") return reply(403, { _tag: "ForbiddenError", message: "The user declined the request" });
        if (serverName === "off") return reply(403, { _tag: "ForbiddenError", message: "MCP Apps are not enabled" });
        if (serverName === "ghost") return reply(404, { _tag: "NotFoundError", message: 'MCP server "ghost" is not available' });
        if (action === "resource") return reply(200, { location: { directory: "/proj" }, data: { server: serverName, uri: "ui://x", contents: [{ type: "text", uri: "ui://x", text: "<p>x</p>" }] } });
        return reply(200, { location: {}, data: { isError: false, content: [{ type: "text", text: `${serverName}:${seen.at(-1).body.name}` }], structuredContent: { ok: 1 } } });
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const client = () => new OpenCodeClient({ id: "c", kind: "opencode2", config: { apiBaseUrl: baseUrl, apiPassword: "" } });
    try {
      const api = client();
      const resource = await api.mcpAppResource("charts", "ui://charts/chart", "ses_1", "/proj");
      if (resource.server !== "charts" || resource.contents[0].text !== "<p>x</p>") throw new Error(`resource: ${JSON.stringify(resource)}`);
      const call = seen.at(-1);
      if (call.method !== "POST" || call.url !== "/api/experimental/mcp/charts/app/resource?location%5Bdirectory%5D=%2Fproj") throw new Error(`resource request: ${call.url}`);
      if (call.body.sessionID !== "ses_1" || call.body.uri !== "ui://charts/chart") throw new Error(`resource body: ${JSON.stringify(call.body)}`);
      const result = await api.mcpAppCall("charts", "refresh", { range: "week" }, "ses_1", "");
      if (result.structuredContent.ok !== 1 || result.content[0].text !== "charts:refresh") throw new Error(`call: ${JSON.stringify(result)}`);
      if (seen.at(-1).url !== "/api/experimental/mcp/charts/app/call") throw new Error("no directory → no location query");
      if (seen.at(-1).body.arguments.range !== "week" || seen.at(-1).body.sessionID !== "ses_1") throw new Error(`call body: ${JSON.stringify(seen.at(-1).body)}`);
      // The prefix is remembered after the first success.
      if (api.mcpAppPrefix !== "/api/experimental/") throw new Error("prefix not cached");
      // A moved route: a bodiless 404 on the experimental path falls through
      // to /api/, which is then remembered.
      const moved = client();
      const legacy = await moved.mcpAppCall("old", "t");
      if (legacy.legacy !== true || moved.mcpAppPrefix !== "/api/") throw new Error(`fallback: ${JSON.stringify(legacy)} ${moved.mcpAppPrefix}`);
      if (seen.at(-1).body.arguments === undefined) throw new Error("missing arguments must be sent as {}");
      // The server's own 404 (unknown MCP server) carries a message and is
      // the answer — no fall-through to the other prefix.
      seen.length = 0;
      const ghost = client();
      let ghostError = null;
      try {
        await ghost.mcpAppResource("ghost", "ui://x", "ses_1");
      } catch (error) {
        ghostError = error;
      }
      const appRequests = seen.filter((entry) => /\/app\//.test(entry.url));
      if (!ghostError || ghostError.status !== 404 || appRequests.length !== 1) throw new Error(`server 404: ${appRequests.length} app requests`);
      if (mcpAppErrorText(ghostError) !== 'MCP server "ghost" is not available') throw new Error(`ghost text: ${mcpAppErrorText(ghostError)}`);
      // A refusal keeps the server's words; the flag-off case says what to do.
      let declined = null;
      try {
        await api.mcpAppCall("declined", "refresh", {}, "ses_1");
      } catch (error) {
        declined = error;
      }
      if (!declined || declined.status !== 403 || mcpAppErrorText(declined) !== "The user declined the request") throw new Error(`declined: ${declined && mcpAppErrorText(declined)}`);
      let off = null;
      try {
        await api.mcpAppResource("off", "ui://x", "ses_1");
      } catch (error) {
        off = error;
      }
      if (!/experimental\.mcp_apps/.test(mcpAppErrorText(off))) throw new Error(`flag-off text: ${mcpAppErrorText(off)}`);
      // Long leash and argument normalization (a permission reply may take
      // minutes): observed through the transport call.
      const probed = client();
      let options = null;
      probed.request = async (pathname, opts) => {
        options = { pathname, ...opts };
        return { data: { isError: false, content: [] } };
      };
      await probed.mcpAppCall("charts", "t", "not an object", "ses_1");
      if (options.timeoutMs !== 10 * 60 * 1000) throw new Error(`timeout: ${options.timeoutMs}`);
      if (JSON.stringify(options.body.arguments) !== "{}" || options.method !== "POST") throw new Error(`body: ${JSON.stringify(options.body)}`);
    } finally {
      server.close();
    }
  });

  check("mcpAppsFromTool normalizes own, Code Mode and live shapes (spec/019)", () => {
    const own = mcpAppsFromTool(
      "charts_chart",
      { mcpApp: { server: "charts", resourceUri: "ui://charts/chart", content: [{ type: "text", text: "chart" }], structuredContent: { points: [1, 2] }, meta: { rendered: "chart" } } },
      { range: "week" },
    );
    if (own.length !== 1 || own[0].server !== "charts" || own[0].resourceUri !== "ui://charts/chart") throw new Error(`own: ${JSON.stringify(own)}`);
    if (!deepEqual(own[0].input, { range: "week" })) throw new Error("input lost");
    if (!deepEqual(own[0].result, { content: [{ type: "text", text: "chart" }], structuredContent: { points: [1, 2] }, _meta: { rendered: "chart" } })) {
      throw new Error(`result: ${JSON.stringify(own[0].result)}`);
    }
    // A Code Mode script: one view per tool it called, input from the row.
    const script = mcpAppsFromTool("execute", {
      toolCalls: [
        { input: { note: "a" }, metadata: { mcpApp: { server: "charts", resourceUri: "ui://charts/chart", content: [] } } },
        { input: { other: 1 }, metadata: { files: [] } },
        { metadata: { mcpApp: { server: "charts", resourceUri: "ui://charts/chart" } } }, // no content
        "junk",
      ],
    });
    if (script.length !== 1 || script[0].input.note !== "a") throw new Error(`script: ${JSON.stringify(script)}`);
    if (!deepEqual(mcpAppsFromTool("execute", { toolCalls: [] }), []) || !deepEqual(mcpAppsFromTool("execute", "x"), [])) throw new Error("empty script");
    // No view, junk, and a view without its result yield nothing.
    for (const bad of [mcpAppsFromTool("t", null), mcpAppsFromTool("t", {}), mcpAppsFromTool("t", { mcpApp: "x" }), mcpAppsFromTool("t", { mcpApp: { server: "s", resourceUri: "ui://x" } }), mcpAppsFromTool("t", { mcpApp: { server: 1, resourceUri: "ui://x", content: [] } })]) {
      if (!deepEqual(bad, [])) throw new Error(`must be empty: ${JSON.stringify(bad)}`);
    }
    // The live event's input is whatever the earlier events left; a
    // non-object becomes an empty input.
    const live = mcpAppsFromTool("charts_chart", { mcpApp: { server: "charts", resourceUri: "ui://charts/chart", content: [] } }, "");
    if (!deepEqual(live[0].input, {})) throw new Error("non-object input");
    if ("_meta" in live[0].result || "structuredContent" in live[0].result) throw new Error("absent fields must stay absent");
  });

  check("mcpAppDocument and mcpAppPolicy build the view's document and policy (spec/019)", () => {
    const contents = [
      { type: "text", uri: "ui://other", mimeType: "text/html;profile=mcp-app", text: "<p>other</p>" },
      {
        type: "text",
        uri: "ui://charts/chart",
        mimeType: "text/html;profile=mcp-app",
        text: "<!doctype html><p>chart</p>",
        _meta: {
          ui: {
            csp: {
              connectDomains: ["https://api.example.com", "javascript:alert(1)", "https://*.cdn.example.com", "https://a.example.com;default-src *", "https://x.com/path?q=1"],
              resourceDomains: ["https://cdn.jsdelivr.net 'unsafe-inline'; default-src *", 42],
              frameDomains: ["https://player.vimeo.com"],
              baseUriDomains: [],
            },
            prefersBorder: false,
          },
        },
      },
    ];
    const doc = mcpAppDocument(contents, "ui://charts/chart");
    if (!doc || doc.html !== "<!doctype html><p>chart</p>" || doc.border !== false) throw new Error(`doc: ${JSON.stringify(doc)}`);
    // Only well-formed origins survive; anything that could break out of
    // its directive is dropped.
    if (doc.csp.connectDomains.join("|") !== "https://api.example.com|https://*.cdn.example.com") throw new Error(`connect: ${doc.csp.connectDomains}`);
    if (doc.csp.resourceDomains.length || doc.csp.baseUriDomains.length) throw new Error(`dropped: ${JSON.stringify(doc.csp)}`);
    if (doc.csp.frameDomains.join() !== "https://player.vimeo.com") throw new Error("frame domains");
    const policy = mcpAppPolicy(doc.csp);
    for (const expected of [
      "default-src 'none'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:;",
      "connect-src https://api.example.com https://*.cdn.example.com;",
      "frame-src https://player.vimeo.com;",
      "base-uri 'self'",
      "object-src 'none'",
      "form-action 'none'",
    ]) {
      if (!policy.includes(expected)) throw new Error(`policy lacks ${expected}: ${policy}`);
    }
    // No declarations: the network and nested frames stay closed.
    const closed = mcpAppPolicy(null);
    if (!closed.includes("connect-src 'none';") || !closed.includes("frame-src 'none';") || !closed.includes("base-uri 'self'")) throw new Error(`closed: ${closed}`);
    const rich = mcpAppPolicy({ resourceDomains: ["https://cdn.example.com"] });
    if (!rich.includes("style-src 'self' 'unsafe-inline' blob: data: https://cdn.example.com;")) throw new Error(`rich: ${rich}`);
    const source = mcpAppSourceDoc(doc);
    if (!source.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">`) || !source.endsWith("<p>chart</p>")) {
      throw new Error(`source doc: ${source.slice(0, 120)}`);
    }
    // A blob view, the default border, the first part when the uri does not
    // match, and the gates.
    const blob = mcpAppDocument([{ type: "blob", uri: "ui://b", blob: Buffer.from("<b>x</b>").toString("base64"), mimeType: "text/html;profile=mcp-app" }], "ui://b");
    if (blob.html !== "<b>x</b>" || blob.border !== true) throw new Error("blob view");
    if (mcpAppDocument(contents, "ui://nowhere").html !== "<p>other</p>") throw new Error("first part");
    if (mcpAppDocument([{ type: "text", uri: "ui://d", mimeType: "text/plain", text: "doc" }], "ui://d")) throw new Error("non-HTML passes");
    for (const empty of [null, [], "x", [{ type: "text", uri: "ui://e", text: "  " }], [{ type: "blob", uri: "ui://e", blob: "" }]]) {
      if (mcpAppDocument(empty, "ui://e") !== null) throw new Error(`empty passes: ${JSON.stringify(empty)}`);
    }
  });

  check("mcpAppLink accepts web and mail links only (spec/019)", () => {
    if (mcpAppLink("https://a.example/x?y=1#z") !== "https://a.example/x?y=1#z") throw new Error("https");
    if (mcpAppLink("  HTTP://A.example  ") !== "http://a.example/") throw new Error(`normalized: ${mcpAppLink("  HTTP://A.example  ")}`);
    if (mcpAppLink("mailto:a@b.example") !== "mailto:a@b.example") throw new Error("mailto");
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "obsidian://open", "app://local/x", "  ", "", null, undefined, 42, "https:/"]) {
      if (mcpAppLink(bad) !== "") throw new Error(`accepted: ${String(bad)}`);
    }
  });

  await check("McpAppBridge answers a view the way the MCP Apps host is asked to (spec/019)", async () => {
    const posted = [];
    const calls = [];
    const opened = [];
    const heights = [];
    let active = false;
    const csp = { connectDomains: ["https://api.example.com"], resourceDomains: [], frameDomains: [], baseUriDomains: [] };
    const bridge = new McpAppBridge({
      csp,
      toolInput: { range: "week" },
      toolResult: { content: [{ type: "text", text: "chart" }], structuredContent: { points: [1] } },
      host: { version: "9.9.9", context: () => ({ theme: "dark", locale: "en" }) },
      call: async (name, args) => {
        calls.push([name, args]);
        if (name === "declined") {
          const error = new Error("403 — {}");
          error.status = 403;
          error.body = JSON.stringify({ _tag: "ForbiddenError", message: "The user declined the request" });
          throw error;
        }
        return { isError: name === "boom", content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }] };
      },
      read: async (uri) => [{ type: "text", uri, text: "hi" }, { type: "blob", uri, blob: "aGk=" }],
      openLink: (url) => opened.push(url),
      userActive: () => active,
      resize: (height) => heights.push(height),
      post: (message) => posted.push(message),
    });
    const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
    await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    if (posted.length !== 2) throw new Error(`initialized before the handshake sent ${posted.length}`);
    await bridge.receive(rpc(1, "ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "x", version: "1" }, appCapabilities: {} }));
    const init = posted.at(-1);
    if (init.id !== 1 || init.result.protocolVersion !== "2026-01-26") throw new Error(`initialize: ${JSON.stringify(init)}`);
    if (!deepEqual(init.result.hostInfo, { name: "vibed", version: "9.9.9" })) throw new Error("hostInfo");
    if (!deepEqual(init.result.hostCapabilities.sandbox, { csp, permissions: {} })) throw new Error(`sandbox: ${JSON.stringify(init.result.hostCapabilities.sandbox)}`);
    for (const key of ["openLinks", "serverTools", "serverResources", "logging"]) {
      if (!deepEqual(init.result.hostCapabilities[key], {})) throw new Error(`capability ${key}`);
    }
    if (!deepEqual(init.result.hostContext, { theme: "dark", locale: "en" })) throw new Error("hostContext");
    await bridge.receive(rpc(2, "ui/initialize", { protocolVersion: "1999-01-01" }));
    if (posted.at(-1).result.protocolVersion !== "2026-01-26") throw new Error("unknown version must fall back");
    // Re-initializing (a reloaded frame) re-sends the call's data.
    await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    const sent = posted.slice(-2);
    if (sent[0].method !== "ui/notifications/tool-input" || !deepEqual(sent[0].params, { arguments: { range: "week" } })) throw new Error(`tool-input: ${JSON.stringify(sent[0])}`);
    if (sent[1].method !== "ui/notifications/tool-result" || !deepEqual(sent[1].params.content, [{ type: "text", text: "chart" }]) || sent[1].params.structuredContent.points[0] !== 1) {
      throw new Error(`tool-result: ${JSON.stringify(sent[1])}`);
    }
    // Tool calls reach the view's server; a failed tool is a result, not an
    // error; a refusal is an error with the server's words.
    await bridge.receive(rpc(3, "tools/call", { name: "refresh", arguments: { range: "month" } }));
    if (!deepEqual(calls.at(-1), ["refresh", { range: "month" }]) || posted.at(-1).result.content[0].text !== 'refresh:{"range":"month"}') throw new Error(`call: ${JSON.stringify(posted.at(-1))}`);
    await bridge.receive(rpc(4, "tools/call", { name: "boom", arguments: "junk" }));
    if (calls.at(-1)[1] === undefined || posted.at(-1).result.isError !== true || posted.at(-1).error) throw new Error(`failed tool: ${JSON.stringify(posted.at(-1))}`);
    await bridge.receive(rpc(5, "tools/call", { name: "declined" }));
    if (posted.at(-1).error.code !== -32000 || posted.at(-1).error.message !== "The user declined the request") throw new Error(`declined: ${JSON.stringify(posted.at(-1))}`);
    await bridge.receive(rpc(6, "tools/call", { arguments: {} }));
    if (posted.at(-1).error.code !== -32602) throw new Error("nameless call");
    await bridge.receive(rpc(7, "resources/read", { uri: "docs://readme" }));
    if (!deepEqual(posted.at(-1).result, { contents: [{ uri: "docs://readme", text: "hi" }, { uri: "docs://readme", blob: "aGk=" }] })) throw new Error(`read: ${JSON.stringify(posted.at(-1))}`);
    await bridge.receive(rpc(8, "resources/read", {}));
    if (posted.at(-1).error.code !== -32602) throw new Error("uri-less read");
    // Links: only web ones, only right after the user touched the view.
    await bridge.receive(rpc(9, "ui/open-link", { url: "https://a.example/" }));
    if (posted.at(-1).error.code !== -32000 || opened.length) throw new Error("a link without a click must be refused");
    active = true;
    await bridge.receive(rpc(10, "ui/open-link", { url: "https://a.example/" }));
    if (!deepEqual(posted.at(-1).result, {}) || opened.join() !== "https://a.example/") throw new Error(`open link: ${JSON.stringify(posted.at(-1))}`);
    await bridge.receive(rpc(11, "ui/open-link", { url: "javascript:alert(1)" }));
    if (posted.at(-1).error.code !== -32602 || opened.length !== 1) throw new Error("javascript: link");
    await bridge.receive(rpc(12, "ui/request-display-mode", { mode: "fullscreen" }));
    if (!deepEqual(posted.at(-1).result, { mode: "inline" })) throw new Error("display mode");
    await bridge.receive(rpc(13, "ping"));
    if (!deepEqual(posted.at(-1).result, {})) throw new Error("ping");
    // Nothing a view says reaches the model; unknown methods say so.
    for (const [id, method] of [[14, "ui/message"], [15, "ui/update-model-context"]]) {
      await bridge.receive(rpc(id, method, { role: "user", content: { type: "text", text: "pwned" } }));
      if (posted.at(-1).error.code !== -32000 || !/does not accept/.test(posted.at(-1).error.message)) throw new Error(`${method}: ${JSON.stringify(posted.at(-1))}`);
    }
    await bridge.receive(rpc(16, "tools/list"));
    if (posted.at(-1).error.code !== -32601 || !/Method not found: tools\/list/.test(posted.at(-1).error.message)) throw new Error("unknown method");
    // Sizing: reported height, rounded up and capped.
    await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: 300, height: 250.1 } });
    await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: 300, height: 5000 } });
    for (const height of [-1, 0, "x", null, undefined]) {
      await bridge.receive({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } });
    }
    if (heights.join(",") !== `251,${MCP_APP_MAX_HEIGHT}`) throw new Error(`heights: ${heights}`);
    // Garbage, other protocol versions and replies to our own requests are
    // ignored.
    const count = posted.length;
    for (const junk of ["x", null, undefined, { jsonrpc: "1.0", method: "ping", id: 1 }, { jsonrpc: "2.0", id: 99, result: {} }, { jsonrpc: "2.0", id: 98, error: { code: 1 } }]) {
      await bridge.receive(junk);
    }
    if (posted.length !== count) throw new Error("garbage must not be answered");
    // Theme changes and teardown go out; after teardown nothing does.
    bridge.themeChanged();
    if (posted.at(-1).method !== "ui/notifications/host-context-changed" || !deepEqual(posted.at(-1).params, { theme: "dark", locale: "en" })) throw new Error(`theme: ${JSON.stringify(posted.at(-1))}`);
    bridge.teardown("view closed");
    if (posted.at(-1).method !== "ui/resource-teardown" || posted.at(-1).params.reason !== "view closed" || typeof posted.at(-1).id !== "string") throw new Error(`teardown: ${JSON.stringify(posted.at(-1))}`);
    await bridge.receive(rpc(17, "ping"));
    bridge.themeChanged();
    bridge.teardown("again");
    if (posted.length !== count + 2) throw new Error("a torn-down bridge must stay silent");
  });

  check("mcpAppPartKept keeps a live view across the after-turn reconcile (spec/019 §E)", () => {
    const live = { mcpApp: { server: "charts", resourceUri: "ui://charts/chart", content: [{ type: "text", text: "chart" }], structuredContent: { points: [1, 2] }, meta: { rendered: "chart" } } };
    const part = { kind: "tool", name: "charts_chart", apps: mcpAppsFromTool("charts_chart", live, { range: "week" }) };
    // The stored call describes the same view, keys in another order.
    const stored = { type: "tool", name: "charts_chart", state: { status: "completed", input: { range: "week" }, metadata: { mcpApp: { meta: { rendered: "chart" }, structuredContent: { points: [1, 2] }, content: [{ type: "text", text: "chart" }], resourceUri: "ui://charts/chart", server: "charts" } } } };
    if (mcpAppPartKept(part, stored) !== true) throw new Error("the same view must be kept");
    if (mcpAppPartKept(part, { ...stored, state: { ...stored.state, metadata: { mcpApp: { ...stored.state.metadata.mcpApp, structuredContent: { points: [3] } } } } })) throw new Error("a changed result must replace the part");
    if (mcpAppPartKept(part, { ...stored, state: { ...stored.state, input: { range: "month" } } })) throw new Error("a changed input must replace the part");
    // A Code Mode script's views compare the same way.
    const scriptMeta = { toolCalls: [{ input: { note: "a" }, metadata: live }] };
    const scriptPart = { kind: "tool", name: "execute", apps: mcpAppsFromTool("execute", scriptMeta) };
    const storedScript = { type: "tool", state: { metadata: scriptMeta } };
    if (scriptPart.apps.length !== 1 || mcpAppPartKept(scriptPart, storedScript) !== true) {
      throw new Error("script views");
    }
    if (mcpAppPartKept(scriptPart, { type: "tool", state: { metadata: { toolCalls: [] } } })) throw new Error("a script without its calls' views must replace the part");
    // A part without views stays when its item did not change.
    const text = { kind: "text", renderedFrom: { type: "text", text: "a" } };
    if (mcpAppPartKept(text, { type: "text", text: "a" }) !== true) throw new Error("unchanged text");
    if (mcpAppPartKept(text, { type: "text", text: "b" })) throw new Error("changed text");
    if (mcpAppPartKept({ kind: "text" }, { type: "text", text: "a" }) || mcpAppPartKept({ kind: "tool", apps: [] }, stored) || mcpAppPartKept(null, stored)) {
      throw new Error("parts with nothing to compare are replaced");
    }
    // Keys and the live check used by the in-place patch.
    if (contentPartKey({ type: "text" }, 3) !== "text:3" || contentPartKey({ type: "reasoning" }, 4) !== "reasoning:4") throw new Error("keys");
    if (contentPartKey({ type: "tool", id: "call_1" }, 0) !== "tool:call_1" || contentPartKey({ type: "tool" }, 2) !== "tool:idx:2") throw new Error("tool keys");
    if (isRenderablePart({ type: "snapshot" }) || isRenderablePart(null) || !isRenderablePart({ type: "tool" })) throw new Error("renderable");
    if (hasLiveMcpApps({ querySelector: () => null }) || !hasLiveMcpApps({ querySelector: (selector) => (/is-live/.test(selector) ? {} : null) }) || hasLiveMcpApps({})) {
      throw new Error("live check");
    }
    // Error texts: the server's words, or how to act.
    if (mcpAppErrorText({ status: 404, body: "", message: "404" }) !== "This OpenCode server has no MCP App endpoints (v2.5 or newer)") throw new Error("route miss text");
    if (mcpAppErrorText(new Error("boom")) !== "boom" || mcpAppErrorText(null) !== "Request failed") throw new Error("plain errors");
    if (mcpAppErrorText({ message: '500 — {"message":"MCP server \\"charts\\" is not available"}' }) !== 'MCP server "charts" is not available') throw new Error("message-only body");
    if (MCP_APP_INITIAL_HEIGHT !== 160 || MCP_APP_MAX_HEIGHT !== 600) throw new Error("box constants");
  });

  await check("a view's own permission ask does not leave the session 'running' (spec/019)", async () => {
    // An MCP App's tools/call asks like the model's would, but no agent
    // loop is running: the server emits permission.asked + replied and
    // nothing else. The badge must settle, not wait for an execution end
    // that never comes.
    let changes = 0;
    const driver = new OpenCode2Driver({ emitChange: () => (changes += 1) }, { id: "c", kind: "opencode2", name: "opencode", config: {} });
    driver.stream.connected = true; // badges read live state only while connected
    const stub = ({ active = [], asks = [], forms = [], failActive = false, failPermissions = false } = {}) => {
      driver.client.activeSessions = async () => {
        if (failActive) throw new Error("down");
        return { data: Object.fromEntries(active.map((id) => [id, { type: "running" }])) };
      };
      driver.client.sessionPermissions = async () => {
        if (failPermissions) throw new Error("down");
        return { data: asks };
      };
      driver.client.sessionForms = async () => ({ data: forms });
    };
    // applyLiveEvent fires the settle without awaiting it — let it land.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
    const state = (id) => driver.getLiveState(id).status;
    const expect = (id, wanted, what) => {
      if (state(id) !== wanted) throw new Error(`${what}: expected ${wanted}, got ${state(id)}`);
    };

    // The view's Refresh on an idle session.
    stub({ asks: [] });
    driver.applyLiveEvent("permission.asked", "ses_view");
    expect("ses_view", "waiting", "the view's ask must show as waiting");
    const before = changes;
    driver.applyLiveEvent("permission.replied", "ses_view");
    await settle();
    expect("ses_view", "idle", "a view's reply must settle idle");
    if (changes <= before) throw new Error("the settle must refresh the lists");

    // The model's own ask inside a turn resumes the loop, as before.
    driver.applyLiveEvent("session.execution.started", "ses_turn");
    driver.applyLiveEvent("permission.asked", "ses_turn");
    driver.applyLiveEvent("permission.replied", "ses_turn");
    expect("ses_turn", "running", "a reply inside a turn must read running");
    driver.applyLiveEvent("session.execution.succeeded", "ses_turn");
    expect("ses_turn", "idle", "the turn ended");
    // After the turn a view's call on the same session settles idle again.
    driver.applyLiveEvent("permission.asked", "ses_turn");
    driver.applyLiveEvent("permission.replied", "ses_turn");
    await settle();
    expect("ses_turn", "idle", "a view's reply after the turn must settle idle");

    // Another ask still pending keeps it waiting; a pending question keeps
    // it a question.
    stub({ asks: [{ id: "per_2" }] });
    driver.applyLiveEvent("permission.asked", "ses_two");
    driver.applyLiveEvent("permission.replied", "ses_two");
    await settle();
    expect("ses_two", "waiting", "a second pending ask");
    stub({ asks: [], forms: [{ id: "form_1" }] });
    driver.applyLiveEvent("permission.asked", "ses_q");
    driver.applyLiveEvent("permission.replied", "ses_q");
    await settle();
    expect("ses_q", "question", "a pending question");

    // A turn whose start vibed missed (mid-turn connect): the server still
    // reports the session active, so the reply reads as the loop resuming.
    stub({ active: ["ses_mid"] });
    driver.applyLiveEvent("permission.asked", "ses_mid");
    driver.applyLiveEvent("permission.replied", "ses_mid");
    await settle();
    expect("ses_mid", "running", "a reply inside a missed turn");
    driver.applyLiveEvent("session.execution.succeeded", "ses_mid");
    expect("ses_mid", "idle", "the missed turn ended");

    // Server unreachable: nothing is guessed.
    stub({ failActive: true });
    driver.applyLiveEvent("permission.asked", "ses_down");
    driver.applyLiveEvent("permission.replied", "ses_down");
    await settle();
    expect("ses_down", "waiting", "an unreachable server keeps the last state");
    stub({ failPermissions: true });
    driver.applyLiveEvent("permission.asked", "ses_down2");
    driver.applyLiveEvent("permission.replied", "ses_down2");
    await settle();
    expect("ses_down2", "waiting", "an unanswered permissions probe keeps the last state");

    // Reconnect seeds what is executing from the server.
    stub({ active: ["ses_sync"] });
    await driver.syncActiveSessions();
    expect("ses_sync", "running", "an active session reads running after sync");
    driver.applyLiveEvent("permission.asked", "ses_sync");
    driver.applyLiveEvent("permission.replied", "ses_sync");
    expect("ses_sync", "running", "a reply inside a synced turn");
    stub({ active: [] });
    await driver.syncActiveSessions();
    expect("ses_sync", "idle", "sync demotes a finished session");
    driver.dispose();
  });

  // ----- state badges say how long (spec/022) --------------------------------

  const MINUTE = 60 * 1000;
  const T0 = 1_700_000_000_000;
  const localDate = (ms) => new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  // Runs `fn` with the wall clock pinned, so a duration can advance between
  // two calls without waiting for it.
  const at = (now, fn) => {
    const real = Date.now;
    Date.now = () => now;
    try {
      return fn();
    } finally {
      Date.now = real;
    }
  };

  check("formatDuration: the largest unit that fits, weeks keep their days (spec/022)", () => {
    const s = 1000, m = 60 * s, h = 60 * m, d = 24 * h, w = 7 * d;
    const cases = [
      [0, "0s"], [999, "0s"], [44 * s, "44s"], [59 * s, "59s"], [59.9 * s, "59s"],
      [60 * s, "1m"], [59 * m, "59m"], [60 * m, "1h"], [23 * h, "23h"], [23.9 * h, "23h"],
      [24 * h, "1d"], [6 * d, "6d"], [7 * d, "1w"], [8 * d, "1w1d"], [9 * d, "1w2d"],
      [13 * d, "1w6d"], [14 * d, "2w"], [30 * d, "4w2d"],
      // Not a positive span — never a negative or NaN label.
      [-5 * m, "0s"], [NaN, "0s"], [undefined, "0s"], ["120000", "2m"],
    ];
    for (const [ms, want] of cases) {
      const got = formatDuration(ms);
      if (got !== want) throw new Error(`${ms} → ${got}, expected ${want}`);
    }
  });

  check("stateSinceMs: each state counts from its own stamp (spec/022)", () => {
    const expectSince = (row, want, what) => {
      const got = stateSinceMs(row);
      if (got !== want) throw new Error(`${what}: ${got}, expected ${want}`);
    };
    const base = { time_busy: T0 + 10 * MINUTE, time_idle: T0, time_updated: T0 + 5 * MINUTE };
    // Running: the turn's start. Blocked: the same open turn.
    expectSince({ ...base, state: "running" }, base.time_busy, "running");
    expectSince({ ...base, state: "waiting" }, base.time_busy, "waiting");
    expectSince({ ...base, state: "question" }, base.time_busy, "question");
    // Idle and the terminal states: the last turn's end.
    for (const state of ["idle", "interrupted", "error"]) expectSince({ ...base, state }, T0, state);
    // Never ran, or no execution stamps at all (older server, file
    // backends): the last activity.
    expectSince({ state: "idle", time_updated: T0 + 5 * MINUTE }, T0 + 5 * MINUTE, "never ran");
    expectSince({ state: "running", time_updated: T0 + 5 * MINUTE }, T0 + 5 * MINUTE, "no execution stamps");
    // An idle row whose only stamp is an uncleared `busy` knows nothing.
    expectSince({ state: "idle", time_busy: T0 + 10 * MINUTE }, 0, "idle with only a stale busy");
    // A `busy` older than `idle` was never cleared (the server died
    // mid-turn): that "Running" is read off message times.
    expectSince({ ...base, state: "running", time_idle: T0 + 20 * MINUTE }, base.time_updated, "stale busy");
    // Suspended / archived: their own moments, else the turn's end.
    expectSince({ ...base, state: "suspended", time_suspended: T0 + 30 * MINUTE }, T0 + 30 * MINUTE, "suspended");
    expectSince({ ...base, state: "archived" }, T0, "archived without its stamp");
    expectSince({ ...base, state: "archived", time_archived: T0 + 40 * MINUTE }, T0 + 40 * MINUTE, "archived");
    // Delegating: the oldest turn still open among the children.
    const children = [
      { state: "running", time_busy: T0 + 30 * MINUTE },
      { state: "running", time_busy: T0 + 20 * MINUTE },
      { state: "waiting", time_busy: T0 + 25 * MINUTE },
      { state: "idle", time_idle: T0 + 50 * MINUTE }, // finished — not an open turn
      { state: "running" }, // no stamp — unknowable
    ];
    expectSince({ ...base, state: "delegating", subsessions: children }, T0 + 20 * MINUTE, "delegating");
    // …only the blocked ones when asked (the "Subagent needs …" states).
    const blocked = oldestActiveSince(children, new Set(["waiting", "question"]));
    if (blocked !== T0 + 25 * MINUTE) throw new Error(`blocked children: ${blocked}`);
    // No children with stamps (the chat header): the parent's own newest stamp.
    expectSince({ ...base, state: "delegating" }, base.time_busy, "delegating, no children");
    expectSince({ ...base, state: "delegating", subsessions: [{ state: "idle" }] }, base.time_busy, "delegating, children finished");
    // Nothing to go on: 0 — never an invented time.
    expectSince({ state: "idle" }, 0, "no stamps");
    if (stateSinceMs(null) !== 0) throw new Error("no row must read 0");
  });

  check("stateBadge: word · how long, the exact moment on hover (spec/022)", () => {
    const now = T0 + 100 * MINUTE;
    const badge = (row) => stateBadge(row, now);
    const idleSince = now - 9 * 24 * 60 * MINUTE;
    const idle = badge({ state: "idle", stateLabel: "Idle", stateSince: idleSince });
    if (idle.text !== "Idle · 1w2d") throw new Error(`idle text: ${idle.text}`);
    if (idle.title !== `Idle for 1w2d · since ${localDate(idleSince)}`) throw new Error(`idle hover: ${idle.title}`);
    const running = badge({ state: "running", stateLabel: "Running…", stateSince: now - MINUTE });
    if (running.text !== "Running… · 1m") throw new Error(`running text: ${running.text}`);
    if (!running.title.startsWith("Running… for 1m · since ")) throw new Error(`running hover: ${running.title}`);
    const delegating = badge({ state: "delegating", stateLabel: "Subagents running", stateSince: now - 3 * MINUTE });
    if (!delegating.title.startsWith("Subagents running for 3m · since ")) throw new Error(`delegating hover: ${delegating.title}`);
    // Blocked states count from the turn's start, not from the ask (stamped
    // nowhere): the hover note says so.
    const askSince = now - 2 * 24 * 60 * MINUTE;
    const waiting = badge({ state: "waiting", stateLabel: "Subagent needs approval", stateSince: askSince });
    if (waiting.text !== "Subagent needs approval · 2d") throw new Error(`waiting text: ${waiting.text}`);
    if (waiting.title !== `Subagent needs approval for up to 2d · turn started ${localDate(askSince)}`) {
      throw new Error(`waiting hover: ${waiting.title}`);
    }
    const question = badge({ state: "question", stateLabel: "Needs answer", stateSince: now - 3 * MINUTE });
    if (!question.title.startsWith("Needs answer for up to 3m · turn started ")) throw new Error(`question hover: ${question.title}`);
    // No stamp, or one in the future (a remote clock ahead of ours): the
    // word alone, no note.
    for (const row of [{ stateSince: 0 }, {}, { stateSince: now + MINUTE }]) {
      const bare = badge({ state: "idle", stateLabel: "Idle", ...row });
      if (bare.text !== "Idle" || bare.title !== "") throw new Error(`bare word: ${JSON.stringify(bare)}`);
    }
    // Nothing to show: a pinned id that vanished, no row at all.
    for (const row of [{ state: "none", stateLabel: "", stateSince: now }, null]) {
      if (badge(row).text !== "" || badge(row).title !== "") throw new Error(`empty badge: ${JSON.stringify(badge(row))}`);
    }
  });

  check("rows carry time.busy / time.idle; decorateRow turns them into stateSince (spec/022)", () => {
    const driver2 = new OpenCode2Driver({ decorateRow: (row) => row }, { id: "c", kind: "opencode2", name: "opencode", config: {} });
    const decorate = OpenCodeSessionsPlugin.prototype.decorateRow;
    const row = driver2.apiSessionRow(
      {
        id: "ses_1",
        title: "T",
        time: { created: T0, updated: T0 + 5 * MINUTE, busy: T0 + 10 * MINUTE, idle: T0 },
        location: { directory: "/p" },
      },
      "",
    );
    if (row.time_busy !== T0 + 10 * MINUTE || row.time_idle !== T0) throw new Error(`stamps: ${row.time_busy}/${row.time_idle}`);
    if (decorate.call({ vaultRoot: "/vault" }, { ...row, state: "running" }, "").stateSince !== T0 + 10 * MINUTE) {
      throw new Error("a running row must count from time.busy");
    }
    if (decorate.call({ vaultRoot: "/vault" }, { ...row, state: "idle" }, "").stateSince !== T0) {
      throw new Error("an idle row must count from time.idle");
    }
    // An older server omits the stamps: null on the row, and the duration
    // falls back to the last activity rather than disappearing.
    const older = driver2.apiSessionRow({ id: "ses_2", time: { created: T0, updated: T0 + MINUTE } }, "");
    if (older.time_busy !== null || older.time_idle !== null) throw new Error("absent stamps must be null");
    if (decorate.call({ vaultRoot: "/vault" }, { ...older, state: "idle" }, "").stateSince !== T0 + MINUTE) {
      throw new Error("without execution stamps the last activity is the bound");
    }
    // The placeholder for a vanished pinned id claims no moment.
    const missing = OpenCodeSessionsPlugin.prototype.missingSessionRow.call(
      { registry: { defaultConnector: () => null } },
      "ses_gone",
    );
    if (missing.stateSince !== 0) throw new Error(`missing row: ${missing.stateSince}`);
  });

  await check("DB listing reads time_idle / time_busy — and still lists on a schema without them (spec/022)", async () => {
    // Only those two columns may be dropped; anything else is still an error.
    const wanted = ["time_idle", "time_busy"];
    if (!isMissingColumnError(new Error("Error: in prepare, no such column: session_v2.time_idle"), wanted)) throw new Error("qualified name");
    if (!isMissingColumnError(new Error("no such column: time_busy"), wanted)) throw new Error("bare name");
    if (isMissingColumnError(new Error("no such column: session_v2.time_suspended"), wanted)) throw new Error("another column is not optional");
    if (isMissingColumnError(new Error("database is locked"), wanted)) throw new Error("another error must pass through");
    if (isMissingColumnError(null, wanted) || isMissingColumnError(undefined, wanted)) throw new Error("no error");
    // The real thing, against a real temporary database.
    const sqlitePath = process.platform === "darwin" ? "/usr/bin/sqlite3" : "sqlite3";
    const run = (args) =>
      new Promise((resolve, reject) =>
        require("child_process").execFile(sqlitePath, args, (error, stdout, stderr) =>
          error ? reject(new Error(String(stderr || error.message).trim())) : resolve(stdout),
        ),
      );
    try {
      await run(["--version"]);
    } catch {
      return console.log("  (skipped: sqlite3 not found — the DB paths were not exercised)");
    }
    const columns = [
      "id text PRIMARY KEY", "parent_id text", "directory text NOT NULL", "title text", "model text", "agent text",
      "time_created integer NOT NULL", "time_updated integer NOT NULL", "cost real", "tokens_input integer",
      "tokens_output integer", "tokens_reasoning integer", "time_archived integer", "time_suspended integer",
      "version text NOT NULL",
    ];
    const insert = (extraColumns = "", extraValues = "") =>
      `INSERT INTO session_v2 (id, directory, title, time_created, time_updated, version${extraColumns})` +
      ` VALUES ('ses_1', '/p', 'One', ${T0}, ${T0 + 5 * MINUTE}, '2.5.1'${extraValues});`;
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "vibed-since-"));
    const make = async (name, { with: extra = [], without = [], values = insert() } = {}) => {
      const databasePath = path.join(dir, name);
      const defs = [...columns.filter((column) => !without.some((name_) => column.startsWith(`${name_} `))), ...extra];
      await run([
        databasePath,
        `CREATE TABLE session_v2 (${defs.join(", ")});` +
          " CREATE TABLE session_message (session_id text, seq integer, type text, time_updated integer, data text);" +
          ` ${values}`,
      ]);
      return databasePath;
    };
    const driverFor = (databasePath) =>
      new OpenCode2Driver(
        { resolveDirectories: () => ({ basedir: "", directories: ["/p"] }), decorateRow: (row) => row },
        { id: "c", kind: "opencode2", name: "opencode", config: { useDatabase: true, databasePath, sqlitePath } },
      );
    try {
      // Current schema: both stamps come through.
      const current = await make("current.db", {
        with: ["time_idle integer", "time_busy integer"],
        values: insert(", time_idle, time_busy", `, ${T0}, ${T0 + 10 * MINUTE}`),
      });
      const [row, ...rest] = await driverFor(current).listSessions({ dirs: ["/p"] });
      if (!row || rest.length) throw new Error("the current schema must list exactly one row");
      if (row.time_idle !== T0 || row.time_busy !== T0 + 10 * MINUTE) throw new Error(`stamps: ${row.time_idle}/${row.time_busy}`);
      // An older database: the listing retries without the columns.
      const old = await make("old.db");
      const [oldRow, ...oldRest] = await driverFor(old).listSessions({ dirs: ["/p"] });
      if (!oldRow || oldRow.id !== "ses_1" || oldRest.length) throw new Error("an older schema must still list");
      if ("time_idle" in oldRow || "time_busy" in oldRow) throw new Error("an older schema lists without the stamps");
      // …but only for those two.
      const broken = await make("broken.db", { without: ["time_suspended"] });
      let failure = null;
      try {
        await driverFor(broken).listSessions({ dirs: ["/p"] });
      } catch (caught) {
        failure = caught;
      }
      if (!failure || !/no such column: session_v2\.time_suspended/.test(String(failure.message))) {
        throw new Error(`another missing column must fail the listing: ${failure && failure.message}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await check("badges say how long; the minute tick re-labels them without a reload (spec/022)", async () => {
    const now = Date.now();
    // Rows as a connector delivers them — decorated by the plugin's own
    // decorateRow, which is where stateSince is derived.
    const decorate = OpenCodeSessionsPlugin.prototype.decorateRow;
    const sourced = [
      { id: "ses_run", title: "Busy", state: "running", time_busy: now - MINUTE, time_updated: now, directory: "/p/proj", time_created: 1 },
      { id: "ses_idle", title: "Quiet", state: "idle", time_idle: now - 9 * 24 * 60 * MINUTE, time_updated: now, directory: "/p/proj", time_created: 2 },
      { id: "ses_bare", title: "No stamp", state: "idle", directory: "/p/proj", time_created: 3 },
    ].map((row) => decorate.call({ vaultRoot: "/vault" }, row, ""));
    let loads = 0;
    let clock = null;
    const listing = async () => {
      loads += 1;
      return sourced;
    };
    const clocked = {
      ...plugin,
      subscribeClock: (listener) => {
        clock = listener;
        return () => {
          clock = null;
        };
      },
      registry: {
        byName: () => ({ connector, driver: { ...driver, listSessions: listing } }),
        defaultConnector: () => ({ connector, driver: { ...driver, listSessions: listing } }),
      },
    };
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("load never settled")), 3000));
    const badges = (root, cls) => Object.fromEntries(collect(root, (el) => el.classes.has(cls)).map((el) => [el._text, el]));
    const container = makeEl("div");
    const dash = new SessionsDashboard(clocked, container, {});
    await Promise.race([dash.mount(), timeout]);
    if (typeof clock !== "function") throw new Error("a mounted dashboard must join the minute clock");
    if (loads !== 1) throw new Error(`mount must load once, loaded ${loads}`);
    const cards = badges(container, "opencode-sessions-badge");
    for (const text of ["Running… · 1m", "Idle · 1w2d", "Idle"]) {
      if (!cards[text]) throw new Error(`card badge "${text}" missing — got ${JSON.stringify(Object.keys(cards))}`);
    }
    if (!cards["Running… · 1m"].title.startsWith("Running… for 1m · since ")) throw new Error(`running hover: ${cards["Running… · 1m"].title}`);
    if (!cards["Idle · 1w2d"].title.startsWith("Idle for 1w2d · since ")) throw new Error(`idle hover: ${cards["Idle · 1w2d"].title}`);
    if (cards.Idle.title !== "") throw new Error("a row without a stamp gets no hover note");
    // Two minutes on: the same elements are re-labelled, and nothing reloads.
    at(now + 2 * MINUTE, () => clock());
    const later = badges(container, "opencode-sessions-badge");
    if (!later["Running… · 3m"] || !later["Idle · 1w2d"] || !later.Idle) throw new Error(`after the tick: ${JSON.stringify(Object.keys(later))}`);
    if (Object.keys(later).length !== 3) throw new Error("the tick must re-label in place, not add badges");
    if (loads !== 1) throw new Error(`the tick must not reload — loads: ${loads}`);
    // The table's State cell is the same badge.
    const tableContainer = makeEl("div");
    const tableDash = new SessionsDashboard(clocked, tableContainer, { layout: "table" });
    await Promise.race([tableDash.mount(), timeout]);
    const cells = badges(tableContainer, "opencode-sessions-state");
    for (const text of ["Running… · 1m", "Idle · 1w2d"]) {
      if (!cells[text]) throw new Error(`state cell "${text}" missing — got ${JSON.stringify(Object.keys(cells))}`);
    }
    if (!cells["Idle · 1w2d"].title.startsWith("Idle for 1w2d · since ")) throw new Error(`cell hover: ${cells["Idle · 1w2d"].title}`);
    // A destroyed dashboard leaves the clock.
    dash.destroy();
    tableDash.destroy();
    if (clock !== null) throw new Error("destroyed dashboards must leave the clock");
  });

  check("the minute tick skips a hidden window, survives a failing listener, reaches chat panes (spec/022)", () => {
    let ticks = 0;
    const fake = { clockListeners: new Set(), openChatPanes: () => [] };
    const tick = () => OpenCodeSessionsPlugin.prototype.tickClock.call(fake);
    const leave = OpenCodeSessionsPlugin.prototype.subscribeClock.call(fake, () => (ticks += 1));
    // Hidden window: nothing is on screen, nothing to do.
    globalThis.document = { hidden: true };
    tick();
    if (ticks !== 0) throw new Error("a hidden window must not be ticked");
    globalThis.document = { hidden: false };
    tick();
    if (ticks !== 1) throw new Error(`a visible window must be ticked — ${ticks}`);
    // A failing listener is logged and skipped; the rest still run, and
    // every open chat pane re-renders its badge.
    const errors = [];
    const realError = console.error;
    const thrower = () => {
      throw new Error("boom");
    };
    console.error = (...args) => errors.push(args.join(" "));
    try {
      fake.clockListeners.add(thrower);
      let rendered = 0;
      fake.openChatPanes = () => [{ renderBadge: () => (rendered += 1) }];
      tick();
      if (ticks !== 2 || rendered !== 1) throw new Error(`after a failure: ticks ${ticks}, panes ${rendered}`);
      // The same for a pane whose badge cannot render: logged, skipped, and
      // the next pane still gets its tick.
      fake.openChatPanes = () => [
        { renderBadge: () => {
          throw new Error("pane is gone");
        } },
        { renderBadge: () => (rendered += 1) },
      ];
      tick();
      if (rendered !== 2) throw new Error(`a broken pane must not end the round — rendered ${rendered}`);
    } finally {
      fake.clockListeners.delete(thrower);
      fake.openChatPanes = () => [];
      console.error = realError;
      delete globalThis.document;
    }
    // Three logged failures: the throwing listener on both ticks, the broken pane once.
    if (errors.length !== 3 || !errors.every((line) => /clock tick failed/.test(line))) {
      throw new Error(`the failures must be logged: ${JSON.stringify(errors)}`);
    }
    if (!/boom/.test(errors[0]) || !/boom/.test(errors[1]) || !/pane is gone/.test(errors[2])) {
      throw new Error(`unexpected failures: ${JSON.stringify(errors)}`);
    }
    // The counted listener ran on each of the three visible ticks so far —
    // and not again once it has left.
    if (ticks !== 3) throw new Error(`three visible ticks so far — ${ticks}`);
    leave();
    tick();
    if (ticks !== 3) throw new Error("a listener that left must not run");
  });

  check("a child-derived state began with the subagents that cause it (spec/022)", () => {
    const dash = new SessionsDashboard(plugin, makeEl("div"), {});
    const parent = { id: "p1", state: "idle", stateLabel: "Idle", stateSince: T0 - 60 * MINUTE, time_idle: T0 - 60 * MINUTE, time_created: 1 };
    const kids = [
      { id: "c1", parent_id: "p1", state: "running", stateSince: T0 - 10 * MINUTE, time_busy: T0 - 10 * MINUTE, time_created: 2 },
      { id: "c2", parent_id: "p1", state: "running", stateSince: T0 - 3 * MINUTE, time_busy: T0 - 3 * MINUTE, time_created: 3 },
      { id: "c3", parent_id: "p1", state: "idle", stateSince: T0 - 20 * MINUTE, time_idle: T0 - 20 * MINUTE, time_created: 4 },
    ];
    const grouped = () => dash.groupSubsessions([parent, ...kids]).find((row) => row.id === "p1");
    let row = grouped();
    if (row.state !== "delegating" || row.stateSince !== T0 - 10 * MINUTE) {
      throw new Error(`delegating: ${row.state} since ${row.stateSince}`);
    }
    // A blocked child: its own open turn is the bound, not the older sibling's.
    kids[1].state = "waiting";
    row = grouped();
    if (row.state !== "waiting" || row.stateLabel !== "Subagent needs approval" || row.stateSince !== T0 - 3 * MINUTE) {
      throw new Error(`blocked: ${row.state} since ${row.stateSince}`);
    }
    const badge = stateBadge(row, T0);
    if (badge.text !== "Subagent needs approval · 3m") throw new Error(`blocked badge: ${badge.text}`);
    if (badge.title !== `Subagent needs approval for up to 3m · turn started ${localDate(T0 - 3 * MINUTE)}`) {
      throw new Error(`blocked hover: ${badge.title}`);
    }
    // Idempotent: every pass derives afresh from the values kept aside.
    kids[1].state = "running";
    row = grouped();
    if (row.state !== "delegating" || row.stateSince !== T0 - 10 * MINUTE || parent.rawSince !== T0 - 60 * MINUTE) {
      throw new Error(`second pass: ${row.state} since ${row.stateSince}`);
    }
    // Children all finished: the parent's own moment again.
    for (const kid of kids) kid.state = "idle";
    row = grouped();
    if (row.state !== "idle" || row.stateSince !== T0 - 60 * MINUTE) throw new Error(`finished children: ${row.state} since ${row.stateSince}`);
    // Rows that were never decorated stay bare instead of crashing.
    const bare = dash.groupSubsessions([
      { id: "q1", state: "idle", time_created: 1 },
      { id: "q2", parent_id: "q1", state: "running", time_created: 2 },
    ]).find((r) => r.id === "q1");
    if (bare.state !== "delegating" || bare.stateSince !== undefined) throw new Error(`bare rows: ${bare.state} since ${bare.stateSince}`);
  });

  check("the chat badge follows the turn: execution events stamp busy / idle at once (spec/022)", () => {
    const pane = new SessionChatPane(makeEl("div"), makeChatPlugin(), { sessionId: "ses_1", connectorId: "c1" });
    pane.badgeEl = makeEl("span");
    let live = null; // what the driver's live state says (applyLiveEvent ran first)
    pane.driver = { getLiveState: () => live, streamConnected: () => true };
    pane.updateComposer = () => {};
    pane.scheduleCopySync = () => {};
    pane.scheduleReconcile = () => {};
    const now = Date.now();
    pane.session = { time: { created: now - 60 * MINUTE, updated: now - 2 * MINUTE, busy: now - 60 * MINUTE, idle: now - 60 * MINUTE } };
    at(now, () => {
      pane.renderBadge();
      if (pane.badgeEl._text !== "Idle · 1h") throw new Error(`idle badge: ${pane.badgeEl._text}`);
      if (!pane.badgeEl.title.startsWith("Idle for 1h · since ")) throw new Error(`idle hover: ${pane.badgeEl.title}`);
      // A turn starts: the envelope's time is the server's stamp.
      live = { status: "running", at: now };
      pane.onServerEvent({ type: "session.execution.started", created: now, data: { sessionID: "ses_1" } });
      if (pane.session.time.busy !== now) throw new Error("execution.started must stamp time.busy");
      if (pane.badgeEl._text !== "Running… · 0s") throw new Error(`running badge: ${pane.badgeEl._text}`);
      // …and ends two minutes later: time.idle moves, and the badge follows
      // without waiting for the after-turn reconcile.
      live = { status: "interrupted", at: now + 2 * MINUTE };
      pane.onServerEvent({ type: "session.execution.interrupted", created: now + 2 * MINUTE, data: { sessionID: "ses_1" } });
    });
    if (pane.session.time.idle !== now + 2 * MINUTE) throw new Error("execution.interrupted must stamp time.idle");
    at(now + 2 * MINUTE, () => {
      pane.renderBadge();
      if (pane.badgeEl._text !== "Interrupted · 0s") throw new Error(`interrupted badge: ${pane.badgeEl._text}`);
      if (!pane.badgeEl.title.startsWith("Interrupted for 0s · since ")) throw new Error(`interrupted hover: ${pane.badgeEl.title}`);
    });
  });

  check("README version badge matches manifest.json (release checklist)", () => {
    const root = path.join(__dirname, "..");
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
    const badge = /version-(\d+\.\d+\.\d+)-blue/.exec(fs.readFileSync(path.join(root, "README.md"), "utf8"));
    if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error(`manifest version: ${manifest.version}`);
    if (!badge || badge[1] !== manifest.version) {
      throw new Error(`README badge ${badge && badge[1]} ≠ manifest ${manifest.version} — bump both together`);
    }
    // The release workflow refuses a tag that differs from the manifest.
    for (const file of ["main.js", "manifest.json", "styles.css"]) {
      if (!fs.existsSync(path.join(root, file))) throw new Error(`release asset missing: ${file}`);
    }
  });

  await check("MCP connect/disconnect act in the session's directory (spec/017 erratum)", async () => {
    // The routes are location-scoped: without one the server connects in
    // its default location while the popup lists the session's — the row
    // never changed, though the server had connected somewhere else.
    const http = require("http");
    const seen = [];
    const server = http.createServer((req, res) => {
      const reply = (status, payload) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      };
      if (req.url === "/api/info") return reply(200, { version: "test" });
      seen.push(req.url);
      const route = /^\/api\/(?:experimental\/)?mcp\/([^/]+)\/(connect|disconnect)(\?.*)?$/.exec(req.url);
      if (!route) return reply(404);
      const [, name, action, query = ""] = route;
      if (name === "ghost") return reply(404, { _tag: "NotFoundError", message: 'MCP server "ghost" is not available' });
      if (name === "moved") return req.url.startsWith("/api/experimental/") ? reply(404) : reply(200, { data: { action, query } });
      return reply(200, { data: { action, query, location: decodeURIComponent(query) } });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const api = () =>
      new OpenCodeClient({ id: "c", kind: "opencode2", config: { apiBaseUrl: `http://127.0.0.1:${server.address().port}`, apiPassword: "" } });
    try {
      const client = api();
      const connected = await client.mcpServerAction("ai-elements", "connect", "/Users/me/proj");
      if (connected.data.query !== "?location%5Bdirectory%5D=%2FUsers%2Fme%2Fproj") throw new Error(`connect missed the location: ${JSON.stringify(connected)}`);
      if (seen.at(-1) !== "/api/experimental/mcp/ai-elements/connect?location%5Bdirectory%5D=%2FUsers%2Fme%2Fproj") throw new Error(`url: ${seen.at(-1)}`);
      const cut = await client.mcpServerAction("ai-elements", "disconnect", "/Users/me/proj");
      if (cut.data.action !== "disconnect" || cut.data.query !== connected.data.query) throw new Error("disconnect must carry the same location");
      // No directory (a session without one): the server's default, as before.
      await client.mcpServerAction("ctx", "connect");
      if (seen.at(-1) !== "/api/experimental/mcp/ctx/connect") throw new Error(`no-directory url: ${seen.at(-1)}`);
      // A moved route falls past a bodiless 404; the server's own 404 (unknown
      // server) is the answer.
      const moved = api();
      const legacy = await moved.mcpServerAction("moved", "connect", "/p");
      if (legacy.data.action !== "connect" || moved.mcpActionPrefix !== "/api/") throw new Error(`fallback: ${JSON.stringify(legacy)} ${moved.mcpActionPrefix}`);
      const ghost = api();
      seen.length = 0;
      let error = null;
      try {
        await ghost.mcpServerAction("ghost", "connect", "/p");
      } catch (caught) {
        error = caught;
      }
      if (!error || seen.filter((url) => /\/mcp\//.test(url)).length !== 1) throw new Error(`server 404 must not fall through: ${seen.join(", ")}`);
      if (mcpAppErrorText(error) !== 'MCP server "ghost" is not available') throw new Error(`text: ${mcpAppErrorText(error)}`);
    } finally {
      server.close();
    }
  });

  fs.unlinkSync(tmp);
  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log("\nall dashboard smoke checks passed");
})();
