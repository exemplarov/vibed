const { Plugin, ItemView, Component, MarkdownRenderChild, MarkdownRenderer, Menu, Modal, Notice, PluginSettingTab, Setting, setIcon, EditorSuggest, FuzzySuggestModal, TFile, TFolder } = require("obsidian");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const { execFile, spawn } = require("child_process");

const VIEW_TYPE_SESSIONS = "opencode-sessions-view";
const VIEW_TYPE_SESSION = "opencode-session-view";
const VIEW_TYPE_NEW_SESSION = "opencode-new-session-view";
const BLOCK_LANGUAGE = "vibed";
const DEFAULT_REFRESH_SECONDS = 30;
const DEFAULT_PAGE_SIZE = 10;
const DEFAULT_MESSAGE_PAGE = 100;
const DEFAULT_NOTES_DIR = "vibed-notes";
// Notes autosave debounce: typing pauses of less than this don't hit the disk.
const NOTES_SAVE_DEBOUNCE_MS = 600;
// A session counts as "running" only if its last assistant message started
// streaming recently; older uncompleted messages are sessions killed mid-reply.
// Only used when the v2 API event stream is unavailable (SQLite fallback).
const RUNNING_STALE_MS = 15 * 60 * 1000;
const ENDPOINT_CACHE_MS = 30 * 1000;
// State badges say how long ("Running… · 1m") and are re-labelled once a
// minute — text only, never a reload (spec/022).
const CLOCK_TICK_MS = 60 * 1000;

const STATE_LABELS = {
  running: "Running…",
  delegating: "Subagents running",
  suspended: "Suspended",
  archived: "Archived",
  idle: "Idle",
  waiting: "Needs approval",
  question: "Needs answer",
  interrupted: "Interrupted",
  error: "Error",
  "": "",
};

// Session states that mean "work is in flight" — used to spot active
// subsessions and to derive the parent's delegating state. OpenCode has no
// dedicated server status for "waiting on a subagent" (parent and child both
// read as running), so the signal is derived client-side.
const ACTIVE_STATES = new Set(["running", "delegating", "waiting", "question"]);
// The states blocked on a human — the children that make a parent read
// "Subagent needs approval / answer" (spec/011, spec/022).
const BLOCKED_STATES = new Set(["waiting", "question"]);

// ---------------------------------------------------------------------------
// Connectors. A connector is one named instance of a backend — the local
// OpenCode v2 install (default, zero-config), a remote v2 server, or (later)
// local transcript backends like Claude Code / Codex / Cursor. Connectors are
// named (unique, editable); widgets and links reference them by name.
// ---------------------------------------------------------------------------

const CONNECTOR_KINDS = {
  opencode2: {
    id: "opencode2",
    label: "OpenCode v2",
    baseName: "opencode",
    createConfig: () => ({
      apiBaseUrl: "",
      apiPassword: "",
      useDatabase: true,
      databasePath: defaultDatabasePath(),
      sqlitePath: defaultSqlitePath(),
      directories: [],
      customSql: "",
    }),
  },
  opencode1: {
    id: "opencode1",
    label: "OpenCode v1",
    baseName: "opencode-v1",
    createConfig: () => ({
      databasePath: defaultDatabasePath(),
      sqlitePath: defaultSqlitePath(),
      directories: [],
      customSql: "",
    }),
  },
  "claude-code": {
    id: "claude-code",
    label: "Claude Code",
    baseName: "claude",
    createConfig: () => ({
      projectsRoot: path.join(os.homedir(), ".claude", "projects"),
      directories: [],
    }),
  },
  codex: {
    id: "codex",
    label: "Codex CLI",
    baseName: "codex",
    createConfig: () => ({
      sessionsRoot: path.join(os.homedir(), ".codex", "sessions"),
      zstdPath: "zstd",
      directories: [],
    }),
  },
  cursor: {
    id: "cursor",
    label: "Cursor Agent",
    baseName: "cursor",
    createConfig: () => ({
      projectsRoot: path.join(os.homedir(), ".cursor", "projects"),
      directories: [],
    }),
  },
};

function newConnectorId() {
  const random = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  return `c-${Date.now().toString(36)}-${random}`;
}

// Names are the user-facing handle for a connector (widgets, links, chat
// refs), so they must be unique and cannot contain the ref separator ":".
function isValidConnectorName(name) {
  return typeof name === "string" && name.trim().length > 0 && !name.includes(":");
}

// Suggested name for a new connector of a kind: the kind's base name
// ("opencode", "codex", …), then base-2, base-3, … skipping taken names.
function generateConnectorName(kindId, takenNames) {
  const taken = new Set(takenNames);
  const base = CONNECTOR_KINDS[kindId]?.baseName || kindId;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// Normalizes a persisted connector entry: fills kind defaults, guards types.
function normalizeConnector(entry) {
  const kind = CONNECTOR_KINDS[entry?.kind] ? entry.kind : "opencode2";
  const config = {
    ...CONNECTOR_KINDS[kind].createConfig(),
    ...(entry?.config && typeof entry.config === "object" ? entry.config : {}),
  };
  config.directories = Array.isArray(config.directories)
    ? config.directories.map((directory) => String(directory || "").trim()).filter(Boolean)
    : [];
  const rawName = typeof entry?.name === "string" ? entry.name.trim() : "";
  // Names containing ":" would break the "name:sessionId" ref syntax; a
  // hand-edited data.json with such a name falls back to the kind's base
  // name (dedupe uniquifies it below).
  const name = rawName && !rawName.includes(":") ? rawName : CONNECTOR_KINDS[kind].baseName;
  return {
    id: typeof entry?.id === "string" && entry.id ? entry.id : newConnectorId(),
    kind,
    name,
    enabled: entry?.enabled !== false,
    config,
  };
}

function dedupeConnectorNames(connectors) {
  const seen = new Set();
  for (const connector of connectors) {
    if (!seen.has(connector.name)) {
      seen.add(connector.name);
      continue;
    }
    for (let n = 2; ; n += 1) {
      const candidate = `${connector.name}-${n}`;
      if (!seen.has(candidate)) {
        connector.name = candidate;
        seen.add(candidate);
        break;
      }
    }
  }
}

// Settings schema v2 (named connectors). A store without a `connectors`
// array is a fresh install: create the zero-config local OpenCode v2
// connector, scoped to the vault (listing needs a directory scope).
// Vault folder for session notes, as a vault-relative path ("vibed-notes").
// Empty input restores the default; absolute prefixes and trailing slashes
// are stripped so the value is always a clean relative folder.
function normalizeNotesDir(value) {
  const cleaned = String(value || "")
    .replace(/^[\\/]+/, "")
    .replace(/[\\/]+$/, "")
    .trim();
  return cleaned || DEFAULT_NOTES_DIR;
}

function normalizeSettings(saved, vaultRoot) {
  const pageSize =
    Number.isFinite(saved.pageSize) && saved.pageSize > 0 ? saved.pageSize : DEFAULT_PAGE_SIZE;
  const refreshSeconds = Number.isFinite(saved.refreshSeconds)
    ? saved.refreshSeconds
    : DEFAULT_REFRESH_SECONDS;
  const notesDir =
    typeof saved.notesDir === "string" ? normalizeNotesDir(saved.notesDir) : DEFAULT_NOTES_DIR;
  let connectors = Array.isArray(saved.connectors) ? saved.connectors.map(normalizeConnector) : null;
  if (!connectors) {
    const config = CONNECTOR_KINDS.opencode2.createConfig();
    if (vaultRoot) config.directories = [vaultRoot];
    connectors = [
      normalizeConnector({
        id: newConnectorId(),
        kind: "opencode2",
        name: CONNECTOR_KINDS.opencode2.baseName,
        enabled: true,
        config,
      }),
    ];
  }
  dedupeConnectorNames(connectors);
  return {
    schemaVersion: 2,
    defaultConnectorId: connectors.some((c) => c.id === saved.defaultConnectorId)
      ? saved.defaultConnectorId
      : connectors[0]?.id || "",
    pageSize,
    refreshSeconds,
    notesDir,
    connectors,
  };
}

function defaultDatabasePath() {
  return path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
}

function defaultSqlitePath() {
  return process.platform === "darwin" ? "/usr/bin/sqlite3" : "sqlite3";
}

function xdgPath(envVar, fallback) {
  const base = process.env[envVar];
  return base ? path.join(base, "opencode") : path.join(os.homedir(), fallback, "opencode");
}

// The v2 server registers itself here when it starts (url + password).
function serviceRegistrationFile() {
  return path.join(xdgPath("XDG_STATE_HOME", ".local/state"), "service.json");
}

// CLI-owned service config; persists the password for managed servers.
function serviceConfigFile() {
  return path.join(xdgPath("XDG_CONFIG_HOME", ".config"), "service.json");
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function quoteSql(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function validateSqlWhereFragment(value) {
  const fragment = String(value || "").trim();
  if (fragment.includes(";") || fragment.includes("--") || fragment.includes("/*") || fragment.includes("*/")) {
    throw new Error("Custom SQL must be a single WHERE fragment without comments or semicolons.");
  }
  return fragment;
}

function runSqlite(sqlitePath, databasePath, sql) {
  return new Promise((resolve, reject) => {
    execFile(
      sqlitePath || "sqlite3",
      ["-readonly", "-json", databasePath, sql],
      { maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }
        try {
          resolve(stdout.trim() ? JSON.parse(stdout) : []);
        } catch (parseError) {
          reject(new Error(`Could not parse sqlite3 output: ${parseError.message}`));
        }
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Workspace-directory operations (chat ⋮ menu + new-session picker cards):
// copy the path, open it in the system file manager, or open a terminal
// there. Same fire-and-forget policy as the sqlite3/zstd helpers: desktop
// only, spawned locally, failures surface as a Notice.
// ---------------------------------------------------------------------------

// Fire-and-forget execFile: helpers are spawned detached so a lingering
// terminal or file manager window never pins the plugin. `what` completes
// the "Could not <what>: …" notice on spawn/exit failure.
function spawnHelperBinary(command, args, what, options = {}) {
  try {
    execFile(
      command,
      args,
      { windowsHide: true, detached: true },
      (error) => {
        if (error && !options.ignoreErrors) new Notice(`Could not ${what}: ${error.message}`);
      },
    ).unref();
  } catch (error) {
    if (!options.ignoreErrors) new Notice(`Could not ${what}: ${error.message}`);
  }
}

function copyTextToClipboard(text, notice) {
  navigator.clipboard
    .writeText(text)
    .then(() => new Notice(notice))
    .catch(() => new Notice(text));
}

function openInFileManagerLabel() {
  if (process.platform === "darwin") return "Open in Finder";
  if (process.platform === "win32") return "Open in Explorer";
  return "Open in file manager";
}

// Opens the OS file manager at an absolute directory (Finder, Explorer,
// or whatever xdg-open hands off to).
function openDirectoryInFileManager(directory) {
  if (process.platform === "darwin") {
    spawnHelperBinary("open", [directory], `open ${directory} in Finder`);
    return;
  }
  if (process.platform === "win32") {
    // explorer.exe exits with code 1 even on success and reports real
    // errors (missing path, …) in its own dialog — ignore result noise.
    spawnHelperBinary("explorer", [directory], "", { ignoreErrors: true });
    return;
  }
  spawnHelperBinary("xdg-open", [directory], `open ${directory} in the file manager`);
}

// Tool-output file blocks (spec/012 §5): remote URLs open in the system
// browser; local paths (and file: URLs) in the default application —
// open/explorer/xdg-open handle files exactly like directories. data:
// URIs have nothing to open and are the caller's problem (chip-only).
function openToolFileRef(uri) {
  const target = String(uri || "").trim();
  if (!target || /^data:/i.test(target)) return;
  if (/^https?:/i.test(target)) {
    if (typeof window !== "undefined" && window.open) window.open(target, "_blank");
    return;
  }
  if (/^file:/i.test(target)) {
    try {
      openDirectoryInFileManager(require("url").fileURLToPath(target));
    } catch {
      // malformed file: URL — nothing sensible to open
    }
    return;
  }
  openDirectoryInFileManager(target);
}

// Chip label for a file block: the name when the tool sent one, else a
// short derivation. data: URIs carry no path — the whole payload would
// become the label — so derive from the mime type instead.
function toolFileLabel(uri, mime) {
  const text = String(uri || "").trim();
  if (/^data:/i.test(text)) {
    // data: URIs carry no usable path segment — derive from the mime.
    const extension = String(mime || "").split("/")[1]?.split(";")[0];
    return extension ? `attachment.${extension}` : "attachment";
  }
  const segment = text.split(/[\\/?#]/).filter(Boolean).pop();
  return segment || "file";
}

// <img> source for an image file block: http(s)/data uris pass through;
// local paths (absolute, or relative to the session directory) resolve via
// Obsidian's app://local/ scheme — lazy, no base64 in the heap. Empty when
// the reference can't be previewed; the caller keeps the plain chip.
// Relative paths without a session directory stay unpreviewed on purpose —
// resolving against the plugin's cwd would guess the wrong file.
function toolFileImageSrc(uri, baseDirectory) {
  const text = String(uri || "").trim();
  if (!text) return "";
  if (/^https?:/i.test(text)) return text;
  if (/^data:/i.test(text)) {
    // Inline data: preview only for modest payloads — decoding a huge
    // base64 image allocates its full bitmap (~4 bytes/pixel) per block.
    return text.length <= 1_500_000 ? text : "";
  }
  try {
    const absolute = path.isAbsolute(text)
      ? text
      : baseDirectory
        ? path.resolve(baseDirectory, text)
        : "";
    if (!absolute || !fs.existsSync(absolute)) return "";
    const normalized = absolute.split(path.sep).join("/");
    // app://local/ + the path without its leading slash; ? and # would
    // otherwise terminate the URL early.
    return `app://local/${encodeURI(normalized)
      .replace(/^\//, "")
      .replaceAll("?", "%3F")
      .replaceAll("#", "%23")}`;
  } catch {
    return "";
  }
}

// Linux terminal candidates: name → argv builder for the working directory.
// Probed in order after an optional $TERMINAL override.
const LINUX_TERMINALS = [
  ["gnome-terminal", (dir) => [`--working-directory=${dir}`]],
  ["konsole", (dir) => ["--workdir", dir]],
  ["xfce4-terminal", (dir) => [`--working-directory=${dir}`]],
  ["kitty", (dir) => ["--directory", dir]],
  ["alacritty", (dir) => ["--working-directory", dir]],
  ["wezterm", (dir) => ["start", "--cwd", dir]],
  ["x-terminal-emulator", (dir) => [`--working-directory=${dir}`]],
];

// Resolves an executable name against $PATH (absolute paths are checked
// directly); null when not found. statSync per PATH entry — a handful of
// sync stats at menu-click time is fine.
function resolveOnPath(name) {
  if (name.includes(path.sep)) {
    try {
      return fs.statSync(name).isFile() ? name : null;
    } catch {
      return null;
    }
  }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    try {
      if (fs.statSync(path.join(dir, name)).isFile()) return path.join(dir, name);
    } catch {
      // not present in this PATH entry
    }
  }
  return null;
}

// Opens a terminal window cd'd to an absolute directory: `open -a Terminal`
// on macOS, `cmd /K cd /d` on Windows, and on Linux the $TERMINAL override
// or the first common emulator found on PATH.
function openDirectoryInTerminal(directory) {
  if (process.platform === "darwin") {
    spawnHelperBinary("open", ["-a", "Terminal", directory], `open a Terminal at ${directory}`);
    return;
  }
  if (process.platform === "win32") {
    spawnHelperBinary(
      "cmd.exe",
      ["/c", "start", "", "cmd", "/K", `cd /d ${directory}`],
      `open a terminal at ${directory}`,
    );
    return;
  }
  const candidates = process.env.TERMINAL
    ? [[process.env.TERMINAL, (dir) => [`--working-directory=${dir}`]], ...LINUX_TERMINALS]
    : LINUX_TERMINALS;
  for (const [name, buildArgs] of candidates) {
    const resolved = resolveOnPath(name);
    if (!resolved) continue;
    spawnHelperBinary(resolved, buildArgs(directory), `open a terminal at ${directory}`);
    return;
  }
  new Notice("Could not open a terminal: no known emulator found (set $TERMINAL).");
}

// Shared "working directory" section for ⋮ menus: a disabled label item
// showing the target directory, then copy / open-in-file-manager /
// open-in-terminal. Empty directory (session not loaded yet) disables the
// actions but keeps the section visible. `withSeparator` draws the rule
// that separates it from preceding chat actions.
function appendDirectoryMenuItems(menu, directory, withSeparator = true) {
  if (withSeparator) menu.addSeparator();
  const dir = String(directory || "").trim();
  menu.addItem((item) =>
    item.setTitle(dir || "No working directory").setIcon("folder").setDisabled(true),
  );
  menu.addItem((item) =>
    item
      .setTitle("Copy path")
      .setIcon("copy")
      .setDisabled(!dir)
      .onClick(() => copyTextToClipboard(dir, "Copied working-directory path")),
  );
  menu.addItem((item) =>
    item
      .setTitle(openInFileManagerLabel())
      .setIcon("folder-open")
      .setDisabled(!dir)
      .onClick(() => openDirectoryInFileManager(dir)),
  );
  menu.addItem((item) =>
    item
      .setTitle("Open in terminal")
      .setIcon("terminal")
      .setDisabled(!dir)
      .onClick(() => openDirectoryInTerminal(dir)),
  );
}

// ---------------------------------------------------------------------------
// File-backend helpers. Claude Code / Codex / Cursor persist sessions as
// JSONL under a home-directory root; listing scans cheaply (head+tail of
// each file) and chats fully parse (cached by mtime/size).
// ---------------------------------------------------------------------------

// Claude/Cursor encode the project cwd by replacing non-alphanumerics with
// "-", which is lossy ("my-project" and "my/project" collide). Decoding
// prefers an exact match against the user's configured directories and
// falls back to a naive dash→separator guess for display.
// Claude keeps the leading dash ("-Users-roman-…") while Cursor drops it
// ("Users-roman-…"), so slugs compare with edge hyphens trimmed — one slug
// table matches both backends' encodings.
function slugifyPath(directory) {
  return String(directory || "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// `~` / `~/…` → the local home directory. Only meaningful where the local
// filesystem is authoritative (database + transcript listings); API-only
// listings of remote servers must NOT expand — the remote home is
// unknowable from here, so those entries stay literal and the dashboard
// surfaces an error instead.
function expandHomePath(directory) {
  const value = String(directory || "");
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

// Directory entries by matching style: a plain entry matches exactly
// (session cwd === entry); an entry ending in "/*" matches the subtree —
// the entry's own directory plus everything beneath it. A bare "/*" (root
// glob) degrades to "" and matches every absolute path.
function splitDirGlobs(directories) {
  const exact = new Set();
  const subtree = new Set();
  for (const entry of directories) {
    const value = path.normalize(String(entry || ""));
    if (!value) continue;
    if (value.endsWith("/*")) subtree.add(value.slice(0, -2));
    else exact.add(value);
  }
  return { exact, subtree };
}

// Boundary-safe subtree membership: the base itself or a path segment
// beneath it ("/a/b" is inside "/a", "/a-b" is not).
function directoryInSubtree(directory, base) {
  return directory === base || directory.startsWith(`${base}/`);
}

// Local existence check for a configured directory (spec/015): a missing
// directory silently empties dashboards and fails session creation. Only
// meaningful for local-dirs connectors — a remote server's directories
// live on another machine.
function directoryExistsLocally(directory) {
  try {
    const stats = fs.statSync(String(directory || ""), { throwIfNoEntry: false });
    return !!stats && stats.isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Session-note helpers. Notes are ordinary vault markdown files attached to
// a session via a `session:` frontmatter key — never via the filename — so
// they survive renames and moves anywhere in the vault.
// ---------------------------------------------------------------------------

// Obsidian forbids these in filenames (and #^[] break wikilinks even when
// the filesystem allows them).
function sanitizeNoteName(title) {
  const cleaned = String(title || "")
    .replace(/["*\\/:<>?|#^[\]\x00-\x1f]+/g, " ")
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.\s]+|[-.\s]+$/g, "")
    .slice(0, 80);
  return cleaned || "untitled";
}

// Splits a note into its raw frontmatter block (between the --- markers) and
// the body. Files without frontmatter return null — the caller only ever
// rewrites files it found through the frontmatter index, so this is just a
// corruption guard.
function splitNoteFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text || ""));
  if (!match) return null;
  return { frontmatter: match[1], body: text.slice(match[0].length) };
}

function buildNoteContent(fields) {
  // JSON.stringify doubles as YAML double-quoting for free-form values
  // (names/titles may contain ":" or "#", which would break bare YAML).
  const lines = [
    "---",
    `session: ${JSON.stringify(String(fields.sessionId))}`,
    `connector: ${JSON.stringify(String(fields.connectorName || ""))}`,
    `title: ${JSON.stringify(String(fields.title || ""))}`,
    `created: ${new Date().toISOString()}`,
    "---",
    "",
  ];
  return lines.join("\n");
}

function trimSlugEdges(value) {
  return String(value || "").replace(/^-+|-+$/g, "");
}

function decodeEncodedDir(encoded, configuredDirs = []) {
  for (const directory of configuredDirs) {
    if (slugifyPath(directory) === trimSlugEdges(encoded)) return directory;
  }
  const decoded = `/${String(encoded || "")
    .replace(/^-+/, "")
    .split("-")
    .filter(Boolean)
    .join("/")}`;
  return decoded;
}

// Encoded dirs (Claude/Cursor) match filter entries by slug — the encoded
// form is lossless, unlike decoded paths where "forty-two" naively decodes
// to "forty/two". Real-cwd backends (Codex) match by path. Subtree bases
// match by boundary prefix (slug prefix for encoded dirs — slugs cannot
// express path boundaries, so "spaces/*" also slugs onto "spaces-other";
// the approximation is documented, encoded names are lossy by nature).
function directoryMatchesFilter(entry, wantedPaths, wantedSlugs, wantedSubtrees = new Set()) {
  if (!wantedPaths.size && !wantedSubtrees.size) return true;
  if (entry.encodedDir) {
    const slug = trimSlugEdges(entry.encodedDir);
    if (wantedSlugs.has(slug)) return true;
    for (const base of wantedSubtrees) {
      const baseSlug = slugifyPath(base);
      if (slug === baseSlug || slug.startsWith(`${baseSlug}-`)) return true;
    }
    return false;
  }
  const directory = path.normalize(entry.directory || "");
  if (wantedPaths.has(directory)) return true;
  for (const base of wantedSubtrees) {
    if (directoryInSubtree(directory, base)) return true;
  }
  return false;
}

// Best display directory: the exact configured path whose slug matches the
// encoded dir, else the decoded fallback.
function displayDirectoryFor(entry, wantedPaths) {
  if (entry.encodedDir) {
    for (const wanted of wantedPaths) {
      if (slugifyPath(wanted) === trimSlugEdges(entry.encodedDir)) return wanted;
    }
  }
  return entry.directory;
}

// Reads the first `headBytes` and last `tailBytes` of a file without loading
// the middle — listing scans stay fast even on multi-MB transcripts.
function readHeadTail(filePath, headBytes = 64 * 1024, tailBytes = 256 * 1024) {
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const fd = fs.openSync(filePath, "r");
  try {
    const read = (start, length) => {
      const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - start)));
      if (buffer.length <= 0) return "";
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return buffer.toString("utf8");
    };
    const head = read(0, headBytes);
    const tail = size > headBytes ? read(Math.max(0, size - tailBytes), tailBytes) : "";
    return { head, tail, stat };
  } finally {
    fs.closeSync(fd);
  }
}

// Iterates JSONL lines of a text block; malformed lines are skipped (files
// can be truncated mid-write by a running CLI).
function eachJsonLine(text, visit) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object") visit(parsed);
  }
}

function epochMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Session titles derived from the first user prompt (Codex/Cursor).
// Wrapped prompts (<user_query>…</user_query>, Cursor style) are unwrapped
// before display/title derivation.
function extractPromptText(text) {
  const raw = String(text || "");
  const match = raw.match(/<user_query>([\s\S]*?)<\/user_query>/);
  return match ? match[1].trim() : raw;
}

function deriveTitle(text) {
  const flat = extractPromptText(text)
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return null;
  return flat.length > 80 ? `${flat.slice(0, 77)}…` : flat;
}

// Codex injects environment context as user-role messages (AGENTS.md,
// permissions, plugin lists — wrapped in XML-ish tags or markdown headers);
// real prompts read as plain prose.
function looksLikeInjectedContext(text) {
  const raw = String(text || "").trim();
  if (!raw) return true;
  return raw.startsWith("<") || raw.startsWith("# ");
}

// rollout-YYYY-MM-DDTHH-MM-SS-… → epoch ms (time dashes are colons).
function codexFilenameTime(value) {
  const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)$/.exec(String(value || ""));
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const parsed = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

function runExternal(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 512 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim() || error.message));
      } else {
        resolve(stdout);
      }
    });
  });
}

// GUI-launched Obsidian often lacks Homebrew's bin dir on PATH; probe the
// usual suspects for the zstd executable once and remember what worked
// (existing absolute paths win over a bare PATH lookup).
let zstdExecutableCache = null;
function resolveZstdExecutable(configured) {
  if (configured && configured !== "zstd") return configured;
  if (zstdExecutableCache !== null) return zstdExecutableCache;
  const candidates = ["/opt/homebrew/bin/zstd", "/usr/local/bin/zstd", "zstd"];
  for (const candidate of candidates) {
    if (candidate.includes(path.sep)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        zstdExecutableCache = candidate;
        return candidate;
      } catch {
        continue;
      }
    }
  }
  zstdExecutableCache = "zstd"; // bare name: let PATH decide at spawn
  return "zstd";
}

function modelLabel(value) {
  if (!value) return "";
  try {
    const model = typeof value === "string" ? JSON.parse(value) : value;
    return [model.providerID || model.providerId, model.id || model.modelID]
      .filter(Boolean)
      .join("/");
  } catch {
    return String(value);
  }
}

function formatDate(timestamp) {
  if (!timestamp) return "";
  return new Date(Number(timestamp)).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function formatTime(timestamp) {
  if (!timestamp) return "";
  const date = new Date(Number(timestamp));
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString([], { dateStyle: "short", timeStyle: "short" });
}

// How long, in the largest unit that fits: 44s, 1m, 59m, 1h, 23h, 1d, 6d,
// then weeks with their days — 1w, 1w1d, 2w (spec/022). Weeks keep the
// days past the first one because "9d" makes the reader count. Anything
// that is not a positive span reads "0s".
function formatDuration(ms) {
  const seconds = Math.max(0, Math.floor(Number(ms) / 1000)) || 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.floor(days / 7);
  return days % 7 ? `${weeks}w${days % 7}d` : `${weeks}w`;
}

// When a session entered the state its row shows (spec/022), or 0 when no
// backend stamp tells. Nothing is fetched for this — the listing already
// carries the stamps. `time_busy` is the start of the most recent turn,
// `time_idle` the end of the last completed one.
function stateSinceMs(row) {
  if (!row) return 0;
  const stamp = (value) => (Number(value) > 0 ? Number(value) : 0);
  const busy = stamp(row.time_busy);
  const idle = stamp(row.time_idle);
  const updated = stamp(row.time_updated);
  switch (row.state) {
    case "running":
    case "waiting":
    case "question":
      // A session blocked on a human still has its turn open, and the ask
      // itself is stamped nowhere — the turn's start is a stable upper
      // bound (the hover note says "for up to"). A `busy` older than
      // `idle` was never cleared (the server died mid-turn) or is absent
      // (older server, file backends): those states are read off message
      // times, so the last activity is their honest bound.
      return (busy && busy >= idle ? busy : 0) || updated;
    case "delegating":
      // The parent's own turn is over, or outranked: what runs is the
      // children's.
      return oldestActiveSince(row.subsessions) || Math.max(busy, idle) || updated;
    case "suspended":
      return stamp(row.time_suspended) || idle || updated;
    case "archived":
      return stamp(row.time_archived) || idle || updated;
    default:
      // idle, interrupted, error: the last turn's end. A session that
      // never ran has none and counts from its last update.
      return idle || updated;
  }
}

// The earliest turn still open among a parent's subsessions in the given
// states — when the parent began reading "Subagents running" (active ones)
// or "Subagent needs …" (blocked ones) (spec/022).
function oldestActiveSince(children, states = ACTIVE_STATES) {
  let oldest = 0;
  for (const child of Array.isArray(children) ? children : []) {
    if (!states.has(String(child?.state || "").toLowerCase())) continue;
    const since = stateSinceMs(child);
    if (since && (!oldest || since < oldest)) oldest = since;
  }
  return oldest;
}

// A state badge (spec/022): the word, how long, and the exact moment for
// the hover. Rows are expected decorated (`stateLabel`, `stateSince`).
// Without a usable stamp the word stands alone — never an invented time —
// and a stamp in the future (a remote server's clock ahead of ours) counts
// as unusable.
function stateBadge(row, now = Date.now()) {
  const label = String(row?.stateLabel || "");
  const since = Number(row?.stateSince) > 0 ? Number(row.stateSince) : 0;
  if (!label || !since || now < since) return { text: label, title: "" };
  const elapsed = formatDuration(now - since);
  const state = row.state;
  // Blocked states count from the turn's start, not from the ask (which
  // is stamped nowhere): say so.
  const bounded = state === "waiting" || state === "question";
  return {
    text: `${label} · ${elapsed}`,
    title: `${label} for ${bounded ? "up to " : ""}${elapsed} · ${bounded ? "turn started" : "since"} ${formatDate(since)}`,
  };
}

// sqlite's reply to a SELECT naming a column the schema lacks ("no such
// column: session_v2.time_idle") — lets a query drop its optional columns
// on an older database instead of failing (spec/022).
function isMissingColumnError(error, columns) {
  const match = /no such column: (?:\w+\.)?(\w+)/.exec(String(error?.message || ""));
  return !!match && columns.includes(match[1]);
}

function formatTokens(tokens) {
  const total = sumTokens(tokens);
  return total ? total.toLocaleString() : "";
}

// Numeric total of a usage payload (or a bare number) — input, output,
// reasoning, and cache reads/writes all count.
function sumTokens(tokens) {
  const numbers = [];
  if (tokens && typeof tokens === "object") {
    const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
    numbers.push(tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write);
  } else {
    numbers.push(tokens);
  }
  return numbers.map(Number).filter(Number.isFinite).reduce((sum, value) => sum + value, 0);
}

// Compact token counts, TUI-style: 283,200 -> "283.2K", 21,172,131 -> "21.2M".
function compactTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "";
  const compact = (divisor, suffix) => `${(n / divisor).toFixed(1).replace(/\.0$/, "")}${suffix}`;
  if (n >= 1000000) return compact(1000000, "M");
  if (n >= 1000) return compact(1000, "K");
  return String(n);
}

// Context-window usage of the latest assistant step — TUI parity: that
// step's token sum against the model's context limit, e.g. "283.2K (28%)".
// `tokens` comes from the last completed step (listing payload or
// session.step.ended event); `models` is the picker's list, which carries
// limit.context. Without a known limit only the compact count renders.
function contextUsage(tokens, modelRef, models) {
  const used = sumTokens(tokens);
  if (!used) return null;
  const model = Array.isArray(models)
    ? models.find(
        (entry) => entry?.id && modelRef?.id && entry.id === modelRef.id && entry.providerID === modelRef.providerID,
      )
    : null;
  const window = Number(model?.limit?.context) || 0;
  const percent = window ? Math.min(999, Math.round((used / window) * 100)) : null;
  return {
    used,
    window,
    percent,
    label: percent === null ? compactTokens(used) : `${compactTokens(used)} (${percent}%)`,
  };
}

function formatTokensFromRow(row) {
  const total = [
    row.tokens_input,
    row.tokens_output,
    row.tokens_reasoning,
    row.tokens_cache_read,
    row.tokens_cache_write,
  ]
    .map(Number)
    .filter(Number.isFinite)
    .reduce((sum, value) => sum + value, 0);
  return compactTokens(total);
}

function displayDirectory(directory, vaultRoot) {
  if (!directory) return "";
  if (directory === vaultRoot) return ".";
  return directory.startsWith(`${vaultRoot}${path.sep}`)
    ? path.relative(vaultRoot, directory)
    : directory;
}

// Values and list items may be inline JSON — this is how nested config
// (mcp servers, permissions rules, skill installs) is spelled in the
// simple line format. Anything that does not parse stays a plain string,
// so existing blocks are unaffected.
function parseConfigValue(value) {
  const text = String(value || "").trim();
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

// Values inside the `opencode:` section target a JSON file, so they parse
// as JSON whenever they can — `true`, `2000`, `"quoted"`, arrays, objects —
// and as plain text otherwise (`build`, `zai/glm-5.3`). Quote a value that
// should stay a string.
function parseOpenCodeValue(value) {
  const text = String(value ?? "").trim();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// Columns of leading whitespace, a tab counting as four — only the order
// of indents matters, so any consistent style works.
function lineIndent(rawLine) {
  let width = 0;
  for (const char of /^[ \t]*/.exec(rawLine)[0]) width += char === "\t" ? 4 : 1;
  return width;
}

// Parses the lines more indented than `parentIndent` as an object or a
// list (spec/018). `state.index` walks `lines` and stops at the first
// line that is not more indented. `key: value` is a scalar; `key:` with
// nothing after it takes the lines beneath it as a nested block; `- item`
// lines form a list.
function parseIndentedValue(lines, state, parentIndent) {
  const first = lines[state.index];
  if (first && first.indent > parentIndent && first.text.startsWith("- ")) {
    const items = [];
    while (
      state.index < lines.length &&
      lines[state.index].indent > parentIndent &&
      lines[state.index].text.startsWith("- ")
    ) {
      items.push(parseOpenCodeValue(lines[state.index].text.slice(2)));
      state.index += 1;
    }
    return items;
  }
  const object = {};
  while (state.index < lines.length && lines[state.index].indent > parentIndent) {
    const { indent, text } = lines[state.index];
    state.index += 1;
    const at = text.indexOf(":");
    if (at <= 0) continue;
    const key = text.slice(0, at).trim();
    const value = text.slice(at + 1).trim();
    if (!key) continue;
    if (value !== "") {
      object[key] = parseOpenCodeValue(value);
    } else {
      const next = lines[state.index];
      object[key] = next && next.indent > indent ? parseIndentedValue(lines, state, indent) : {};
    }
  }
  return object;
}

// Parses ```vibed block config: a JSON object, or simple
// "key: value" lines with optional "- item" lists (e.g. dirs). The one
// nested form is the `opencode:` section (spec/018): the lines indented
// beneath it build an OpenCode config object. Indentation matters only
// there — everywhere else lines are trimmed, as before.
function parseBlockConfig(source) {
  const text = String(source || "").trim();
  if (!text) return {};
  if (text.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`invalid JSON config: ${error.message}`);
    }
    return mergeDirAlias(parsed);
  }
  // Meaningful lines with their indent — blanks and `#` comments dropped.
  const lines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    lines.push({ indent: lineIndent(rawLine), text: trimmed });
  }
  const config = {};
  let currentList = null;
  const state = { index: 0 };
  while (state.index < lines.length) {
    const { indent, text: line } = lines[state.index];
    state.index += 1;
    if (line.startsWith("- ")) {
      if (currentList) currentList.push(parseConfigValue(line.slice(2)));
      continue;
    }
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "opencode" && value === "") {
      // The lines beneath build the OpenCode config object; a repeated
      // `opencode:` opener adds to it.
      const parsed = parseIndentedValue(lines, state, indent);
      if (Array.isArray(parsed)) {
        config.opencode = parsed; // reported as a config error downstream
      } else {
        config.opencode = Object.assign(isPlainObject(config.opencode) ? config.opencode : {}, parsed);
      }
      currentList = null;
    } else if (value === "") {
      currentList = [];
      config[key] = currentList;
    } else {
      currentList = null;
      config[key] = parseConfigValue(value);
    }
  }
  return mergeDirAlias(config);
}

// `dir:` is an alias for `dirs:` — the singular reads naturally for one
// directory (`dir: ~/spaces/my-project`) and takes the same values (a
// string or a list). Both keys may appear in one block: their entries
// merge, deduped, `dirs` first. Everything downstream (listing, notices,
// new-session, copy-as-block, widget mode) reads the canonical `dirs`.
function mergeDirAlias(config) {
  if (!isPlainObject(config) || config.dir === undefined) return config;
  const entries = (value) =>
    (Array.isArray(value) ? value : [value]).map((entry) => String(entry || "").trim()).filter(Boolean);
  const { dir, ...rest } = config;
  return { ...rest, dirs: [...new Set([...entries(rest.dirs), ...entries(dir)])] };
}

// ---------------------------------------------------------------------------
// Block authoring (spec/008). Everything here is pure so the smoke test can
// exercise it outside Obsidian: key metadata (autocomplete popup), block
// composition (insert modal + copy-as-block), and cursor-line analysis (the
// EditorSuggest trigger).
// ---------------------------------------------------------------------------

// Every key a vibed block understands, with the one-line description the
// autocomplete popup shows. Ordered: dashboard options, then ephemeral
// session-config keys, then root-state session-config keys.
const VIBED_BLOCK_KEYS = [
  { key: "connector", detail: "Connector name (e.g. claude, codex-2); omit for the default" },
  { key: "dirs", detail: "Directories to list (list); `~` expands, trailing `/*` = whole subtree" },
  { key: "dir", detail: "Alias for dirs — one directory (or a list); merges with dirs when both appear" },
  { key: "basedir", detail: "Prefix for relative dirs; cards show paths relative to it" },
  { key: "sessions", detail: "Explicit session ids (list) — renders a clean pinned widget" },
  { key: "tags", detail: "Only sessions whose note carries all of these tags" },
  { key: "archived", detail: "Include archived sessions (true) — hidden by default" },
  { key: "layout", detail: "cards (default) or table" },
  { key: "pageSize", detail: "Sessions per page (number)" },
  { key: "title", detail: "Optional heading above the dashboard" },
  { key: "model", detail: "Session config: provider/model[#variant] prefilled on new sessions" },
  { key: "agent", detail: "Session config: agent used by sessions started from this block" },
  { key: "permissions", detail: "Session config: permission rules (JSON), applied at session create" },
  { key: "environment", detail: "Session config: env vars (JSON), applied at session create" },
  { key: "opencode", detail: "OpenCode config generator: indented opencode.json keys below — applied via Tools → Sync OpenCode config" },
  { key: "skills", detail: "Session config: skill sources / {id, install} entries (list)" },
  { key: "mcp", detail: "Deprecated — declare it under opencode: instead. Desired MCP servers (JSON) — {\"servers\": {name: {…}}}" },
  { key: "commands", detail: "Deprecated — declare it under opencode: instead. Desired commands (JSON)" },
  { key: "agents", detail: "Deprecated — declare it under opencode: instead. Desired subagents (JSON)" },
  { key: "providers", detail: "Deprecated — declare it under opencode: instead. Desired providers (JSON)" },
  { key: "references", detail: "Deprecated — declare it under opencode: instead. Named local dirs / Git repos as external context (JSON) — {name: path | {repository, branch}}" },
  { key: "default_agent", detail: "Deprecated — declare it under opencode: instead. Default agent for the working directory" },
];

// `tags:` values arrive as arrays or comma strings — one normalized shape.
function normalizeTagList(value) {
  const source = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(source.map((tag) => String(tag || "").trim()).filter(Boolean))];
}

// Boolean block flags arrive as real booleans (JSON config) or bare words
// (`archived: true` in the simple format parses to the string "true").
function blockFlag(value) {
  return value === true || value === 1 || String(value).toLowerCase() === "true";
}

// Composes a vibed block body (simple `key: value` format) from a config
// object. Only keys with content are emitted — blocks stay minimal; lists
// become `key:` + indented `- item` lines. `extraLines` are appended
// verbatim (the insert modal's escape hatch for keys without a field).
// `comment` becomes a `# …` line, skipped by the parser — copy-as-block uses
// it to preserve filter criteria the block DSL cannot express.
function composeVibedBlock(config = {}) {
  const lines = [];
  const scalar = (key, value) => {
    const text = String(value ?? "").trim();
    if (text) lines.push(`${key}: ${text}`);
  };
  const list = (key, items) => {
    const clean = [...new Set((items || []).map((item) => String(item || "").trim()).filter(Boolean))];
    if (!clean.length) return;
    lines.push(`${key}:`);
    for (const item of clean) lines.push(`  - ${item}`);
  };
  scalar("connector", config.connector);
  scalar("basedir", config.basedir);
  if (blockFlag(config.archived)) scalar("archived", "true");
  list("dirs", config.dirs);
  list("tags", normalizeTagList(config.tags));
  list("sessions", config.sessions);
  if (String(config.layout || "").trim().toLowerCase() === "table") scalar("layout", "table");
  const pageSize = Number(config.pageSize);
  if (Number.isFinite(pageSize) && pageSize > 0) scalar("pageSize", pageSize);
  scalar("title", config.title);
  scalar("model", config.model);
  scalar("agent", config.agent);
  for (const line of Array.isArray(config.extraLines) ? config.extraLines : [config.extraLines]) {
    const text = String(line || "").trimEnd();
    if (text.trim()) lines.push(text);
  }
  if (config.comment) lines.push(`# ${String(config.comment).trim()}`);
  return lines.join("\n");
}

// Cursor-line analysis for editor autocomplete: given the line text and
// cursor column, classifies the position as a key name (`conn|`), a key
// value (`connector: cl|`), or a list item (`- ~/spa|` under a `key:` owner
// line). Returns the replacement range for a suggestion plus a partial
// query, or null when there is nothing sensible to complete.
function analyzeVibedLine(line, ch) {
  const text = String(line || "");
  const before = text.slice(0, ch);
  const listMatch = /^(\s*-\s?)/.exec(before);
  if (listMatch) {
    const start = listMatch[1].length;
    return { kind: "list", key: null, start, end: ch, query: before.slice(start).trim() };
  }
  const valueMatch = /^\s*([\w-]+)\s*:(.*)$/.exec(before);
  if (valueMatch) {
    const value = valueMatch[2];
    const trimmed = value.replace(/^\s+/, "");
    return {
      kind: "value",
      key: valueMatch[1],
      start: ch - trimmed.length,
      end: ch,
      query: trimmed.trim(),
    };
  }
  const wordStart = before.search(/[\w-]+$/);
  const start = wordStart === -1 ? ch : wordStart;
  return { kind: "key", key: null, start, end: ch, query: before.slice(start) };
}

// True when the line at `index` is a direct child of an `opencode:` opener
// (spec/018): the nearest less-indented line above is that opener. The
// direct children are OpenCode config keys, a different suggestion set.
function inOpenCodeSection(lines, index) {
  const line = lines[index];
  if (line === undefined || lineIndent(line) === 0) return false;
  for (let i = index - 1; i >= 0; i -= 1) {
    const text = lines[i].trim();
    if (!text || text.startsWith("#")) continue;
    if (lineIndent(lines[i]) >= lineIndent(line)) continue;
    return /^opencode\s*:\s*$/.test(text);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Agent reference (spec/008). The canonical vibed-block cheatsheet ships
// inside the plugin; the "Save AI agent reference" command writes or updates
// it in any vault folder, so individual vaults never hand-maintain a copy.
// Keep in sync with AGENTS.md in the repo when the block DSL changes.
// ---------------------------------------------------------------------------

const AGENT_REFERENCE_BEGIN = "<!-- vibed:begin";
const AGENT_REFERENCE_END = "<!-- vibed:end -->";
const AGENT_REFERENCE_VERSION_TOKEN = "__VERSION__";

const AGENT_REFERENCE_MD = `## Vibed — agent reference

_Vibed ${AGENT_REFERENCE_VERSION_TOKEN} (Obsidian plugin)._ This vault renders agent-session dashboards through fenced \`vibed\` code blocks. When editing notes here you can create or edit these blocks; the syntax follows. A block body is simple \`key: value\` lines (lists as indented \`- item\` lines) or one JSON object; \`#\` lines are comments.

Directory dashboard — one card per session, click to open the live chat:

\`\`\`vibed
connector: opencode
dirs:
  - ~/spaces/my-project
\`\`\`

Pinned session — with only \`sessions:\` the block renders a clean widget (no toolbar):

\`\`\`vibed
sessions:
  - ses_abc123def456
\`\`\`

Session-configuring block — \`model\`/\`agent\` prefill new sessions; \`opencode:\` generates the directory's OpenCode config (\`.opencode/opencode.json\`), applied through the dashboard's Tools menu → Sync OpenCode config, never silently:

\`\`\`vibed
model: zai/glm-5.3
agent: build
opencode:
  mcp:
    servers:
      kangram:
        type: remote
        url: https://example.com/mcp
  instructions:
    - AGENTS.md
skills:
  - ./skills/analysis
\`\`\`

**Options:** \`connector\` (name), \`dirs\` (list; \`~\` expands locally, a trailing \`/*\` matches the whole subtree; \`dir\` is an alias for a single directory — merged with \`dirs\` when both appear), \`basedir\` (prefix for relative \`dirs\`), \`sessions\` (id list), \`tags\` (list — only sessions whose note carries all of them), \`archived\` (true — include archived sessions, hidden by default), \`layout\` (\`cards\`|\`table\`), \`pageSize\`, \`title\`.

**Session-config keys:** \`model\` (\`provider/model[#variant]\`), \`agent\`, \`permissions\`, \`environment\` (ephemeral — prefill/create-time only, never written to disk); \`opencode\` (an OpenCode config object: any \`opencode.json\` key, written indented beneath \`opencode:\`; values parse as JSON when they can and as text otherwise; the sync tool replaces each declared top-level key in the file and keeps every other key); \`skills\` (skill sources, or \`{id, install}\` entries that run installers on consent). Deprecated — declare them under \`opencode:\` instead — \`mcp\` (servers under \`servers\`; the unwrapped legacy form is accepted and normalized), \`commands\`, \`agents\`, \`providers\`, \`references\`, \`default_agent\`: still applied by the session-start consent dialogue. Never put secrets in blocks — use OpenCode's \`{env:VAR}\` substitution. The deprecated per-key form, for reference:

\`\`\`vibed
mcp: {"servers": {"kangram": {"type": "remote", "url": "https://example.com/mcp"}}}
\`\`\`

**Related facts:**

- Session notes are ordinary vault files attached by \`session: <id>\` frontmatter (plus optional \`connector:\`); the notes folder defaults to \`vibed-notes/\`. Tags on a note are the session's tags.
- Markdown links open chats: \`[label](obsidian://vibed?sessionId=ses_…)\` — add \`&connector=<name>\` for non-default connectors.
- Inside Obsidian, \`Vibed: Insert session dashboard block\` builds a block via a form, and autocomplete works inside every \`vibed\` fence.`;

// Merges a reference section (markers included) into an existing AGENTS.md:
// replaces the previous managed section when markers exist, appends when the
// file has content but no section, and creates a fresh file otherwise. The
// user's own content outside the markers is never touched.
function applyAgentReference(existing, section) {
  const text = String(existing || "");
  const beginIndex = text.indexOf(AGENT_REFERENCE_BEGIN);
  const endIndex = text.indexOf(AGENT_REFERENCE_END);
  if (beginIndex !== -1 && endIndex !== -1 && endIndex > beginIndex) {
    return text.slice(0, beginIndex) + section + text.slice(endIndex + AGENT_REFERENCE_END.length);
  }
  if (!text.trim()) return `${section}\n`;
  return `${text.replace(/\s+$/, "")}\n\n${section}\n`;
}

// ---------------------------------------------------------------------------
// Help page (spec/013). One user-facing guide, rendered as markdown in a
// dedicated view; examples use `yaml` fences on purpose — a `vibed` fence
// here would mount a live dashboard inside the help page.
// ---------------------------------------------------------------------------

const VIBED_HELP_MD = `# Vibed quick start

_Vibed ${AGENT_REFERENCE_VERSION_TOKEN}_ browses your AI coding-agent sessions inside Obsidian: **OpenCode v2** with live streaming and chat, plus read-only transcripts for OpenCode v1, Claude Code, Codex, and Cursor.

Open the **OpenCode Sessions** view anytime from the ribbon (messages-square icon — two speech bubbles) or the command palette. Everything below lives in your notes.

## Widgets — a dashboard in any note

A widget is a code fence with the language \`vibed\`. Type it by hand, paste an example, or use the command palette → **Vibed: Insert session dashboard block** (a form with live preview). Autocomplete for keys and values works inside every \`vibed\` fence.

### 1. The simplest widget

Empty body — lists sessions of the default connector's configured directories:

\`\`\`\`yaml
\`\`\`vibed
\`\`\`
\`\`\`\`

That's already a live dashboard: click a card to open the chat, click a session id to copy it.

### 2. Pick directories — the option you'll use most

\`\`\`\`yaml
\`\`\`vibed
dirs:
  - ~/spaces/my-project
  - ~/spaces/monorepo/*
\`\`\`
\`\`\`\`

\`~\` expands to your home folder. A trailing \`/*\` matches the directory **plus everything beneath it** (a whole monorepo in one widget). Without \`dirs\`, the connector's directories from Settings are used. For a single directory, \`dir: ~/spaces/my-project\` is shorthand — it accepts the same values and merges with \`dirs\` when a block has both.

### 3. Shape the widget

\`\`\`yaml
title: My work
layout: table
pageSize: 20
\`\`\`

- \`title\` — a heading above the dashboard
- \`layout\` — \`cards\` (default) or \`table\` (compact)
- \`pageSize\` — sessions per page (default: the plugin setting)

### 4. Multiple connectors

\`\`\`yaml
connector: claude
dirs:
  - ~/spaces/my-project
\`\`\`

Connectors are named in Settings → Vibed (e.g. a second OpenCode server, or a Claude Code transcript root). Omit the key to use the default.

### 5. Pin specific sessions

\`\`\`\`yaml
\`\`\`vibed
sessions:
  - ses_abc123def456
  - ses_def456abc123
\`\`\`
\`\`\`\`

With only \`sessions:\` the block renders a clean widget — just the cards, no toolbar. Missing ids show as dashed "(not found)" cards. Copy ids from any dashboard (click the id) or the chat's ⋮ menu.

### 6. Filter by tags

\`\`\`yaml
tags:
  - deep-work
\`\`\`

Tags come from session notes — open a chat and hit the sticky-note button to create one; its frontmatter tags become the session's tags. A session matches when its note carries **all** listed tags.

### 7. Show archived sessions

\`\`\`yaml
archived: true
\`\`\`

Archived sessions (and \`opencode run --archived\` CI runs) are hidden by default, like the OpenCode TUI. Combine with the filter box \`is:archived\` to see only those.

### 8. Relative dirs

\`\`\`yaml
basedir: ~/spaces
dirs:
  - loomp-os
  - tools/*
\`\`\`

\`basedir\` is the prefix for relative \`dirs\`; cards show paths relative to it.

## Configuring the sessions a widget starts

Beyond listing, a block can configure new sessions created from it:

\`\`\`\`yaml
\`\`\`vibed
dirs:
  - ~/spaces/my-project
model: zai/glm-5.3
agent: build
\`\`\`
\`\`\`\`

- \`model\` (\`provider/model[#variant]\`) and \`agent\` prefill the draft's selectors
- \`permissions\` (JSON) and \`environment\` (JSON) apply at create time only

"Root state" keys — \`skills\`, \`mcp\`, \`commands\`, \`agents\`, \`providers\`, \`references\`, \`default_agent\` — are the **legacy per-key form** (deprecated; see below): at session start vibed diffs them against the live OpenCode config and asks for consent before installing anything. Never put secrets in blocks; use OpenCode's \`{env:VAR}\` substitution.

### Generate the directory's OpenCode config

\`opencode:\` is a generator for the directory's \`.opencode/opencode.json\`. Beneath it, indented, go OpenCode's own config keys — exactly as they appear in that file:

\`\`\`\`yaml
\`\`\`vibed
dirs:
  - ~/spaces/my-project
opencode:
  mcp:
    servers:
      kangram:
        type: remote
        url: https://kangram.app/mcp
  instructions:
    - AGENTS.md
  model: zai/glm-5.3
\`\`\`
\`\`\`\`

- Every key of \`opencode.json\` works; autocomplete offers the current ones
- A value is JSON when it parses (\`true\`, \`2000\`, \`"quoted"\`, \`[…]\`, \`{…}\`) and plain text otherwise — so quote a value that must stay a string
- \`key:\` with nothing after it opens a nested block; \`- item\` lines beneath a key make a list
- Nothing is written behind your back. While the block's config differs from the file, the dashboard shows a warning with a **Sync** button, and the toolbar's **hammer** menu has the same tool (**Sync OpenCode config…**). It shows each directory's file **Current** vs **After apply** side by side — each declared key replaces that key in the file, every other key is kept — with an **Apply** button. Starting a session from an out-of-sync block shows a notice pointing at the tool.

### MCP servers

MCP servers are an \`mcp\` key with every server under \`servers\` — each one is either **remote** (a URL) or **local** (a command):

\`\`\`\`yaml
\`\`\`vibed
dirs:
  - ~/spaces/my-project
opencode:
  mcp:
    servers:
      kangram:
        type: remote
        url: https://kangram.app/mcp
      context7:
        type: local
        command: ["npx", "-y", "@upstash/context7-mcp"]
        environment:
          API_KEY: "{env:MY_KEY}"
\`\`\`
\`\`\`\`

- A remote server takes a \`url\` (optionally \`headers\`); a local one takes a \`command\` list and an optional \`environment\`
- Apply it with the sync tool (above); the server reloads its config on apply
- Once a session is open, the header's **Session environment** button lists the directory's servers with live statuses and connect/disconnect

#### MCP Apps

Some servers attach an interactive **view** to a tool — a chart, a form, a dashboard (the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) extension). OpenCode turns the views on only with its \`mcp_apps\` flag:

\`\`\`\`yaml
\`\`\`vibed
dirs:
  - ~/spaces/my-project
opencode:
  mcp:
    servers:
      charts:
        type: local
        command: ["npx", "-y", "charts-server"]
  experimental:
    mcp_apps: true
\`\`\`
\`\`\`\`

- A call to such a tool then draws its view under the call in the chat: sandboxed (no access to the vault, network limited to the origins the server declares), calling back only into its own server through OpenCode — with the session's permissions, so an approval shows the usual banner
- The raw Input / Output sections stay below the view; the view follows the vault theme
- Tools a server shows only to its view are hidden from the model while the flag is on

### Legacy per-key config (deprecated)

Older blocks declare directory config with single keys — \`mcp\`, \`commands\`, \`agents\`, \`providers\`, \`references\`, \`default_agent\`. They still work: at session start vibed diffs them against the live OpenCode config and asks for consent before writing \`.opencode/opencode.json\`. Prefer \`opencode:\`. \`skills\` stays: besides skill sources it accepts \`{id, install}\` entries, which run installers on consent.

\`\`\`\`yaml
\`\`\`vibed
# deprecated — prefer opencode:
mcp: {"servers": {"kangram": {"type": "remote", "url": "https://kangram.app/mcp"}}}
skills:
  - ./skills/analysis
  - {"id": "deep-research", "install": "npx skills add owner/repo"}
\`\`\`
\`\`\`\`

- Servers written directly under \`mcp\` (\`mcp: {"kangram": {…}}\`) are OpenCode's deprecated V1 shape — OpenCode itself reads them as \`servers\`, and so does vibed

## JSON works too

The body can be one JSON object; \`#\` lines are comments in the simple format:

\`\`\`\`yaml
\`\`\`vibed
{"dirs": ["~/spaces/my-project"], "layout": "table"}
\`\`\`
\`\`\`\`

## The filter box

Every dashboard has a search box speaking a tiny query language:

- \`is:running\` — state (\`running\`, \`waiting\`, \`question\`, \`error\`, \`interrupted\`, \`delegating\`, \`suspended\`, \`archived\`, \`idle\`)
- \`#tag\` — sessions whose note carries the tag
- \`dir:my-project\` — directory substring
- \`model:glm\` — model substring
- \`"two words"\` — title phrase

Combine freely: \`is:running #deep-work model:glm\`. Set a filter, then hit the **copy** toolbar button: \`#tag\` criteria bake into the block's \`tags:\` key; the rest (\`is:\`, \`dir:\`, \`model:\`, text) ride along as an \`# active filter:\` comment — the DSL can't express them, so the pasted block starts unfiltered.

## Chat, in one paragraph

Click any session to open the live chat in a tab — or its picture-in-picture button to open it in a dialogue over whatever you are reading. **+ New session** runs in that dialogue too: pick a directory (when several are configured), write, send; the header's ↗ **Open in separate page** moves the session to a tab with your text and agent/model picks, and closing a dialogue with unsent text keeps it for next time. Approvals and agent questions appear as banners you can answer inline; prompts can **steer** (join the running turn) or **queue** (wait for idle). The ⋮ menu renames and archives the session; subagents nest under their parent and their approval requests surface there too.

## Connectors

Settings → Vibed manages connectors — the local OpenCode v2 server (zero-config), additional OpenCode servers (URL + password), the legacy v1 SQLite database, and the Claude Code / Codex / Cursor transcript roots. Each shows a health check and its capabilities.
`;

// ---------------------------------------------------------------------------
// Dashboard filter query. Tokens: `#tag` (session-note tag), `is:<state>`
// (live state), `dir:<path>` and `model:<name>` (substring over raw and
// formatted values), free text (substring over the session title). Values
// may be quoted (`model:"Sonnet 4.5"`). All criteria AND together; the
// string is the single source of truth — the advanced filter popover and
// tag chips rewrite it, the input parses it.
// ---------------------------------------------------------------------------

function parseFilterQuery(raw) {
  const out = { tags: [], states: [], dirs: [], models: [], phrases: [] };
  const text = String(raw || "");
  let i = 0;
  // Reads a value at the cursor: a "quoted string" or a bare non-space run.
  const readValue = () => {
    if (text[i] === '"') {
      const end = text.indexOf('"', i + 1);
      if (end === -1) {
        const value = text.slice(i + 1).trim();
        i = text.length;
        return value;
      }
      const value = text.slice(i + 1, end);
      i = end + 1;
      return value;
    }
    let j = i;
    while (j < text.length && !/\s/.test(text[j])) j += 1;
    const value = text.slice(i, j);
    i = j;
    return value;
  };
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    if (text[i] === '"') {
      const value = readValue().trim();
      if (value) out.phrases.push(value);
      continue;
    }
    if (text[i] === "#") {
      i += 1;
      const value = readValue();
      if (value) out.tags.push(value);
      continue;
    }
    const prefix = /^(is|dir|model):/i.exec(text.slice(i));
    if (prefix) {
      i += prefix[0].length;
      const value = readValue().trim();
      if (!value) continue; // bare "dir:" while typing — ignored
      const key = prefix[1].toLowerCase();
      if (key === "is") out.states.push(value);
      else if (key === "dir") out.dirs.push(value);
      else out.models.push(value);
      continue;
    }
    const value = readValue();
    if (value) out.phrases.push(value);
  }
  return out;
}

function composeFilterQuery(parts) {
  const needsQuote = (value) => !/^[\w:/.-]+$/.test(value);
  const prefixed = (prefix, value) => (needsQuote(value) ? `${prefix}"${value}"` : `${prefix}${value}`);
  return [
    ...parts.tags.map((tag) => `#${tag}`),
    ...parts.states.map((state) => `is:${state}`),
    ...parts.dirs.map((dir) => prefixed("dir:", dir)),
    ...parts.models.map((model) => prefixed("model:", model)),
    ...parts.phrases.map((phrase) => (needsQuote(phrase) ? `"${phrase}"` : phrase)),
  ].join(" ");
}

// Obsidian tag charset: letters, digits, _, -, / (nested). Everything else
// collapses out — matches what the properties editor would accept.
function sanitizeTagName(value) {
  return String(value || "")
    .replace(/^#+/, "")
    .trim()
    .replace(/[^a-zA-Z0-9_/-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

// Parses the `tags:` value from a raw frontmatter block: flow list
// (`tags: [a, b]`), comma string, or block list (indented `- x` lines).
function parseFrontmatterTags(frontmatter) {
  const lines = String(frontmatter || "").split(/\r?\n/);
  const index = lines.findIndex((line) => /^tags:\s*(.*)$/.test(line));
  if (index === -1) return [];
  const unquote = (value) => value.trim().replace(/^["']|["']$/g, "");
  const inline = lines[index].replace(/^tags:\s*/, "").trim();
  if (inline) {
    const inner = inline.startsWith("[") && inline.endsWith("]") ? inline.slice(1, -1) : inline;
    return inner.split(",").map(unquote).filter(Boolean);
  }
  const tags = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const match = /^(\s+)-\s+(.*)$/.exec(lines[i]);
    if (!match) break;
    const value = unquote(match[2]);
    if (value) tags.push(value);
  }
  return tags;
}

// Replaces (or inserts) the `tags:` key in a raw frontmatter block as a flow
// list; other keys and their formatting are untouched. Written tags are
// pre-sanitized, so bare values are always YAML-safe.
function upsertFrontmatterTags(frontmatter, tags) {
  const lines = String(frontmatter || "").split(/\r?\n/);
  const flow = `tags: [${tags.join(", ")}]`;
  const index = lines.findIndex((line) => /^tags:\s*(.*)$/.test(line));
  if (index === -1) {
    // Right after `session:` — every vibed note carries it.
    lines.splice(Math.min(1, lines.length), 0, flow);
    return lines.join("\n");
  }
  lines[index] = flow;
  let end = index + 1;
  while (end < lines.length && /^\s+-\s+/.test(lines[end])) end += 1;
  lines.splice(index + 1, end - (index + 1));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Snippet session config. A vibed block may carry two groups of keys:
// ephemeral ones (model, agent, permissions, environment) that ride on
// POST /api/session every time, and "root state" ones (skills, commands,
// agents, mcp, providers, references, default_agent) describing the
// desired OpenCode config at the session root. Root state is diffed
// against the live location at session-start time; a diff opens the
// consent dialogue, a match starts silently. Spec: spec/007.
// ---------------------------------------------------------------------------

const SNIPPET_CONFIG_EPHEMERAL_KEYS = ["model", "agent", "permissions", "environment"];
const SNIPPET_CONFIG_ROOT_KEYS = ["default_agent", "agents", "mcp", "providers", "commands", "references", "skills"];
const VIBED_MARKER_KEY = "x-vibed";

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A block's `mcp:` value is OpenCode's config `mcp` object: servers live
// under `servers` (`mcp: {"servers": {"name": {…}}}`). Servers placed
// directly under `mcp` are OpenCode's V1 shape — the config schema still
// accepts them, marked deprecated — and vibed's own docs showed only that
// form until spec/017, so blocks in the vault may be written that way.
// They are not rejected, but they cannot be passed through either: the
// server reports such entries as `mcp.servers.<name>` (verified against
// `GET /api/config`), so a legacy-shaped snippet would never match the
// effective config by path and the gate would offer the same write on every
// start. The unambiguous case (no `servers` key, every value a server
// config) is rewritten to the canonical shape first. Other `mcp` sub-keys
// (`timeout`) pass through untouched.
function normalizeMcpSnippetValue(value) {
  if (!isPlainObject(value) || "servers" in value) return value;
  const entries = Object.values(value);
  const looksLikeServers =
    entries.length &&
    entries.every((entry) => isPlainObject(entry) && ("type" in entry || "command" in entry || "url" in entry));
  return looksLikeServers ? { servers: value } : value;
}

// ---------------------------------------------------------------------------
// OpenCode config generator (spec/018). `opencode:` in a block carries an
// OpenCode config object; the sync tool writes it to
// <dir>/.opencode/opencode.json — never at session start. vibed knows only
// OpenCode's top-level key names (the published schema,
// opencode.ai/config.json, as of 2026-12-07): enough for autocomplete and
// for flagging likely mistakes, while keys OpenCode adds later still pass
// through. Nested values are never validated — OpenCode's loader does that.
// ---------------------------------------------------------------------------

const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";

// Current keys, with the one-line description autocomplete shows.
const OPENCODE_CONFIG_KEYS = [
  { key: "$schema", detail: "JSON schema reference for editor validation" },
  { key: "model", detail: "Default model when no session or agent model is selected" },
  { key: "default_agent", detail: "Default primary agent when no session agent is selected" },
  { key: "agents", detail: "Named built-in agent overrides and custom agent definitions" },
  { key: "permissions", detail: "Ordered tool permission rules" },
  { key: "policies", detail: "Ordered access policies for providers, tools and integrations" },
  { key: "mcp", detail: "MCP server configuration — servers live under `servers`" },
  { key: "skills", detail: "Additional paths or URLs to discover skills from" },
  { key: "commands", detail: "Named slash command definitions" },
  { key: "instructions", detail: "Paths or URLs supplying ambient instructions" },
  { key: "references", detail: "Named local directories or Git repositories as context" },
  { key: "plugins", detail: "Plugin enablement directives and external packages" },
  { key: "providers", detail: "Custom provider configurations and model overrides" },
  { key: "compaction", detail: "Conversation compaction behavior" },
  { key: "websearch", detail: "Web search provider selection" },
  { key: "automations", detail: "Scheduled prompts, shell commands or Code Mode actions" },
  { key: "snapshots", detail: "Enable snapshots for undo and revert" },
  { key: "worktree", detail: "Directory defaults for local worktree creation" },
  { key: "warming", detail: "Keep recently active sessions warm (default: false)" },
  { key: "shell", detail: "Default shell for terminal and shell tool execution" },
  { key: "watcher", detail: "Filesystem watcher configuration" },
  { key: "formatter", detail: "Built-in formatters and overrides" },
  { key: "lsp", detail: "Built-in language servers and overrides" },
  { key: "media", detail: "Media processing configuration" },
  { key: "tool_output", detail: "Tool output truncation thresholds" },
  { key: "share", detail: "Whether sessions may be shared: manually, automatically or never" },
  { key: "username", detail: "Username shown in conversations and used for telemetry" },
  { key: "timezone", detail: "IANA time zone for schedules (default: the server's local zone)" },
  { key: "enterprise", detail: "Enterprise sharing service configuration" },
  { key: "update", detail: "Update checks — global only, project values are ignored" },
  { key: "experimental", detail: "Experimental settings — e.g. mcp_apps: true shows MCP App views" },
];

// Keys OpenCode V2 still reads but marks deprecated (its V1 names), with
// the replacement where one is stated or obvious.
const OPENCODE_DEPRECATED_KEYS = {
  agent: "agents",
  command: "commands",
  provider: "providers",
  reference: "references",
  permission: "permissions",
  plugin: "plugins",
  snapshot: "snapshots",
  autoshare: "share",
  mode: "agents",
  layout: "",
  logLevel: "",
  server: "",
  autoupdate: "",
  disabled_providers: "",
  enabled_providers: "",
  small_model: "",
  subagent_depth: "",
  tools: "",
  attachment: "",
};

// Documented as read from global config only ("Project-level values are
// ignored").
const OPENCODE_GLOBAL_ONLY_KEYS = ["update"];

// How a block-declared key relates to OpenCode's config: flag is "" for a
// current key, "global" for one a project file cannot set, "deprecated"
// for a V1 name, "unknown" for a key vibed's list does not know. `hint`
// names the replacement, when there is one.
function openCodeKeyInfo(key) {
  if (OPENCODE_CONFIG_KEYS.some((entry) => entry.key === key)) {
    return { flag: OPENCODE_GLOBAL_ONLY_KEYS.includes(key) ? "global" : "", hint: "" };
  }
  if (Object.prototype.hasOwnProperty.call(OPENCODE_DEPRECATED_KEYS, key)) {
    return { flag: "deprecated", hint: OPENCODE_DEPRECATED_KEYS[key] };
  }
  const near = OPENCODE_CONFIG_KEYS.map((entry) => entry.key).find((known) => `${known}s` === key);
  return { flag: "unknown", hint: near || "" };
}

function openCodeKeyNote(key) {
  const { flag, hint } = openCodeKeyInfo(key);
  if (flag === "global") return "global only — OpenCode ignores it in project config";
  if (flag === "deprecated") return hint ? `deprecated in OpenCode — use "${hint}"` : "deprecated in OpenCode";
  if (flag === "unknown") return hint ? `not an OpenCode config key — did you mean "${hint}"?` : "not a known OpenCode config key";
  return "";
}

// The sync plan (spec/018 §B): each top-level key the block declares
// replaces the file's value for that key wholesale; every other top-level
// key of the file is kept — nothing is ever removed. A missing file is
// created with the schema reference unless the block sets its own.
// `current` is the parsed file, or anything else when there is none.
function planOpenCodeSync(desired, current) {
  const file = isPlainObject(current) ? current : {};
  const after = { ...file };
  if (!isPlainObject(current) && !Object.prototype.hasOwnProperty.call(desired, "$schema")) {
    after.$schema = OPENCODE_SCHEMA_URL;
  }
  const keys = Object.entries(desired).map(([key, value]) => {
    const present = Object.prototype.hasOwnProperty.call(file, key);
    const kind = !present ? "add" : deepEqual(file[key], value) ? "same" : "replace";
    if (kind !== "same") after[key] = value;
    return { key, kind, note: openCodeKeyNote(key) };
  });
  return { after, keys, inSync: keys.every((entry) => entry.kind === "same") };
}

// Splits pretty-printed JSON (two-space indent) into its top-level
// entries — the opening brace, one block per top-level key, the closing
// brace — so the sync view can highlight the keys that change.
function topLevelJsonBlocks(value) {
  const lines = JSON.stringify(value, null, 2).split("\n");
  const blocks = [{ key: null, lines: [lines[0]] }];
  for (const line of lines.slice(1, -1)) {
    const match = /^ {2}"((?:[^"\\]|\\.)*)":/.exec(line);
    if (match) blocks.push({ key: JSON.parse(`"${match[1]}"`), lines: [] });
    blocks[blocks.length - 1].lines.push(line);
  }
  if (lines.length > 1) blocks.push({ key: null, lines: [lines[lines.length - 1]] });
  return blocks;
}

// How a block declares a config key both ways — under `opencode:` and as a
// legacy per-key root-state key. Two mechanisms then write the same key
// (the session-start gate merges, the sync tool replaces), so it is flagged.
function openCodeOverlapKeys(options) {
  const desired = isPlainObject(options?.opencode) ? Object.keys(options.opencode) : [];
  return desired.filter((key) => SNIPPET_CONFIG_ROOT_KEYS.includes(key) && options[key] !== undefined);
}

// Splits a block's options into the snippet-config shape, or null when the
// block carries none of the recognized keys (the unchanged-UX case).
// Malformed skill entries throw — the caller surfaces a Notice.
function extractSnippetSessionConfig(options) {
  if (!isPlainObject(options)) return null;
  const snippet = { ephemeral: {}, rootState: {}, installs: [] };
  let any = false;
  if (options.opencode !== undefined) {
    if (!isPlainObject(options.opencode)) {
      throw new Error("vibed config: opencode must be an object — write the OpenCode config keys indented beneath `opencode:`");
    }
    snippet.opencode = options.opencode;
    any = true;
  }
  for (const key of SNIPPET_CONFIG_EPHEMERAL_KEYS) {
    if (options[key] === undefined) continue;
    any = true;
    snippet.ephemeral[key] = options[key];
  }
  for (const key of SNIPPET_CONFIG_ROOT_KEYS) {
    if (options[key] === undefined) continue;
    any = true;
    if (key === "skills") {
      const sources = [];
      const entries = Array.isArray(options.skills) ? options.skills : [options.skills];
      for (const entry of entries) {
        if (typeof entry === "string") {
          if (entry.trim()) sources.push(entry.trim());
          continue;
        }
        if (isPlainObject(entry) && typeof entry.install === "string" && entry.install.trim()) {
          snippet.installs.push({
            id: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : null,
            install: entry.install.trim(),
          });
          continue;
        }
        throw new Error("vibed config: skills entries must be source paths/URLs or {id, install} objects");
      }
      if (sources.length) snippet.rootState.skills = sources;
    } else {
      snippet.rootState[key] = key === "mcp" ? normalizeMcpSnippetValue(options.mcp) : options[key];
    }
  }
  return any ? snippet : null;
}

// "provider/model[#variant]" or {providerID, model|id, variant} → the ref
// shape POST /api/session accepts ({id, providerID, variant?}). Null when
// the value is neither.
function normalizeModelRef(value) {
  if (isPlainObject(value)) {
    const model = typeof value.model === "string" ? value.model : typeof value.id === "string" ? value.id : null;
    if (typeof value.providerID === "string" && model) {
      return { id: model, providerID: value.providerID, ...(value.variant ? { variant: String(value.variant) } : {}) };
    }
    return null;
  }
  if (typeof value === "string" && /^[^/#\s]+\/[^#\s]+/.test(value)) {
    const [rest, variant] = value.split("#");
    const [providerID, ...modelParts] = rest.split("/");
    return { id: modelParts.join("/"), providerID, ...(variant ? { variant } : {}) };
  }
  return null;
}

// Deep merge for config documents: objects recurse, everything else
// (arrays included) is replaced by the patch value.
function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value;
  }
  return out;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
}

// GET /api/config returns the discovery chain — ordered documents from the
// global config down to the location itself. Merging them in order yields
// the effective config (later documents override earlier ones).
function mergeConfigChain(entries) {
  let effective = {};
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.type === "document" && isPlainObject(entry.info)) effective = deepMerge(effective, entry.info);
  }
  return effective;
}

// The OpenCode TUI (v2.5) picks a new session's default model client side,
// in this order: the config `model` (the location's config chain — the last
// document that sets it wins) → the last-used model from its state file
// (~/.local/state/opencode/model.json: `recent`, newest first — the first
// entry still listed) → the first listed model. Earlier TUIs put last-used
// first and vibed copied that, so a stale `recent[0]` outranked the config.
// Each candidate must be in the location's model list, as the TUI skips
// models it cannot find. The server's /api/model/default ("the model used
// when a session has no explicit model selection") stands in for the last
// step. The variant is the one last picked for the model (TUI state), else
// the config's, kept only while the model offers it — the TUI's rule.
function resolveDefaultModelRef({ chain = null, serverDefault = null, models = null, state = null } = {}) {
  const list = Array.isArray(models) ? models : null;
  const find = (ref) =>
    ref ? list?.find((m) => m?.id === ref.id && m?.providerID === ref.providerID && m.enabled !== false) : undefined;
  // Without a model list nothing can be checked — candidates pass as-is.
  const listed = (ref) => !!ref && (!list || !!find(ref));
  const persisted = isPlainObject(state?.variants) ? state.variants : {};
  const withVariant = (ref, variant) => {
    const picked = persisted[`${ref.providerID}/${ref.id}`] ?? variant;
    const offered = picked && (!list || (find(ref)?.variants || []).some((v) => v?.id === picked));
    return { id: ref.id, providerID: ref.providerID, ...(offered ? { variant: String(picked) } : {}) };
  };
  // 1. Config `model` — the last chain document that sets it (string or object form).
  let configModel;
  for (const entry of Array.isArray(chain) ? chain : []) {
    if (entry?.type === "document" && isPlainObject(entry.info) && entry.info.model !== undefined) configModel = entry.info.model;
  }
  const configRef = normalizeModelRef(configModel);
  if (listed(configRef)) return withVariant(configRef, configRef.variant);
  // 2. Last used — the first `recent` entry that is still listed.
  for (const recent of Array.isArray(state?.recent) ? state.recent : []) {
    const ref = normalizeModelRef({ providerID: recent?.providerID, model: recent?.modelID });
    if (listed(ref)) return withVariant(ref);
  }
  // 3. The server's default for the location (its own config → fallbacks).
  const fallback = normalizeModelRef(serverDefault);
  return fallback ? withVariant(fallback) : null;
}

// Dot-path helpers over plain objects (config keys never contain dots).
function getPath(object, dotted) {
  let current = object;
  for (const part of String(dotted).split(".")) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

function setPath(object, dotted, value) {
  const parts = String(dotted).split(".");
  let current = object;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!isPlainObject(current[parts[i]])) current[parts[i]] = {};
    current = current[parts[i]];
  }
  current[parts[parts.length - 1]] = value;
}

function deletePath(object, dotted) {
  const parts = String(dotted).split(".");
  let current = object;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!isPlainObject(current)) return;
    current = current[parts[i]];
  }
  if (isPlainObject(current)) delete current[parts[parts.length - 1]];
}

// Subset comparison: only paths the snippet names are considered; extra
// effective keys are irrelevant. `skills` is excluded here — sources use
// subset-of-array semantics (see missingSkillSources).
function diffRootState(desired, effective) {
  const changes = [];
  const walk = (want, have, prefix) => {
    for (const [key, value] of Object.entries(want || {})) {
      const at = prefix ? `${prefix}.${key}` : key;
      const current = isPlainObject(have) ? have[key] : undefined;
      if (isPlainObject(value)) {
        walk(value, isPlainObject(current) ? current : undefined, at);
      } else if (current === undefined) {
        changes.push({ path: at, kind: "add" });
      } else if (!deepEqual(value, current)) {
        changes.push({ path: at, kind: "change" });
      }
    }
  };
  const { skills, ...rest } = desired || {};
  walk(rest, effective, "");
  return changes;
}

// Desired skill sources are satisfied when each is already part of the
// effective `skills` array — never a full-array equality.
function missingSkillSources(sources, effective) {
  const present = Array.isArray(isPlainObject(effective) ? effective.skills : null) ? effective.skills.map(String) : [];
  return (sources || []).filter((source) => !present.includes(String(source)));
}

function normalizeInstallCommand(command) {
  return String(command || "").replace(/\s+/g, " ").trim();
}

// An install entry is satisfied when its declared skill id is listed for
// the location, or — with no declared id — when the learned manifest says
// the exact command produced skills that are all still listed. Unknown
// commands (first use, or edited since) read as unsatisfied: the check is
// read-only and must never execute anything.
function checkSkillInstalls(installs, skillIds, manifest) {
  const entries = Array.isArray(manifest?.installs) ? manifest.installs : [];
  return (installs || []).map((entry) => {
    if (entry.id) return { ...entry, satisfied: skillIds.has(entry.id) };
    const learned = entries.find(
      (item) =>
        typeof item?.command === "string" &&
        normalizeInstallCommand(item.command) === normalizeInstallCommand(entry.install),
    );
    const ids = Array.isArray(learned?.ids) ? learned.ids.map(String) : [];
    const satisfied = !!learned && ids.length > 0 && ids.every((id) => skillIds.has(id));
    return { ...entry, satisfied, learnedIds: ids.length ? ids : null };
  });
}

// The single config file vibed ever writes: the highest-precedence slot of
// the session root, plus the vibed-owned learned-install manifest.
function localOpenCodeConfigPath(directory) {
  return path.join(directory, ".opencode", "opencode.json");
}

function skillManifestPath(directory) {
  return path.join(directory, ".opencode", "vibed.json");
}

// JSONC or otherwise-unparseable files surface as parseError — the applier
// refuses to merge into those rather than clobbering them.
function readLocalOpenCodeConfig(directory) {
  const file = localOpenCodeConfigPath(directory);
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { config: null, existed: false, parseError: null };
  }
  try {
    const config = JSON.parse(raw);
    return isPlainObject(config)
      ? { config, existed: true, parseError: null }
      : { config: null, existed: true, parseError: "root is not an object" };
  } catch (error) {
    return { config: null, existed: true, parseError: error.message };
  }
}

function writeLocalOpenCodeConfig(directory, config) {
  fs.mkdirSync(path.dirname(localOpenCodeConfigPath(directory)), { recursive: true });
  fs.writeFileSync(localOpenCodeConfigPath(directory), `${JSON.stringify(config, null, 2)}\n`);
}

// One directory's sync status (spec/018): the plan against the local file,
// or `error` when the file exists but cannot be parsed — such files are
// reported and never written.
function openCodeSyncStatus(directory, desired) {
  const local = readLocalOpenCodeConfig(directory);
  if (local.existed && local.parseError) {
    return { directory, plan: null, current: null, error: `${local.parseError} — JSONC files must be synced by hand` };
  }
  return { directory, plan: planOpenCodeSync(desired, local.config), current: local.config, error: null };
}

// Home-relative path for notices and tool headers.
function shortDirectory(directory) {
  const home = os.homedir();
  return directory === home || directory.startsWith(`${home}${path.sep}`)
    ? `~${directory.slice(home.length)}`
    : directory;
}

function readSkillManifest(directory) {
  try {
    const parsed = JSON.parse(fs.readFileSync(skillManifestPath(directory), "utf8"));
    const installs = Array.isArray(parsed?.installs)
      ? parsed.installs.filter((item) => item && typeof item.command === "string")
      : [];
    return { installs };
  } catch {
    return { installs: [] };
  }
}

function writeSkillManifest(directory, manifest) {
  fs.mkdirSync(path.dirname(skillManifestPath(directory)), { recursive: true });
  fs.writeFileSync(skillManifestPath(directory), `${JSON.stringify(manifest, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// HTTP transport. Node's http/https modules instead of fetch: the v2 server
// does not send CORS headers, and the Obsidian renderer enforces CORS on
// fetch/EventSource — so browser-network APIs cannot reach localhost:port.
// Node sockets bypass CORS entirely (plugin is desktop-only anyway).
// ---------------------------------------------------------------------------

function nodeRequest(url, options = {}) {
  const { method = "GET", headers = {}, body, timeoutMs = 15000 } = options;
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const requestHeaders = { ...headers };
    if (body !== undefined) requestHeaders["content-length"] = String(Buffer.byteLength(body));
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: requestHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout: ${method} ${url}`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// Minimal SSE client over a Node socket: parses `data:` frames, ignores
// comments (the server's `: heartbeat` keepalives), and fails if the stream
// goes silent past idleTimeoutMs so the caller can reconnect.
class NodeSSE {
  constructor(url, options = {}) {
    const { headers = {}, idleTimeoutMs = 45000 } = options;
    this.url = url;
    this.headers = headers;
    this.idleTimeoutMs = idleTimeoutMs;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.readyState = 0;
    this.closed = false;
    this.req = null;
    this.idleTimer = null;
    this.buffer = "";
    this._start();
  }

  _start() {
    let parsed;
    try {
      parsed = new URL(this.url);
    } catch (error) {
      this._fail(error);
      return;
    }
    const transport = parsed.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: { ...this.headers, accept: "text/event-stream", "cache-control": "no-cache" },
      },
      (res) => {
        if (this.closed) {
          res.destroy();
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          this._fail(new Error(`SSE ${res.statusCode} for ${this.url}`));
          return;
        }
        this.readyState = 1;
        this._touchIdle();
        if (this.onopen) this.onopen({});
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (this.closed) return;
          this._touchIdle();
          this.buffer += chunk;
          let index;
          while ((index = this.buffer.indexOf("\n")) !== -1) {
            const line = this.buffer.slice(0, index).replace(/\r$/, "");
            this.buffer = this.buffer.slice(index + 1);
            if (line.startsWith("data:")) {
              let payload = line.slice(5);
              if (payload.startsWith(" ")) payload = payload.slice(1);
              if (this.onmessage) this.onmessage({ data: payload });
            }
          }
        });
        res.on("end", () => this._fail(new Error("event stream ended")));
        res.on("error", (error) => this._fail(error));
      },
    );
    req.on("error", (error) => this._fail(error));
    this.req = req;
    req.end();
  }

  _touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this._fail(new Error(`no data for ${this.idleTimeoutMs}ms (heartbeat lost)`));
    }, this.idleTimeoutMs);
  }

  _fail(error) {
    if (this.closed) return;
    this.close();
    if (this.onerror) this.onerror(error);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.req) {
      this.req.destroy();
      this.req = null;
    }
  }
}

// ---------------------------------------------------------------------------
// OpenCode v2 API client (released v2 servers). Discovers the local server
// from ~/.local/state/opencode/service.json, then talks to /api/* with Basic
// auth.
// ---------------------------------------------------------------------------

class OpenCodeClient {
  // `connector` is the shared mutable connector entry ({ id, kind, name,
  // enabled, config }) — URL/password config edits apply without recreating
  // the client.
  constructor(connector) {
    this.connector = connector;
    this.endpoint = null;
    this.endpointAt = 0;
    this.healthInfo = null;
    // Payload dialects learned on first use (spec/009): the command
    // endpoint renamed its body between server generations, and the MCP
    // per-server actions moved off /api/experimental/….
    this.commandShape = null;
    this.mcpActionPrefix = null;
    this.mcpAppPrefix = null;
  }

  invalidate() {
    this.endpoint = null;
    this.endpointAt = 0;
  }

  static async probe(baseUrl, password, timeoutMs = 2500) {
    try {
      const headers = { accept: "application/json" };
      if (password) headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
      // Released v2 servers identify themselves via /api/info ({version,
      // pid, urls}); the beta /api/health probe no longer exists.
      const res = await nodeRequest(`${baseUrl.replace(/\/+$/, "")}/api/info`, { headers, timeoutMs });
      if (res.status !== 200) return null;
      const body = JSON.parse(res.body || "null");
      return body && body.version ? body : null;
    } catch {
      return null;
    }
  }

  async resolve(force = false) {
    if (!force && this.endpoint && Date.now() - this.endpointAt < ENDPOINT_CACHE_MS) {
      return this.endpoint;
    }
    const settings = this.connector.config;
    const overrideUrl = String(settings.apiBaseUrl || "").trim().replace(/\/+$/, "");
    const overridePassword = String(settings.apiPassword || "").trim();
    const candidates = [];
    if (overrideUrl) {
      // An explicit URL is authoritative: no silent fallback to a local
      // server when the remote one is unreachable (multi-connector setups
      // would otherwise collapse two connectors onto one server).
      candidates.push({ baseUrl: overrideUrl, password: overridePassword, override: true });
    } else {
      const registration = readJsonFile(serviceRegistrationFile());
      if (registration && registration.url) {
        candidates.push({
          baseUrl: String(registration.url).replace(/\/+$/, ""),
          password: overridePassword || String(registration.password || ""),
        });
      }
      const config = readJsonFile(serviceConfigFile());
      const fallbackPassword = overridePassword || String((config && config.password) || "");
      candidates.push({ baseUrl: "http://127.0.0.1:49374", password: fallbackPassword });
      candidates.push({ baseUrl: "http://127.0.0.1:4096", password: fallbackPassword });
    }
    for (const candidate of candidates) {
      const health = await OpenCodeClient.probe(candidate.baseUrl, candidate.password);
      if (health) {
        this.endpoint = candidate;
        this.endpointAt = Date.now();
        this.healthInfo = health;
        return candidate;
      }
    }
    throw new Error(
      overrideUrl
        ? `OpenCode v2 server not reachable at ${overrideUrl}`
        : "OpenCode v2 server not found (no /api/info responded)",
    );
  }

  async request(pathname, options = {}) {
    const { method = "GET", body, timeoutMs = 15000 } = options;
    const endpoint = await this.resolve();
    const headers = { accept: "application/json" };
    if (endpoint.password) {
      headers.authorization = `Basic ${Buffer.from(`opencode:${endpoint.password}`).toString("base64")}`;
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    let res;
    try {
      res = await nodeRequest(`${endpoint.baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeoutMs,
      });
    } catch (error) {
      this.invalidate();
      throw error;
    }
    if (res.status === 401) this.invalidate();
    if (res.status < 200 || res.status >= 300) {
      const detail = res.body ? ` — ${res.body.slice(0, 200)}` : "";
      const error = new Error(`${res.status}${detail}`);
      // Callers that show a server's own words (an MCP App refusal is
      // `403 {message}`) read these instead of parsing the message.
      error.status = res.status;
      error.body = res.body;
      throw error;
    }
    if (res.status === 204) return null;
    const contentType = String(res.headers["content-type"] || "");
    return contentType.includes("json") ? JSON.parse(res.body || "null") : res.body;
  }

  health() {
    return this.request("/api/info", { timeoutMs: 4000 });
  }

  session(sessionId) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}`);
  }

  // Full session list (used when the local database is unavailable — e.g.
  // remote servers). The endpoint is cursor-paginated (newest 50 by
  // default); follow cursor.next until exhausted so directory filtering —
  // including subtree globs — sees the whole tree, like the TUI does.
  // Each item: id, title, agent, model, cost, tokens, time{…},
  // location{directory}. `archived=false` excludes archived sessions (the
  // TUI default); omitting the param returns both (spec/012).
  async listSessions(options = {}) {
    const pageSize = 500;
    const data = [];
    let cursor = null;
    // Hard cap (30k sessions) guards against a server that keeps paging.
    for (let page = 0; page < 60; page += 1) {
      const query = new URLSearchParams({ limit: String(pageSize) });
      if (!options.includeArchived) query.set("archived", "false");
      if (cursor) query.set("cursor", cursor);
      const response = await this.request(`/api/session?${query.toString()}`, { timeoutMs: 20000 });
      const items = Array.isArray(response?.data) ? response.data : [];
      data.push(...items);
      cursor = response?.cursor?.next || null;
      if (!cursor || items.length < pageSize) break;
    }
    return { data };
  }

  messages(sessionId, options = {}) {
    const query = new URLSearchParams();
    if (options.limit) query.set("limit", String(options.limit));
    if (options.order) query.set("order", options.order);
    if (options.cursor) query.set("cursor", options.cursor);
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`);
  }

  activeSessions() {
    return this.request("/api/session/active");
  }

  // Object-typed query params use bracket encoding: location[directory]=…
  locationQuery(directory) {
    return directory
      ? `?${encodeURIComponent("location[directory]")}=${encodeURIComponent(directory)}`
      : "";
  }

  models(directory) {
    return this.request(`/api/model${this.locationQuery(directory)}`);
  }

  defaultModel(directory) {
    return this.request(`/api/model/default${this.locationQuery(directory)}`);
  }

  setSessionModel(sessionId, model) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/model`, {
      method: "POST",
      body: { model },
    });
  }

  // Partial session update (v2.1.0+): `{title?, archived?}` → 204. An empty
  // title asks the server to regenerate one. PATCH is the only verb (PUT/
  // POST 404 — verified against a live v2.2 server, spec/012 §3); older
  // servers that predate an endpoint answer 404 and the caller notices.
  updateSession(sessionId, fields = {}) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      body: fields,
    });
  }

  agents(directory) {
    return this.request(`/api/agent${this.locationQuery(directory)}`);
  }

  // Ordered config discovery chain for a location (global → ancestors →
  // local, each document parsed) — the diff gate's read side.
  configChain(directory) {
    return this.request(`/api/config${this.locationQuery(directory)}`, { timeoutMs: 10000 });
  }

  skillList(directory) {
    return this.request(`/api/skill${this.locationQuery(directory)}`, { timeoutMs: 10000 });
  }

  reloadConfig() {
    return this.request("/api/location/reload", { method: "POST" });
  }

  setSessionEnvironment(sessionId, variables) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/environment`, {
      method: "PUT",
      body: { variables },
    });
  }

  setSessionAgent(sessionId, agent) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/agent`, {
      method: "POST",
      body: { agent },
    });
  }

  sessionPermissions(sessionId) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/permission`);
  }

  replyPermission(sessionId, requestId, reply) {
    return this.request(
      `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`,
      // Released v2 field is `decision` ("once" | "always" | "reject").
      { method: "POST", body: { decision: reply } },
    );
  }

  // ----- agent questions (the `question` tool) -------------------------------
  //
  // Released v2 servers surface the question tool through the form API:
  // GET /api/session/:id/form + reply/cancel. The question arrives as a
  // form with fields q0, q1, … (answers keyed by field).
  //
  // MCP elicitation forms (v2.1.4+) are Location-owned and live under the
  // reserved session id "global": those routes need the directory as a
  // location[directory] query param (spec/012 §2).

  sessionForms(sessionId, directory) {
    const suffix = directory ? this.locationQuery(directory) : "";
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/form${suffix}`);
  }

  replyForm(sessionId, formId, answer, directory) {
    const suffix = directory ? this.locationQuery(directory) : "";
    return this.request(
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply${suffix}`,
      { method: "POST", body: { answer } },
    );
  }

  cancelForm(sessionId, formId, directory) {
    const suffix = directory ? this.locationQuery(directory) : "";
    return this.request(
      `/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/cancel${suffix}`,
      { method: "POST" },
    );
  }

  // Pending question batches normalized to one shape:
  // { protocol, id, sessionID, title, questions: [{ key, header, question,
  //   multiple, boolean, numeric, external, url, format, custom,
  //   options: [{ label, value, description }] }] }
  async pendingQuestions(sessionId, directory) {
    return this.normalizeForms(await this.sessionForms(sessionId, directory));
  }

  normalizeForms(response) {
    return (response?.data || []).filter(Boolean).map((form) => ({
      protocol: "form",
      id: form.id,
      sessionID: form.sessionID || "",
      title: form.title || "Questions",
      questions: (form.fields || []).map((field) => ({
        key: field.key,
        header: field.title || field.key,
        question: field.description || "",
        multiple: field.type === "multiselect",
        boolean: field.type === "boolean",
        numeric: field.type === "number" || field.type === "integer",
        external: field.type === "external",
        // External fields carry a URL to open (MCP elicitation/OAuth-ish
        // flows); string fields may declare a format (email/uri/date/…).
        url: field.url || "",
        format: field.format || "",
        placeholder: field.placeholder || "",
        custom: field.custom !== false,
        options: (field.options || []).map((option) => ({
          label: option.label ?? option.value,
          value: option.value ?? option.label,
          description: option.description || "",
        })),
      })),
    }));
  }

  // Submits normalized answers (question key -> option value(s), custom text,
  // boolean, or number) keyed by form field.
  async replyPendingQuestions(sessionId, pending, answers, directory) {
    const answer = {};
    for (const question of pending.questions) {
      // External fields are an acknowledgement (OAuth/integration flows):
      // the server requires the literal `true` on reply — Submit grants it.
      answer[question.key] = question.external ? true : answers.get(question.key);
    }
    return this.replyForm(sessionId, pending.id, answer, directory);
  }

  // Rejects a pending batch: the tool call fails and the session continues.
  async dismissPendingQuestions(sessionId, pending, directory) {
    return this.cancelForm(sessionId, pending.id, directory);
  }

  // `delivery` defaults to "steer" server-side (injected at the next step
  // boundary, even mid-turn); "queue" holds the prompt until the session
  // is idle. Only "queue" is sent explicitly so older v2 servers that
  // reject unknown fields keep accepting plain prompts.
  prompt(sessionId, text, delivery = "steer") {
    const body = { text };
    if (delivery === "queue") body.delivery = "queue";
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body,
    });
  }

  // Pending-inbox management (spec/010): items admitted but not yet
  // delivered. Cancel is idempotent (204 even for already-delivered ids);
  // PATCH flips steer ⇄ queue.
  inboxList(sessionId) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/inbox`);
  }

  inboxCancel(sessionId, inboxId) {
    return this.request(
      `/api/session/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(inboxId)}`,
      { method: "DELETE" },
    );
  }

  inboxUpdate(sessionId, inboxId, delivery) {
    return this.request(
      `/api/session/${encodeURIComponent(sessionId)}/inbox/${encodeURIComponent(inboxId)}`,
      { method: "PATCH", body: { delivery } },
    );
  }

  commands(directory) {
    return this.request(`/api/command${this.locationQuery(directory)}`, { timeoutMs: 10000 });
  }

  mcpList(directory) {
    return this.request(`/api/mcp${this.locationQuery(directory)}`, { timeoutMs: 10000 });
  }

  // Executes a slash command (TUI "/" commands). Payload dialects differ:
  // released v2 servers take {name, text}; newer builds renamed it to
  // {command, arguments}. The v1 shape is tried first (a 4xx means pure
  // validation failure — nothing executed, so the retry is safe); whichever
  // succeeds is cached per connector. v1 servers answer 204 with no body —
  // the created message arrives through the event stream.
  async runCommand(sessionId, name, text) {
    const pathname = `/api/session/${encodeURIComponent(sessionId)}/command`;
    if (this.commandShape !== "v2") {
      try {
        const response = await this.request(pathname, { method: "POST", body: { name, text } });
        this.commandShape = "v1";
        return response;
      } catch (error) {
        if (!/^4\d\d/.test(String(error.message))) throw error;
      }
    }
    const response = await this.request(pathname, {
      method: "POST",
      body: { command: name, arguments: text },
    });
    this.commandShape = "v2";
    return response;
  }

  // MCP per-server actions (connect/disconnect). Released v2 exposes them
  // under /api/experimental/mcp/…, newer builds moved them to /api/mcp/… —
  // probe in order and cache the working prefix. A connect on an OAuth
  // server may reply with an authorizationUrl the caller must open.
  //
  // The routes are location-scoped: without `directory` the server acts in
  // its default location (the service's working directory) while the popup
  // lists the session's — so a connect "worked" where nobody was looking.
  // A session without a directory keeps the old server-default behaviour.
  async mcpServerAction(name, action, directory) {
    const suffix = `mcp/${encodeURIComponent(name)}/${action}${this.locationQuery(directory || "")}`;
    const prefixes = this.mcpActionPrefix
      ? [this.mcpActionPrefix]
      : ["/api/experimental/", "/api/"];
    let lastError = null;
    for (const prefix of prefixes) {
      try {
        const response = await this.request(`${prefix}${suffix}`, { method: "POST", timeoutMs: 30000 });
        if (!this.mcpActionPrefix) this.mcpActionPrefix = prefix;
        return response ?? {};
      } catch (error) {
        lastError = error;
        // Only a wrong path (404/405) justifies the next prefix; auth,
        // network, and server errors fail identically for both. The server's
        // own 404s carry a message and are the answer.
        if (!/^40[45]/.test(String(error.message)) || mcpAppServerMessage(error)) throw error;
      }
    }
    throw lastError;
  }

  // MCP Apps (OpenCode v2.5+, spec/019): the view an MCP server attaches to
  // one of its tools, and the calls that view makes back into its server.
  // Both live under the experimental MCP routes (same prefix probing as the
  // per-server actions) and are off unless the server runs with the
  // `mcp_apps` flag — a refusal arrives as 403 {message}. A call may wait
  // on a permission reply in the chat's own banner, so both get a long
  // leash rather than the default 15 s.
  async mcpAppRequest(suffix, body) {
    const prefixes = this.mcpAppPrefix ? [this.mcpAppPrefix] : ["/api/experimental/", "/api/"];
    let lastError = null;
    for (const prefix of prefixes) {
      try {
        const response = await this.request(`${prefix}${suffix}`, {
          method: "POST",
          body,
          timeoutMs: 10 * 60 * 1000,
        });
        if (!this.mcpAppPrefix) this.mcpAppPrefix = prefix;
        return response;
      } catch (error) {
        // Only a wrong path (404/405 with no body) justifies the next
        // prefix; the server's own 404s (unknown session or MCP server)
        // carry a message and are the answer.
        if (!/^40[45]/.test(String(error.message)) || mcpAppServerMessage(error)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  // A resource of `server` for its app view — the view's own `ui://`
  // document, or anything else (which the server asks permission for, as
  // the read_mcp_resource tool does). Resolves to `{server, uri, contents}`.
  async mcpAppResource(server, uri, sessionId, directory) {
    const suffix = `mcp/${encodeURIComponent(server)}/app/resource${this.locationQuery(directory || "")}`;
    const response = await this.mcpAppRequest(suffix, { sessionID: sessionId, uri });
    return response?.data ?? response;
  }

  // Calls `name` on `server` for its view. Only tools the server lets its
  // app call run; a failed call still resolves, with `isError: true`.
  async mcpAppCall(server, name, args, sessionId, directory) {
    const suffix = `mcp/${encodeURIComponent(server)}/app/call${this.locationQuery(directory || "")}`;
    const response = await this.mcpAppRequest(suffix, {
      sessionID: sessionId,
      name,
      arguments: isPlainObject(args) ? args : {},
    });
    return response?.data ?? response;
  }

  interrupt(sessionId) {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
      method: "POST",
    });
  }
}

// Normalizes a v2 session-inbox item (GET /inbox row, prompt response, or
// session.inbox.enqueued payload) into one shape (spec/010):
// { id, type: "user"|"compaction"|"move"|"synthetic", text, files, agents,
//   skills, delivery: "steer"|"queue", created }
function normalizeInboxItem(raw) {
  if (!raw?.id) return null;
  const payload = isPlainObject(raw.payload) ? raw.payload : {};
  const delivery = raw.delivery === "queue" ? "queue" : "steer";
  const created = raw.time?.created || Date.now();
  if (raw.type === "user") {
    return {
      id: raw.id,
      type: "user",
      text: payload.text || "",
      files: payload.files,
      agents: payload.agents,
      skills: payload.skills,
      delivery,
      created,
    };
  }
  if (raw.type === "compaction" || raw.type === "move" || raw.type === "synthetic") {
    return {
      id: raw.id,
      type: raw.type,
      text: payload.description || payload.text || "",
      delivery,
      created,
    };
  }
  return null;
}

// Projects a pending inbox item into the message shape the transcript
// renders: a user bubble for prompts, a note row for control items
// (compaction/move/synthetic). The id is stable — on delivery the server
// promotes the inbox row into a real message with the same id.
function inboxMessageFrom(item) {
  if (item.type === "user") {
    return {
      id: item.id,
      type: "user",
      time: { created: item.created },
      text: item.text,
      files: item.files,
      agents: item.agents,
      skills: item.skills,
    };
  }
  return { id: item.id, type: item.type, time: { created: item.created }, text: item.text };
}

// Symbol-only "Mod+Enter" reminder for the Queue button (spec/010): ⌘↵ on
// Apple platforms, ⌃↵ elsewhere — glyphs, not words, to stay compact.
function modEnterHint() {
  return /mac/i.test(navigator.platform || "") ? "⌘↵" : "⌃↵";
}

function modEnterLabel() {
  return /mac/i.test(navigator.platform || "") ? "Cmd+Enter" : "Ctrl+Enter";
}

// ---------------------------------------------------------------------------
// Live event stream (SSE) from GET /api/event. One shared connection for the
// whole plugin; drives live session state (running/idle/…) and streaming
// updates in open session views.
// ---------------------------------------------------------------------------

class ServerEventStream {
  // One stream per OpenCode v2 driver: `driver` supplies the client
  // (endpoint/auth) and identifies the connector when events fan out.
  constructor(plugin, driver) {
    this.plugin = plugin;
    this.driver = driver;
    this.source = null;
    this.connected = false;
    this.started = false;
    this.reconnectTimer = null;
    this.connecting = null;
    this.attempt = 0;
    this.everConnected = false;
    this.lifecycleAttached = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.startLifecycleWatch();
    this.connect();
  }

  stop() {
    this.started = false;
    this.stopLifecycleWatch();
    this.closeSource();
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setConnected(false);
  }

  // Page inactive / sleep / network drop can silently kill SSE without an
  // explicit error (throttled timers, dead sockets, missed heartbeats).
  // Re-probe as soon as the page is visible again or the browser is online.
  startLifecycleWatch() {
    if (this.lifecycleAttached) return;
    this.lifecycleAttached = true;
    this.onVisibility = () => {
      if (!this.started || document.visibilityState !== "visible") return;
      if (!this.source || !this.connected) this.reconnectSoon(1);
      else if (typeof this.plugin.refreshStaleSessions === "function") {
        this.plugin.refreshStaleSessions("visible");
      }
    };
    this.onOnline = () => {
      if (this.started) this.reconnectSoon(1);
    };
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("online", this.onOnline);
  }

  stopLifecycleWatch() {
    if (!this.lifecycleAttached) return;
    this.lifecycleAttached = false;
    if (this.onVisibility) document.removeEventListener("visibilitychange", this.onVisibility);
    if (this.onOnline) window.removeEventListener("online", this.onOnline);
    this.onVisibility = null;
    this.onOnline = null;
  }

  reconnectSoon(delayMs) {
    if (!this.started || this.reconnectTimer) return;
    // Drop the current connection (if any) so the scheduled connect() can
    // proceed — it refuses to run while a source is still attached.
    this.closeSource();
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  closeSource() {
    if (!this.source) return;
    this.source.onopen = null;
    this.source.onmessage = null;
    this.source.onerror = null;
    this.source.close();
    this.source = null;
  }

  async connect() {
    if (!this.started || this.source || this.connecting) return;
    let endpoint;
    try {
      endpoint = await (this.connecting = this.driver.client.resolve(this.attempt > 0));
    } catch {
      endpoint = null;
    } finally {
      this.connecting = null;
    }
    if (!endpoint) {
      this.setConnected(false);
      this.reconnectSoon(Math.min(30000, 2000 * Math.max(1, ++this.attempt)));
      return;
    }
    if (!this.started) return;
    const headers = {};
    if (endpoint.password) {
      headers.authorization = `Basic ${Buffer.from(`opencode:${endpoint.password}`).toString("base64")}`;
    }
    const source = new NodeSSE(`${endpoint.baseUrl}/api/event`, { headers });
    this.source = source;
    source.onopen = () => {
      this.attempt = 0;
      // setConnected(true) drives syncActiveSessions + open-session
      // reconcile via onStreamReconnected (covers first connect too,
      // when views may have loaded from the offline SQLite fallback).
      this.setConnected(true);
    };
    source.onmessage = (message) => {
      let event = null;
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      if (event && event.type) this.plugin.handleServerEvent(event, this.driver);
    };
    source.onerror = () => {
      // NodeSSE closes itself before reporting; re-discover and retry with
      // backoff (idle watchdog, stream end, socket error, bad status).
      if (source !== this.source) return;
      this.closeSource();
      this.setConnected(false);
      this.driver.client.invalidate();
      this.reconnectSoon(Math.min(30000, 1000 * 2 ** Math.min(5, ++this.attempt)));
    };
  }

  setConnected(value) {
    if (this.connected === value) return;
    this.connected = value;
    this.plugin.emitChange();
    // Lost-then-recovered stream: views missed SSE deltas while offline,
    // so force a full reconcile of every open session on every reconnect
    // (first connect included — views may have rendered the DB fallback).
    if (value) {
      this.everConnected = true;
      if (typeof this.plugin.onStreamReconnected === "function") {
        this.plugin.onStreamReconnected(this.driver);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Connector drivers. A driver owns one connector instance: transport, live
// event stream, and data access. Drivers normalize data into the shared
// session/message model; every method may throw, and callers scope failures
// to the connector that produced them.
// ---------------------------------------------------------------------------

class ConnectorDriver {
  constructor(plugin, connector) {
    this.plugin = plugin;
    // Shared mutable settings object ({ id, kind, name, enabled, config });
    // edits in the settings tab apply without recreating the driver.
    this.connector = connector;
  }

  get config() {
    return this.connector.config || {};
  }

  capabilities() {
    throw new Error(`${this.constructor.name} must implement capabilities()`);
  }

  // Directory-resolution capabilities for dashboards and the new-session
  // flow. Local-access backends (transcript files, local databases) expand
  // `~` and honor subtree (`/*`) entries; OpenCode2Driver narrows both for
  // API-only listings of remote servers. `localDirs` (spec/015) marks
  // connectors whose configured dirs live on this machine — the only ones
  // where a local existence check means anything.
  directoryCapabilities() {
    return { home: true, subtree: true, localDirs: true };
  }

  async health() {
    return { ok: false, detail: "unknown connector kind" };
  }

  // Live-connection indicator for status lines and dashboards.
  streamConnected() {
    return false;
  }

  getLiveState() {
    return null;
  }

  dispose() {}

  // Enabled/disabled transitions from the settings tab.
  setActive(active) {
    if (active) this.start();
    else this.stop();
  }

  start() {}

  stop() {}
}

class OpenCode2Driver extends ConnectorDriver {
  constructor(plugin, connector) {
    super(plugin, connector);
    this.client = new OpenCodeClient(connector);
    // sessionID -> { status, at } live states from this server's stream.
    this.liveStates = new Map();
    // Sessions with an execution in flight — the agent loop that resumes
    // after a permission reply. An MCP App's own call asks without one
    // (spec/019), so the reply must not read as "the loop resumed".
    this.executing = new Set();
    // Blocked-descendant surfacing (spec/011): probes of the active set.
    this.blockedAsks = new Map(); // sessionID -> pending permission requests
    this.blockedQuestions = new Set(); // sessionIDs with pending question forms
    this.sessionParents = new Map(); // sessionID -> parentID|null cache
    this.stream = new ServerEventStream(plugin, this);
  }

  start() {
    this.stream.start();
  }

  stop() {
    this.stream.stop();
  }

  dispose() {
    this.stop();
    this.liveStates.clear();
    this.executing.clear();
  }

  restartConnection() {
    this.client.invalidate();
    this.stream.reconnectSoon(1);
  }

  streamConnected() {
    return this.stream.connected;
  }

  getLiveState(sessionId) {
    if (!this.stream.connected) return null;
    return this.liveStates.get(sessionId) || { status: "idle", at: 0 };
  }

  capabilities() {
    return {
      listing: this.databaseUsable() ? "db" : "api",
      live: "sse",
      messages: true,
      pagination: true,
      chat: true,
      models: true,
      agents: true,
      permissions: true,
      questions: true,
      commands: true,
      mcp: true,
      drafts: true,
      tokens: true,
      cost: true,
      titles: "stored",
    };
  }

  async health() {
    const health = await this.client.health();
    return { ok: true, detail: `OpenCode v${health.version} (pid ${health.pid})` };
  }

  // ----- live event handling (v2) --------------------------------------------

  onServerDisposed() {
    this.client.invalidate();
    this.liveStates.clear();
    this.executing.clear();
    this.stream.reconnectSoon(1000);
  }

  applyLiveEvent(type, sessionId) {
    if (!sessionId) return;
    switch (type) {
      case "session.execution.started":
        this.executing.add(sessionId);
        this.setLiveState(sessionId, "running");
        break;
      case "session.step.started":
        this.setLiveState(sessionId, "running");
        break;
      case "session.execution.succeeded":
        this.executing.delete(sessionId);
        this.setLiveState(sessionId, "idle");
        break;
      case "session.execution.interrupted":
        this.executing.delete(sessionId);
        this.setLiveState(sessionId, "interrupted");
        break;
      case "session.execution.failed":
        this.executing.delete(sessionId);
        this.setLiveState(sessionId, "error");
        break;
      case "permission.asked":
        this.setLiveState(sessionId, "waiting");
        break;
      case "form.created":
        this.setLiveState(sessionId, "question");
        break;
      case "permission.replied":
      case "form.replied":
      case "form.cancelled":
        // The agent loop resumes after a reply (answers continue the tool,
        // rejection fails it) — running until the execution result lands.
        // But a view's own call asks too (an MCP App's tools/call, or a
        // resource read it makes; spec/019) and no loop is running then:
        // the reply ends it, so the state is settled from the server.
        if (this.executing.has(sessionId)) this.setLiveState(sessionId, "running");
        else this.settleAfterReply(sessionId);
        break;
      default:
        break;
    }
  }

  // A reply landed with no execution known to be in flight. First the
  // server's word: a session it still reports active is running (its start
  // was missed, e.g. a mid-turn connect). Otherwise this was a view's own
  // call — an ask still pending keeps the session "waiting", a pending
  // question "question", else it is idle again. An unanswered probe, or a
  // state that moved on meanwhile, keeps what is shown.
  async settleAfterReply(sessionId) {
    let active = false;
    try {
      const running = await this.client.activeSessions();
      active = Boolean(running?.data && Object.prototype.hasOwnProperty.call(running.data, sessionId));
    } catch {
      return;
    }
    if (active) {
      this.executing.add(sessionId);
      this.setLiveState(sessionId, "running");
      this.plugin.emitChange();
      return;
    }
    let asks = 0;
    let forms = 0;
    try {
      const permissions = await this.client.sessionPermissions(sessionId);
      asks = Array.isArray(permissions?.data) ? permissions.data.length : 0;
    } catch {
      return;
    }
    try {
      const pending = await this.client.sessionForms(sessionId);
      forms = Array.isArray(pending?.data) ? pending.data.length : 0;
    } catch {
      // servers without the form API have no question forms
    }
    if (!this.stream.connected) return;
    const current = this.liveStates.get(sessionId)?.status;
    if (current !== "waiting" && current !== "question") return;
    const next = asks > 0 ? "waiting" : forms > 0 ? "question" : "idle";
    this.setLiveState(sessionId, next);
    if (next !== current) this.plugin.emitChange();
  }

  setLiveState(sessionId, status) {
    if (!sessionId) return;
    this.liveStates.set(sessionId, { status, at: Date.now() });
  }

  // A poll proved this status is gone (e.g. the question was answered from
  // another surface while the event stream was down) — demote it to idle so
  // dashboards and badges don't read "Needs answer"/"Needs approval" forever.
  clearLiveStatus(sessionId, status) {
    if (!sessionId) return;
    const state = this.liveStates.get(sessionId);
    if (!state || state.status !== status) return;
    this.liveStates.set(sessionId, { status: "idle", at: Date.now() });
    this.plugin.emitChange();
  }

  async syncActiveSessions() {
    try {
      const response = await this.client.activeSessions();
      const active = new Set(Object.keys(response?.data || {}));
      // The server's word on what is executing: a client that connected
      // mid-turn never saw those sessions' execution.started.
      this.executing = new Set(active);
      for (const [sessionId, state] of this.liveStates) {
        if (state.status === "running" && !active.has(sessionId)) {
          this.liveStates.set(sessionId, { status: "idle", at: Date.now() });
        }
      }
      for (const sessionId of active) {
        this.liveStates.set(sessionId, { status: "running", at: Date.now() });
      }
      await this.syncBlockedStates([...active]);
      this.plugin.emitChange();
    } catch {
      // discovery failures surface elsewhere
    }
  }

  // A session blocked on approvals still reports "running" in
  // /api/session/active, and the event stream never replays permission.asked
  // events a disconnected client missed — so re-derive the "waiting" state
  // from each active session's pending permission list (the TUI hydrates the
  // same way on reconnect). Question forms have the identical gap: the
  // "question" state only ever came from a live form.created event, so probe
  // both endpoints and remember the blockers for ancestor surfacing
  // (spec/011).
  async syncBlockedStates(sessionIds) {
    if (!sessionIds.length || typeof this.client.sessionPermissions !== "function") return;
    await Promise.all(
      sessionIds.map(async (sessionId) => {
        let asks = [];
        let questions = 0;
        try {
          const response = await this.client.sessionPermissions(sessionId);
          asks = Array.isArray(response?.data) ? response.data : [];
        } catch {
          // per-session probe failure keeps the event-derived state
        }
        if (typeof this.client.sessionForms === "function") {
          try {
            const forms = await this.client.sessionForms(sessionId);
            questions = (forms?.data || []).length;
          } catch {
            // same tolerance as asks
          }
        }
        const blocked = asks.length > 0;
        const questioning = questions > 0;
        if (blocked) this.blockedAsks.set(sessionId, asks);
        else this.blockedAsks.delete(sessionId);
        if (questioning) this.blockedQuestions.add(sessionId);
        else this.blockedQuestions.delete(sessionId);
        const state = this.liveStates.get(sessionId);
        if (blocked && state?.status !== "waiting") {
          this.liveStates.set(sessionId, { status: "waiting", at: Date.now() });
        } else if (!blocked && state?.status === "waiting") {
          this.liveStates.set(sessionId, { status: "running", at: Date.now() });
        }
        if (questioning && state?.status !== "waiting" && state?.status !== "question") {
          this.liveStates.set(sessionId, { status: "question", at: Date.now() });
        } else if (!questioning && !blocked && state?.status === "question") {
          this.liveStates.set(sessionId, { status: "running", at: Date.now() });
        }
      }),
    );
  }

  // sessionID -> parentID|null, cached. Task-tool subsessions rarely
  // re-parent, so the cache lives for the driver's lifetime.
  async parentOf(sessionId) {
    if (this.sessionParents.has(sessionId)) return this.sessionParents.get(sessionId);
    let parent = null;
    try {
      const response = await this.client.session(sessionId);
      parent = response?.data?.parentID || null;
    } catch {
      return null; // unresolvable now; not cached, a later pass can retry
    }
    this.sessionParents.set(sessionId, parent);
    return parent;
  }

  // Walks a session's ancestor chain (depth-capped, cycle-guarded) and
  // returns the ids from its parent up to the root, oldest first.
  async ancestorChain(sessionId) {
    const chain = [];
    const seen = new Set([sessionId]);
    let current = sessionId;
    for (let depth = 0; depth < 10; depth++) {
      const parent = await this.parentOf(current);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      chain.push(parent);
      current = parent;
    }
    return chain;
  }

  // Pending permission asks / question forms parked on any DESCENDANT of
  // `sessionId` (child or deeper) — the parent-banner payload (spec/011).
  async descendantBlockers(sessionId) {
    const asks = [];
    const questionSessions = [];
    for (const [childId, childAsks] of this.blockedAsks) {
      if (childId === sessionId) continue;
      if ((await this.ancestorChain(childId)).includes(sessionId)) {
        for (const ask of childAsks) asks.push(permissionView({ ...ask, sessionID: childId }));
      }
    }
    for (const childId of this.blockedQuestions) {
      if (childId === sessionId) continue;
      if ((await this.ancestorChain(childId)).includes(sessionId)) questionSessions.push(childId);
    }
    return { asks, questionSessions };
  }

  // Descendant sessions (child or deeper) still in an active state — the
  // async-subagent signal (spec/014). A background subagent outlives the
  // parent's own turn, so the parent's live state reads "idle" while work
  // continues under it; the parent view derives its delegating badge and
  // the running-subagents strip from this list.
  async activeDescendants(sessionId) {
    const active = [];
    for (const [childId, state] of this.liveStates) {
      if (childId === sessionId || !ACTIVE_STATES.has(state.status)) continue;
      if (!(await this.ancestorChain(childId)).includes(sessionId)) continue;
      let info = {};
      try {
        info = (await this.client.session(childId))?.data || {};
      } catch {
        // metadata is optional — the id alone still links to the child
      }
      active.push({
        id: childId,
        state: state.status,
        title: info.title || "",
        agent: info.agent || "",
      });
    }
    return active;
  }

  // ----- listing ---------------------------------------------------------------

  // DB listing when enabled and present; API listing otherwise (remote
  // servers, or the database file moved away).
  databaseUsable() {
    return !!this.config.useDatabase && fs.existsSync(this.config.databasePath);
  }

  // Directory-resolution capabilities, consulted by dashboards and the
  // new-session flow. `~` needs the local home, so it requires direct
  // database access — an API-only listing of a remote server must not
  // expand it (the remote home differs). Subtree (`/*`) entries work in
  // both modes: the API listing pages the full tree and matches
  // client-side. `localDirs` (spec/015) follows database access: without
  // it the server may be remote and its directories are not ours to stat.
  directoryCapabilities() {
    return { home: this.databaseUsable(), subtree: true, localDirs: this.databaseUsable() };
  }

  async listSessions(options = {}) {
    if (this.databaseUsable()) return this.listSessionsFromDb(options);
    return this.listSessionsFromApi(options);
  }

  async listSessionsFromApi(options = {}) {
    // No local filesystem context here: `~` stays literal (the remote home
    // is unknowable — the dashboard surfaces an error) and must be given
    // as absolute paths. Subtree globs are fine: the client pages the
    // whole session list and boundary-matches client-side.
    const { basedir, directories } = this.plugin.resolveDirectories(options, this.connector, {
      expandHome: false,
    });
    // Pinned-id lookups (allDirectories) must see archived rows too — an
    // explicitly pinned session stays renderable after it is archived.
    const response = await this.client.listSessions({
      includeArchived: blockFlag(options.archived) || options.allDirectories === true,
    });
    const list = Array.isArray(response?.data) ? response.data : [];
    const { exact: wanted, subtree } = splitDirGlobs(directories);
    const rows = list
      .filter((session) => {
        // Explicit id lookups bypass the directory filter entirely.
        if (options.allDirectories) return true;
        // Parity with the DB path: no configured directories → no rows.
        if (!wanted.size && !subtree.size) return false;
        const directory = path.normalize(session?.location?.directory || "");
        if (wanted.has(directory)) return true;
        for (const base of subtree) {
          if (directoryInSubtree(directory, base)) return true;
        }
        return false;
      })
      .map((session) => this.apiSessionRow(session, basedir));
    return rows.sort((a, b) => Number(b.time_updated || 0) - Number(a.time_updated || 0));
  }

  // Maps a /api/session item onto the decorated row shape the dashboards
  // consume (same fields as the session_v2 SQL rows).
  apiSessionRow(session, basedir) {
    const tokens = session.tokens && typeof session.tokens === "object" ? session.tokens : {};
    return this.plugin.decorateRow(
      {
        id: session.id,
        parent_id: session.parentID || null,
        directory: session.location?.directory || "",
        title: session.title || null,
        agent: session.agent || "",
        model: session.model || null,
        time_created: session.time?.created || null,
        time_updated: session.time?.updated || null,
        // When the current state began (spec/022): start of the most
        // recent turn / end of the last completed one. Optional in the
        // server's schema — absent on older servers.
        time_busy: session.time?.busy || null,
        time_idle: session.time?.idle || null,
        // time.archived is exposed since v2.1.0; the suspend timestamp is
        // not, so API rows never report "Suspended" (spec/012).
        time_archived: session.time?.archived || null,
        time_suspended: null,
        version: null,
        cost: session.cost || 0,
        tokens_input: tokens.input || 0,
        tokens_output: tokens.output || 0,
        tokens_reasoning: tokens.reasoning || 0,
        // API rows carry no fallback-state hints; the event stream (or idle)
        // decides. Note: the API exposes time.idle but NOT the suspend
        // timestamp, so API rows never report "Suspended".
        last_assistant_time: null,
        last_assistant_completed: null,
        last_message_type: null,
        connectorId: this.connector.id,
        connectorName: this.connector.name,
        source: "opencode2",
      },
      basedir,
    );
  }

  async listSessionsFromDb(options = {}) {
    const settings = this.config;
    const table = "session_v2";
    const { basedir, directories } = this.plugin.resolveDirectories(options, this.connector);
    if (!directories.length) return [];
    // Exact entries → IN list; "/*" entries → the directory itself plus
    // everything beneath it. Subtrees compare via substr, not LIKE: paths
    // contain "_" and "%" which LIKE would treat as wildcards.
    const { exact, subtree } = splitDirGlobs(directories);
    const clauses = [];
    if (exact.size) {
      const directoryList = [...exact].map(quoteSql).join(", ");
      clauses.push(`${table}.directory IN (${directoryList})`);
    }
    for (const base of subtree) {
      const prefix = `${base}/`;
      clauses.push(
        `(${table}.directory = ${quoteSql(base)} OR substr(${table}.directory, 1, ${prefix.length}) = ${quoteSql(prefix)})`,
      );
    }
    const tableExists = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${quoteSql(table)}`,
    );
    if (!tableExists.some((row) => row.name === table)) {
      throw new Error(`The v2 table (${table}) was not found in ${settings.databasePath}.`);
    }

    const customSql = validateSqlWhereFragment(
      options.customSql !== undefined ? options.customSql : settings.customSql,
    );
    const fields = [
      "id",
      "parent_id",
      "directory",
      "title",
      "model",
      "agent",
      "time_created",
      "time_updated",
      "cost",
      "tokens_input",
      "tokens_output",
      "tokens_reasoning",
      "time_archived",
      "time_suspended",
      "version",
    ].map((field) => `${table}.${field}`).join(", ");

    // SQLite fallback state detection (used when the event stream is down):
    // a running session's latest assistant message has no time.completed.
    const stateFields =
      ", m.time_updated AS last_assistant_time, json_extract(m.data, '$.time.completed') AS last_assistant_completed"
      + ", lm.type AS last_message_type";
    const stateJoin =
      " LEFT JOIN session_message m ON m.session_id = session_v2.id AND m.type = 'assistant'"
      + " AND m.seq = (SELECT MAX(seq) FROM session_message WHERE session_id = session_v2.id AND type = 'assistant')"
      + " LEFT JOIN session_message lm ON lm.session_id = session_v2.id"
      + " AND lm.seq = (SELECT MAX(seq) FROM session_message WHERE session_id = session_v2.id)";

    if (customSql) clauses.push(`(${customSql})`);
    // Archived sessions hide by default (TUI parity); the block-level
    // `archived: true` flag opts in. Explicit id lookups bypass this method
    // entirely, so pinned widgets keep showing archived sessions (spec/012).
    if (!blockFlag(options.archived)) clauses.push(`${table}.time_archived IS NULL`);
    // When each row's state began (spec/022). Both columns are recent: a
    // database last written by an older server lacks them, so they ride in
    // a suffix the retry can drop rather than in the fixed field list.
    const sinceFields = `, ${table}.time_idle, ${table}.time_busy`;
    const listingSql = (optional) =>
      `SELECT ${fields}${optional}${stateFields} FROM ${table}${stateJoin} WHERE ${clauses.join(" AND ")} ORDER BY ${table}.time_updated DESC`;
    let listed;
    try {
      listed = await runSqlite(settings.sqlitePath, settings.databasePath, listingSql(sinceFields));
    } catch (error) {
      if (!isMissingColumnError(error, ["time_idle", "time_busy"])) throw error;
      listed = await runSqlite(settings.sqlitePath, settings.databasePath, listingSql(""));
    }
    const rows = listed.map((row) =>
      this.plugin.decorateRow(
        {
          ...row,
          connectorId: this.connector.id,
          connectorName: this.connector.name,
          source: "opencode2",
        },
        basedir,
      ),
    );
    return rows.sort(
      (a, b) => Number(b.time_updated || 0) - Number(a.time_updated || 0),
    );
  }

  // ----- conversation access (shared shape with file drivers) -----------------

  // Both return the unwrapped shapes chat views consume: getSession → the
  // session object, listMessages → { data, cursor: { next } } with pages
  // newest-first (order=desc) or by cursor.
  async getSession(sessionId) {
    const response = await this.client.session(sessionId);
    return response?.data || null;
  }

  async listMessages(sessionId, options = {}) {
    return this.client.messages(sessionId, options);
  }

  async loadSessionFromDb(sessionId) {
    const settings = this.config;
    if (!fs.existsSync(settings.databasePath)) {
      throw new Error(`Database not found: ${settings.databasePath}`);
    }
    const rows = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      `SELECT * FROM session_v2 WHERE id = ${quoteSql(sessionId)} LIMIT 1`,
    );
    return rows[0] || null;
  }

  // Rows for explicitly pinned session ids (widget mode); preserves the
  // given order and reports ids that no longer exist. Falls back to the
  // API list when the database is unavailable.
  async loadSessionRowsByIds(ids) {
    if (!this.databaseUsable()) {
      // Explicit ids bypass the directory filter; errors propagate so the
      // dashboard can distinguish "unreachable" from "deleted".
      const rows = await this.listSessionsFromApi({ allDirectories: true });
      const byId = new Map(rows.map((row) => [row.id, row]));
      return {
        rows: ids.map((id) => byId.get(id)).filter(Boolean),
        missing: ids.filter((id) => !byId.has(id)),
      };
    }
    const rows = [];
    const missing = [];
    for (const id of ids) {
      try {
        const row = await this.loadSessionFromDb(id);
        if (row) {
          rows.push(
            this.plugin.decorateRow(
              {
                ...row,
                connectorId: this.connector.id,
                connectorName: this.connector.name,
                source: "opencode2",
              },
              "",
            ),
          );
        } else {
          missing.push(id);
        }
      } catch {
        missing.push(id);
      }
    }
    return { rows, missing };
  }

  async loadMessagesFromDb(sessionId) {
    const settings = this.config;
    if (!fs.existsSync(settings.databasePath)) {
      throw new Error(`Database not found: ${settings.databasePath}`);
    }
    const rows = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      `SELECT id, type, seq, time_created, data FROM session_message WHERE session_id = ${quoteSql(sessionId)} ORDER BY seq ASC`,
    );
    return rows.map((row) => {
      let parsed = {};
      try {
        parsed = JSON.parse(row.data);
      } catch {
        // leave parsed empty
      }
      return {
        ...parsed,
        id: row.id,
        type: row.type,
        time: parsed.time || { created: row.time_created },
      };
    });
  }
}

// ---------------------------------------------------------------------------
// File-based read-only connectors (Claude Code, Codex CLI, Cursor Agent).
// Sessions live as JSONL transcripts under a home-directory root. Listing
// head/tail-scans each file; chats fully parse with an mtime/size cache.
// Liveness is a freshness heuristic (no SSE): recently-touched transcripts
// whose last line suggests an open turn render as Running.
// ---------------------------------------------------------------------------

class FileConnectorDriver extends ConnectorDriver {
  constructor(plugin, connector) {
    super(plugin, connector);
    // sessionId -> { mtimeMs, size, session, messages } full-parse cache
    // (LRU-bounded: giant transcripts must not accumulate in the heap).
    this.parseCache = new Map();
    this.parseInflight = new Map();
    // sessionId -> last scanned state ("running" | "idle").
    this.sessionStates = new Map();
  }

  // Parsed transcripts can reach hundreds of MB (cold-storage rollouts);
  // larger files are refused with a clear message instead of stalling the
  // renderer, and tool outputs are truncated for display.
  static MAX_PARSE_BYTES = 128 * 1024 * 1024;
  static MAX_TOOL_OUTPUT_CHARS = 200 * 1024;
  static PARSE_CACHE_LIMIT = 6;

  capabilities() {
    return {
      listing: "files",
      live: "poll",
      messages: true,
      pagination: true, // in-memory (synthetic offset cursors)
      chat: false,
      models: false,
      agents: false,
      permissions: false,
      questions: false,
      drafts: false,
      tokens: this.supportsTokens(),
      cost: false,
      titles: this.supportsTitles(),
    };
  }

  supportsTokens() {
    return false;
  }

  supportsTitles() {
    return "derived";
  }

  async health() {
    const root = this.rootPath();
    if (!root || !fs.existsSync(root)) {
      return { ok: false, detail: `not found: ${root}` };
    }
    return { ok: true, detail: `${this.constructor.name} transcripts at ${root}` };
  }

  streamConnected() {
    return false;
  }

  getLiveState(sessionId) {
    const state = this.sessionStates.get(sessionId);
    if (state === "running") return { status: "running", at: Date.now() };
    return null;
  }

  dispose() {
    this.parseCache.clear();
    this.sessionStates.clear();
  }

  rootPath() {
    return this.config.projectsRoot || this.config.sessionsRoot || "";
  }

  // Configured directories filter by exact cwd match; empty = everything.
  directoryFilter() {
    const configured = Array.isArray(this.config.directories) ? this.config.directories : [];
    if (!configured.length) return null;
    return new Set(configured.map((directory) => path.normalize(directory)));
  }

  decoratedRow(fields, basedir) {
    return this.plugin.decorateRow(
      {
        ...fields,
        connectorId: this.connector.id,
        connectorName: this.connector.name,
        source: this.connector.kind,
        readOnly: true,
      },
      basedir,
    );
  }

  async listSessions(options = {}) {
    const { basedir, directories } = this.plugin.resolveDirectories(options, this.connector);
    // Block-level `dirs` act as an additional filter (parity with opencode
    // listing); connector-configured directories do the same. Exact entries
    // match cwd exactly; "/*" entries match the whole subtree.
    const configured = [
      ...(directories.length ? directories : []),
      ...(this.directoryFilter() || []),
    ];
    const { exact: wantedPaths, subtree: wantedSubtrees } = splitDirGlobs(configured);
    const wantedSlugs = new Set([...wantedPaths].map((directory) => slugifyPath(directory)));
    const entries = await this.enumerateSessions();
    const rows = [];
    for (const entry of entries) {
      let fields;
      try {
        fields = await this.scanSession(entry);
      } catch {
        continue; // unreadable/corrupt file: skipped, never fatal
      }
      if (!fields) continue;
      // Filter AFTER scanning: codex resolves its directory from
      // session_meta during the scan.
      if (!directoryMatchesFilter(entry, wantedPaths, wantedSlugs, wantedSubtrees)) continue;
      const resolvedDirectory = displayDirectoryFor(entry, wantedPaths) || fields.directory || entry.directory;
      this.sessionStates.set(entry.id, fields.state || "idle");
      rows.push(
        this.decoratedRow(
          { ...entry.extra, ...fields, id: entry.id, directory: resolvedDirectory },
          basedir,
        ),
      );
    }
    return rows.sort((a, b) => Number(b.time_updated || 0) - Number(a.time_updated || 0));
  }

  // Subclass contract ---------------------------------------------------------

  // enumerateSessions() -> [{ id, file, directory, extra? }] (readdir+stat only)
  // scanSession(entry) -> { title, model, agent, time_created, time_updated,
  //                         tokens_*, state } via cheap head/tail reads
  // parseSessionFile(entry) -> { session, messages } full parse

  // Pinned-id lookups (widget mode): scan only the requested ids, in order.
  async loadSessionRowsByIds(ids) {
    const entries = await this.enumerateSessions();
    const byId = new Map();
    for (const entry of entries) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
    const rows = [];
    const missing = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (!entry) {
        missing.push(id);
        continue;
      }
      try {
        const fields = await this.scanSession(entry);
        if (fields) {
          this.sessionStates.set(id, fields.state || "idle");
          rows.push(
            this.decoratedRow(
              { ...entry.extra, ...fields, id, directory: fields.directory || entry.directory },
              "",
            ),
          );
          continue;
        }
      } catch {
        // fall through to missing
      }
      missing.push(id);
    }
    return { rows, missing };
  }

  async getSession(sessionId) {
    const parsed = await this.parseSession(sessionId);
    return parsed ? parsed.session : null;
  }

  async listMessages(sessionId, options = {}) {
    const parsed = await this.parseSession(sessionId);
    if (!parsed) return { data: [], cursor: { next: null } };
    return paginateMessages(parsed.messages, options);
  }

  // Memoizes in-flight parses (loadInitial fires getSession + listMessages
  // concurrently over the same file) and evicts old entries LRU-style.
  parseSession(sessionId) {
    const inflight = this.parseInflight.get(sessionId);
    if (inflight) return inflight;
    const promise = this.parseSessionUncached(sessionId)
      .catch((error) => {
        this.parseInflight.delete(sessionId);
        throw error;
      })
      .then((parsed) => {
        if (this.parseInflight.get(sessionId) === promise) this.parseInflight.delete(sessionId);
        return parsed;
      });
    this.parseInflight.set(sessionId, promise);
    return promise;
  }

  async parseSessionUncached(sessionId) {
    const entry = await this.findSessionEntry(sessionId);
    if (!entry) return null;
    const stat = fs.statSync(entry.file);
    if (stat.size > FileConnectorDriver.MAX_PARSE_BYTES) {
      throw new Error(
        `Session transcript is ${Math.round(stat.size / 1024 / 1024)} MB — too large to display (limit ${Math.round(FileConnectorDriver.MAX_PARSE_BYTES / 1024 / 1024)} MB).`,
      );
    }
    const cached = this.parseCache.get(sessionId);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      // LRU touch: re-insert at the end.
      this.parseCache.delete(sessionId);
      this.parseCache.set(sessionId, cached);
      return cached;
    }
    const parsed = await this.parseSessionFile(entry);
    this.parseCache.set(sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, ...parsed });
    while (this.parseCache.size > FileConnectorDriver.PARSE_CACHE_LIMIT) {
      const oldest = this.parseCache.keys().next().value;
      this.parseCache.delete(oldest);
    }
    return parsed;
  }
}

// Tool outputs can be enormous (command dumps, full file reads); cap them
// for display with an explicit truncation marker.
function capToolOutput(text) {
  const value = String(text ?? "");
  const limit = FileConnectorDriver.MAX_TOOL_OUTPUT_CHARS;
  return value.length > limit
    ? `${value.slice(0, limit)}\n… [truncated ${value.length - limit} characters]`
    : value;
}

// Synthetic pagination over an in-memory message list: emulates the v2
// cursor API (pages of `limit`, newest first, "next" points to older).
function paginateMessages(messages, options = {}) {
  const limit = Number(options.limit) > 0 ? Number(options.limit) : DEFAULT_MESSAGE_PAGE;
  let consumed = 0;
  if (typeof options.cursor === "string" && options.cursor.startsWith("offset:")) {
    consumed = Math.max(0, Number(options.cursor.slice(7)) || 0);
  }
  const end = Math.max(0, messages.length - consumed);
  const start = Math.max(0, end - limit);
  const page = messages.slice(start, end).reverse(); // newest→oldest
  const nextConsumed = consumed + page.length;
  return {
    data: page,
    cursor: { next: nextConsumed < messages.length ? `offset:${nextConsumed}` : null },
  };
}

// --- Claude Code --------------------------------------------------------------

class ClaudeCodeDriver extends FileConnectorDriver {
  supportsTokens() {
    return true; // summed usage available on chat open (full parse)
  }

  supportsTitles() {
    return "stored"; // ai-title lines
  }

  async health() {
    const root = this.rootPath();
    if (!fs.existsSync(root)) {
      return { ok: false, detail: `not found: ${root}` };
    }
    return { ok: true, detail: `Claude Code transcripts at ${root}` };
  }

  async enumerateSessions() {
    const root = this.rootPath();
    const configured = Array.isArray(this.config.directories) ? this.config.directories : [];
    const entries = [];
    let projectDirs = [];
    try {
      projectDirs = fs.readdirSync(root, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name);
    } catch {
      return entries;
    }
    for (const slug of projectDirs) {
      let files = [];
      try {
        files = fs.readdirSync(path.join(root, slug));
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        entries.push({
          id: file.replace(/\.jsonl$/, ""),
          file: path.join(root, slug, file),
          encodedDir: slug,
          directory: decodeEncodedDir(slug, configured),
        });
      }
    }
    return entries;
  }

  async findSessionEntry(sessionId) {
    const entries = await this.enumerateSessions();
    return entries.find((entry) => entry.id === sessionId) || null;
  }

  // Cheap scan: title/model from the tail (latest), timestamps from both
  // ends. Token totals need a full parse and stay empty in listings.
  async scanSession(entry) {
    const { head, tail, stat } = readHeadTail(entry.file, 64 * 1024, 256 * 1024);
    let firstTime = null;
    let lastTime = null;
    let title = null;
    let model = null;
    let lastType = null;
    const visitHead = (line) => {
      const ts = epochMs(line.timestamp);
      if (ts && firstTime == null) firstTime = ts;
    };
    const visitTail = (line) => {
      const ts = epochMs(line.timestamp);
      if (ts) lastTime = ts;
      if (line.type === "ai-title" && typeof line.aiTitle === "string" && line.aiTitle) title = line.aiTitle;
      if (line.type === "assistant" && line.message?.model) model = line.message.model;
      if (line.type === "user" || line.type === "assistant") lastType = line.type;
    };
    eachJsonLine(head, visitHead);
    // Small files (≤ headBytes) return an empty tail — the head IS the whole
    // file then, so scan it for title/model/lastType too (Cursor-style).
    eachJsonLine(tail || head, visitTail);
    return {
      title,
      model,
      agent: "claude-code",
      time_created: firstTime ?? Math.round(stat.birthtimeMs),
      time_updated: lastTime ?? Math.round(stat.mtimeMs),
      state: this.freshnessState(stat, lastType),
    };
  }

  freshnessState(stat, lastType) {
    if (Date.now() - stat.mtimeMs > RUNNING_STALE_MS) return "idle";
    // A session still awaiting its assistant reply reads as running.
    return lastType === "user" ? "running" : "idle";
  }

  async parseSessionFile(entry) {
    const text = fs.readFileSync(entry.file, "utf8");
    const messages = [];
    const usage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    let title = null;
    let model = null;
    let firstTime = null;
    let lastTime = null;
    // tool_use_id -> { messageIndex, part } for attaching later results.
    const pendingTools = new Map();
    let index = 0;
    eachJsonLine(text, (line) => {
      const ts = epochMs(line.timestamp);
      if (ts) {
        if (firstTime == null) firstTime = ts;
        lastTime = ts;
      }
      if (line.type === "ai-title" && line.aiTitle) {
        title = line.aiTitle;
        return;
      }
      if (line.isSidechain) return; // subagent transcripts
      if (line.type !== "user" && line.type !== "assistant") return;
      const message = line.message;
      if (!message || typeof message !== "object") return;
      if (line.type === "assistant") {
        if (message.model) model = message.model;
        const usageInfo = message.usage || {};
        usage.input += Number(usageInfo.input_tokens) || 0;
        usage.output += Number(usageInfo.output_tokens) || 0;
        usage.reasoning += Number(usageInfo.output_tokens_details?.thinking_tokens) || 0;
        usage.cacheRead += Number(usageInfo.cache_read_input_tokens) || 0;
        usage.cacheWrite += Number(usageInfo.cache_creation_input_tokens) || 0;
        const content = [];
        const blocks = Array.isArray(message.content) ? message.content : [];
        for (const block of blocks) {
          if (block?.type === "text" && block.text) {
            content.push({ type: "text", text: block.text });
          } else if (block?.type === "thinking" && block.thinking) {
            content.push({ type: "reasoning", text: block.thinking });
          } else if (block?.type === "tool_use") {
            const part = {
              type: "tool",
              id: block.id,
              name: block.name || "tool",
              state: { status: "running", input: block.input ?? {} },
            };
            content.push(part);
            if (block.id) pendingTools.set(block.id, part);
          }
        }
        messages.push({
          id: line.uuid || `claude-${index}`,
          type: "assistant",
          agent: "claude-code",
          model: message.model || null,
          time: { created: ts },
          content,
        });
        index += 1;
        return;
      }
      // user line: plain text or tool_result blocks
      const raw = message.content;
      if (typeof raw === "string") {
        messages.push({
          id: line.uuid || `claude-${index}`,
          type: "user",
          time: { created: ts },
          text: raw,
        });
        index += 1;
        return;
      }
      if (!Array.isArray(raw)) return;
      const textParts = [];
      for (const block of raw) {
        if (block?.type === "text" && block.text) {
          textParts.push(block.text);
        } else if (block?.type === "tool_result" && block.tool_use_id) {
          const part = pendingTools.get(block.tool_use_id);
          if (part) {
            pendingTools.delete(block.tool_use_id);
            const output = Array.isArray(block.content)
              ? block.content.map((b) => (b?.type === "text" ? b.text : "")).filter(Boolean).join("\n")
              : String(block.content ?? "");
            part.state = {
              status: block.is_error ? "error" : "completed",
              input: part.state.input,
              content: output ? [{ type: "text", text: capToolOutput(output) }] : [],
            };
          }
        }
      }
      if (textParts.length) {
        messages.push({
          id: line.uuid || `claude-${index}`,
          type: "user",
          time: { created: ts },
          text: textParts.join("\n\n"),
        });
        index += 1;
      }
    });
    return {
      session: {
        id: entry.id,
        title: title || "Untitled session",
        agent: "claude-code",
        model: model ? String(model) : null,
        cost: 0,
        tokens:
          usage.input || usage.output || usage.reasoning || usage.cacheRead || usage.cacheWrite
            ? {
                input: usage.input,
                output: usage.output,
                reasoning: usage.reasoning,
                cache: { read: usage.cacheRead, write: usage.cacheWrite },
              }
            : null,
        time: { created: firstTime, updated: lastTime },
        location: { directory: entry.directory },
      },
      messages,
    };
  }
}

// --- Codex CLI ------------------------------------------------------------------

class CodexDriver extends FileConnectorDriver {
  supportsTokens() {
    return true; // cumulative token_count events
  }

  async health() {
    const root = this.rootPath();
    if (!fs.existsSync(root)) {
      return { ok: false, detail: `not found: ${root}` };
    }
    return { ok: true, detail: `Codex CLI rollouts at ${root}` };
  }

  async enumerateSessions() {
    const root = this.rootPath();
    const entries = [];
    const walk = (directory, depth) => {
      let dirents = [];
      try {
        dirents = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const dirent of dirents) {
        const full = path.join(directory, dirent.name);
        if (dirent.isDirectory() && depth < 3) {
          walk(full, depth + 1);
          continue;
        }
        const match = /^rollout-(.+)-([0-9a-fA-F-]{36})\.jsonl(\.zst)?$/.exec(dirent.name);
        if (!match) continue;
        entries.push({
          id: match[2],
          file: full,
          compressed: !!match[3],
          // Filename time: rollout-YYYY-MM-DDTHH-MM-SS-<uuid> (time dashes
          // stand for colons).
          filenameTime: codexFilenameTime(match[1]),
          // cwd comes from session_meta during scan; placeholder until then.
          directory: "",
          extra: {},
        });
      }
    };
    walk(root, 0);
    // The same session can exist as both .jsonl and .jsonl.zst (cold
    // compression); prefer the plain file deterministically.
    const byId = new Map();
    for (const entry of entries) {
      const existing = byId.get(entry.id);
      if (!existing || (existing.compressed && !entry.compressed)) {
        byId.set(entry.id, entry);
      }
    }
    return [...byId.values()];
  }

  async findSessionEntry(sessionId) {
    const entries = await this.enumerateSessions();
    return entries.find((entry) => entry.id === sessionId) || null;
  }

  async readEntryText(entry, headBytes, tailBytes) {
    if (!entry.compressed) {
      if (headBytes || tailBytes) {
        const { head, tail, stat } = readHeadTail(entry.file, headBytes || 64 * 1024, tailBytes || 128 * 1024);
        return { head, tail, stat };
      }
      return { text: fs.readFileSync(entry.file, "utf8"), stat: fs.statSync(entry.file) };
    }
    const zstdPath = resolveZstdExecutable(this.config.zstdPath);
    const text = await runExternal(zstdPath, ["-dc", entry.file]);
    const stat = fs.statSync(entry.file);
    if (!headBytes && !tailBytes) {
      // The pre-parse stat.size check sees the COMPRESSED size; the cap
      // applies to what lands in the renderer heap — re-check decompressed.
      const bytes = Buffer.byteLength(text);
      if (bytes > FileConnectorDriver.MAX_PARSE_BYTES) {
        throw new Error(
          `Session transcript is ${Math.round(bytes / 1024 / 1024)} MB decompressed — too large to display (limit ${Math.round(FileConnectorDriver.MAX_PARSE_BYTES / 1024 / 1024)} MB).`,
        );
      }
      return { text, stat };
    }
    const size = text.length;
    return {
      head: text.slice(0, headBytes || 64 * 1024),
      tail: size > (tailBytes || 128 * 1024) ? text.slice(-(tailBytes || 128 * 1024)) : "",
      stat,
    };
  }

  async scanSession(entry) {
    if (entry.compressed) {
      // Compressed rollouts decompress on open only; listing uses filename
      // timestamps and a placeholder title.
      const stat = fs.statSync(entry.file);
      return {
        title: null,
        model: null,
        agent: "codex",
        time_created: entry.filenameTime ?? Math.round(stat.birthtimeMs),
        time_updated: Math.round(stat.mtimeMs),
        state: "idle",
        compressed: true,
      };
    }
    const { head, tail, stat } = await this.readEntryText(entry, 256 * 1024, 128 * 1024);
    let cwd = null;
    let title = null;
    let model = null;
    let firstTime = null;
    let lastTime = null;
    let tokens = null;
    let lastSignal = null;
    eachJsonLine(head, (line) => {
      if (line.type === "session_meta" && line.payload?.cwd) cwd = line.payload.cwd;
      const ts = epochMs(line.timestamp);
      if (ts && firstTime == null) firstTime = ts;
      if (!title && this.isUserPrompt(line)) {
        const text = this.promptText(line);
        if (!looksLikeInjectedContext(text)) title = deriveTitle(text);
      }
      if (line.type === "turn_context" && line.payload?.model) model = line.payload.model;
    });
    eachJsonLine(tail || head, (line) => {
      const ts = epochMs(line.timestamp);
      if (ts) lastTime = ts;
      if (line.type === "turn_context" && line.payload?.model) model = line.payload.model;
      const totals = line.payload?.info?.total_token_usage;
      if (line.type === "event_msg" && line.payload?.type === "token_count" && totals) {
        tokens = totals;
      }
      if (line.type === "event_msg") {
        const kind = line.payload?.type;
        if (kind === "task_started") lastSignal = "started";
        else if (kind === "task_complete" || kind === "task_end" || kind === "turn_aborted") lastSignal = "ended";
      }
    });
    if (cwd) entry.directory = cwd;
    return {
      title,
      model,
      agent: "codex",
      time_created: firstTime ?? Math.round(stat.birthtimeMs),
      time_updated: lastTime ?? Math.round(stat.mtimeMs),
      tokens_input: tokens ? Number(tokens.input_tokens) || 0 : 0,
      tokens_output: tokens ? Number(tokens.output_tokens) || 0 : 0,
      tokens_reasoning: tokens ? Number(tokens.reasoning_output_tokens) || 0 : 0,
      state: this.freshnessState(stat, lastSignal),
    };
  }

  freshnessState(stat, lastSignal) {
    if (Date.now() - stat.mtimeMs > RUNNING_STALE_MS) return "idle";
    return lastSignal === "started" ? "running" : "idle";
  }

  // User prompts arrive as response_item messages with role "user" — but the
  // CLI also injects context (AGENTS.md, permissions) as user/developer
  // messages. Real prompts read as plain prose without the wrappers.
  isUserPrompt(line) {
    if (line.type === "input_item") return true;
    if (line.type !== "response_item" || line.payload?.type !== "message") return false;
    if (line.payload.role !== "user") return false;
    return true;
  }

  promptText(line) {
    if (line.type === "input_item") {
      const payload = line.payload;
      return String(payload?.text ?? payload?.payload?.text ?? "");
    }
    const content = Array.isArray(line.payload?.content) ? line.payload.content : [];
    return content.map((block) => (block?.type === "input_text" ? block.text : "")).filter(Boolean).join("\n");
  }

  async parseSessionFile(entry) {
    const { text } = await this.readEntryText(entry);
    const messages = [];
    let cwd = null;
    let model = null;
    let title = null;
    let firstTime = null;
    let lastTime = null;
    let tokens = null;
    // Current turn's assistant message (parts accumulate in order).
    let turnMessage = null;
    const toolsByCallId = new Map();
    let index = 0;

    const flushTurn = () => {
      if (turnMessage && turnMessage.content.length) {
        messages.push(turnMessage);
        index += 1;
      }
      turnMessage = null;
    };
    const ensureTurn = (ts) => {
      if (!turnMessage) {
        turnMessage = {
          id: `codex-turn-${index}`,
          type: "assistant",
          agent: "codex",
          model: model || null,
          time: { created: ts },
          content: [],
        };
      }
      return turnMessage;
    };

    eachJsonLine(text, (line) => {
      const ts = epochMs(line.timestamp);
      if (ts) {
        if (firstTime == null) firstTime = ts;
        lastTime = ts;
      }
      const payload = line.payload;
      switch (line.type) {
        case "session_meta":
          cwd = payload?.cwd || cwd;
          break;
        case "turn_context":
          if (payload?.model) model = payload.model;
          break;
        case "event_msg": {
          const kind = payload?.type;
          if (kind === "token_count" && payload?.info?.total_token_usage) {
            tokens = payload.info.total_token_usage;
          }
          if (kind === "task_started") {
            flushTurn();
          } else if (kind === "task_complete" || kind === "task_end" || kind === "turn_aborted") {
            flushTurn();
          }
          break;
        }
        case "input_item":
        case "response_item": {
          if (payload?.type === "message") {
            const role = payload.role;
            const contentText = (Array.isArray(payload.content) ? payload.content : [])
              .map((block) => (block?.type === "output_text" || block?.type === "input_text" ? block.text : ""))
              .filter(Boolean)
              .join("\n");
            if (role === "assistant") {
              if (contentText) ensureTurn(ts).content.push({ type: "text", text: contentText });
            } else if (!looksLikeInjectedContext(contentText) && (line.type === "input_item" || role === "user")) {
              if (!title && contentText) title = deriveTitle(contentText);
              flushTurn();
              messages.push({
                id: `codex-${index}`,
                type: "user",
                time: { created: ts },
                text: contentText,
              });
              index += 1;
            } else {
              // developer / injected environment context — collapsed note
              flushTurn();
              messages.push({
                id: `codex-${index}`,
                type: "system",
                time: { created: ts },
                text: deriveTitle(contentText) || "context",
              });
              index += 1;
            }
          } else if (payload?.type === "reasoning") {
            const summary = Array.isArray(payload.summary)
              ? payload.summary.map((item) => item?.text || "").filter(Boolean).join("\n")
              : "";
            if (summary) ensureTurn(ts).content.push({ type: "reasoning", text: summary });
          } else if (payload?.type === "function_call" || payload?.type === "custom_tool_call") {
            // custom_tool_call is how apply_patch (file edits) is recorded:
            // {call_id, name, input} instead of {call_id, name, arguments}.
            const part = {
              type: "tool",
              id: payload.call_id,
              name: payload.name || "tool",
              state: { status: "running", input: payload.input ?? payload.arguments ?? "" },
            };
            ensureTurn(ts).content.push(part);
            if (payload.call_id) toolsByCallId.set(payload.call_id, part);
          } else if (payload?.type === "function_call_output" || payload?.type === "custom_tool_call_output") {
            const part = payload.call_id ? toolsByCallId.get(payload.call_id) : null;
            if (part) {
              toolsByCallId.delete(payload.call_id);
              part.state = {
                status: "completed",
                input: part.state.input,
                content: payload.output != null
                  ? [{ type: "text", text: capToolOutput(String(payload.output)) }]
                  : [],
              };
            }
          }
          break;
        }
        default:
          break;
      }
    });
    flushTurn();
    if (cwd) entry.directory = cwd;
    return {
      session: {
        id: entry.id,
        title: title || "Untitled session",
        agent: "codex",
        model: model ? String(model) : null,
        cost: 0,
        tokens: tokens
          ? {
              input: Number(tokens.input_tokens) || 0,
              output: Number(tokens.output_tokens) || 0,
              reasoning: Number(tokens.reasoning_output_tokens) || 0,
            }
          : null,
        time: { created: firstTime, updated: lastTime },
        location: { directory: cwd || entry.directory },
      },
      messages,
    };
  }
}

// --- Cursor Agent (IDE transcripts) ----------------------------------------------

class CursorDriver extends FileConnectorDriver {
  supportsTokens() {
    return false;
  }

  async health() {
    const root = this.rootPath();
    if (!fs.existsSync(root)) {
      return { ok: false, detail: `not found: ${root}` };
    }
    return { ok: true, detail: `Cursor agent transcripts at ${root}` };
  }

  async enumerateSessions() {
    const root = this.rootPath();
    const configured = Array.isArray(this.config.directories) ? this.config.directories : [];
    const entries = [];
    let projectDirs = [];
    try {
      projectDirs = fs.readdirSync(root, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name);
    } catch {
      return entries;
    }
    for (const encoded of projectDirs) {
      const transcriptsRoot = path.join(root, encoded, "agent-transcripts");
      let sessionDirs = [];
      try {
        sessionDirs = fs.readdirSync(transcriptsRoot, { withFileTypes: true })
          .filter((dirent) => dirent.isDirectory())
          .map((dirent) => dirent.name);
      } catch {
        continue;
      }
      for (const sessionId of sessionDirs) {
        const file = path.join(transcriptsRoot, sessionId, `${sessionId}.jsonl`);
        if (!fs.existsSync(file)) continue;
        entries.push({
          id: sessionId,
          file,
          encodedDir: encoded,
          directory: decodeEncodedDir(encoded, configured),
        });
      }
    }
    return entries;
  }

  async findSessionEntry(sessionId) {
    const entries = await this.enumerateSessions();
    return entries.find((entry) => entry.id === sessionId) || null;
  }

  // Transcripts carry no timestamps (file stat is the only clock) and no
  // titles (derived from the first user message). Freshness reads a small
  // tail so the LAST line decides running/idle even in long transcripts.
  async scanSession(entry) {
    const { head, tail, stat } = readHeadTail(entry.file, 64 * 1024, 8 * 1024);
    let title = null;
    let lastType = null;
    eachJsonLine(head, (line) => {
      if (line.role === "user" && !title) {
        const text = (Array.isArray(line.message?.content) ? line.message.content : [])
          .map((block) => (block?.type === "text" ? block.text : ""))
          .filter(Boolean)
          .join("\n");
        title = deriveTitle(text);
      }
    });
    const tailLines = tail ? String(tail).split(/\r?\n/).filter((l) => l.trim()) : [];
    const visitLast = (line) => {
      if (line.role) lastType = line.role;
      if (line.type === "turn_ended") lastType = "turn_ended";
    };
    // Prefer the true last line from the tail; fall back to the head for
    // small files (readHeadTail returns an empty tail then).
    if (tailLines.length) {
      for (let i = tailLines.length - 1; i >= 0; i -= 1) {
        try {
          visitLast(JSON.parse(tailLines[i]));
          break;
        } catch {
          continue;
        }
      }
    } else {
      eachJsonLine(head, visitLast);
    }
    return {
      title,
      model: null,
      agent: "cursor-agent",
      time_created: Math.round(stat.birthtimeMs),
      time_updated: Math.round(stat.mtimeMs),
      state: this.freshnessState(stat, lastType),
    };
  }

  freshnessState(stat, lastType) {
    if (Date.now() - stat.mtimeMs > RUNNING_STALE_MS) return "idle";
    return lastType === "assistant" ? "running" : "idle";
  }

  async parseSessionFile(entry) {
    const text = fs.readFileSync(entry.file, "utf8");
    const messages = [];
    let title = null;
    const lines = String(text || "").split(/\r?\n/);
    for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
      const trimmed = lines[lineNumber].trim();
      if (!trimmed) continue;
      let line;
      try {
        line = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!line || typeof line !== "object") continue;
      if (line.type === "turn_ended") {
        // Transcripts record at most one turn_ended per file (a clean end);
        // with no tool outputs persisted, finalize all open tools there.
        for (const message of messages) {
          for (const part of message.content || []) {
            if (part.type === "tool" && part.state.status === "running") {
              part.state.status = "completed";
            }
          }
        }
        continue;
      }
      if (!line.role) continue;
      const blocks = Array.isArray(line.message?.content) ? line.message.content : [];
      if (line.role === "user") {
        const textParts = blocks
          .map((block) => (block?.type === "text" ? block.text : ""))
          .filter(Boolean);
        if (textParts.length) {
          if (!title) title = deriveTitle(textParts.join("\n"));
          messages.push({
            id: `cursor-l${lineNumber}`,
            type: "user",
            time: null,
            text: extractPromptText(textParts.join("\n\n")),
          });
        }
        continue;
      }
      if (line.role === "assistant") {
        const content = [];
        for (const block of blocks) {
          if (block?.type === "text" && block.text) {
            content.push({ type: "text", text: block.text });
          } else if (block?.type === "tool_use") {
            content.push({
              type: "tool",
              id: block.id || `cursor-tool-${lineNumber}-${content.length}`,
              name: block.name || "tool",
              // Transcripts never record tool outputs; inputs are final.
              state: { status: "running", input: block.input ?? {} },
            });
          }
        }
        if (content.length) {
          messages.push({
            id: `cursor-l${lineNumber}`,
            type: "assistant",
            agent: "cursor-agent",
            model: null,
            time: null,
            content,
          });
        }
      }
    }
    return {
      session: {
        id: entry.id,
        title: title || "Untitled session",
        agent: "cursor-agent",
        model: null,
        cost: 0,
        tokens: null,
        time: {
          created: Math.round(fs.statSync(entry.file).birthtimeMs),
          updated: Math.round(fs.statSync(entry.file).mtimeMs),
        },
        location: { directory: entry.directory },
      },
      messages,
    };
  }
}

// --- OpenCode v1 (legacy SQLite) ------------------------------------------------
//
// v1 stored sessions in the same opencode.db: a `session` table (columns
// nearly identical to session_v2) plus `message`/`part` tables where each
// message's content parts live as separate rows (ULID ids, lexicographically
// chronological). Read-only and historical — no server, no event stream.

class OpenCode1Driver extends ConnectorDriver {
  constructor(plugin, connector) {
    super(plugin, connector);
    // sessionId -> { messages, at }: historical data, but a still-running
    // legacy opencode appends — entries expire so Refresh picks them up.
    this.parseCache = new Map();
  }

  static CACHE_TTL_MS = 30 * 1000;

  capabilities() {
    return {
      listing: "db",
      live: "none",
      messages: true,
      pagination: true, // in-memory over the session's merged messages
      chat: false,
      models: false,
      agents: false,
      permissions: false,
      questions: false,
      drafts: false,
      tokens: true,
      cost: true,
      titles: "stored",
    };
  }

  async health() {
    const settings = this.config;
    if (!fs.existsSync(settings.databasePath)) {
      return { ok: false, detail: `not found: ${settings.databasePath}` };
    }
    const tables = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'message', 'part')",
    );
    const found = new Set(tables.map((row) => row.name));
    if (!found.has("session")) {
      return { ok: false, detail: `no v1 'session' table in ${settings.databasePath}` };
    }
    const count = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      "SELECT COUNT(*) AS n FROM session",
    );
    return {
      ok: true,
      detail: `OpenCode v1 database (${count[0]?.n || 0} sessions)${found.has("message") ? "" : " — messages missing"}`,
    };
  }

  streamConnected() {
    return false;
  }

  dispose() {
    this.parseCache.clear();
  }

  async listSessions(options = {}) {
    const settings = this.config;
    if (!fs.existsSync(settings.databasePath)) {
      throw new Error(`Database not found: ${settings.databasePath}`);
    }
    const { basedir, directories } = this.plugin.resolveDirectories(options, this.connector);
    if (!directories.length) return [];
    const customSql = validateSqlWhereFragment(
      options.customSql !== undefined ? options.customSql : settings.customSql,
    );
    // SQLite fallback state detection, v1 flavor: the newest message being
    // an unanswered user prompt (or an uncompleted assistant reply) reads
    // as running within the freshness window.
    const stateJoin =
      " LEFT JOIN message lm ON lm.session_id = session.id"
      + " AND lm.time_created = (SELECT MAX(time_created) FROM message WHERE session_id = session.id)";
    // Exact entries → IN list; "/*" entries → the directory itself plus
    // everything beneath it (substr, not LIKE — see the v2 driver).
    const { exact, subtree } = splitDirGlobs(directories);
    const clauses = [];
    if (exact.size) {
      clauses.push(`session.directory IN (${[...exact].map(quoteSql).join(", ")})`);
    }
    for (const base of subtree) {
      const prefix = `${base}/`;
      clauses.push(
        `(session.directory = ${quoteSql(base)} OR substr(session.directory, 1, ${prefix.length}) = ${quoteSql(prefix)})`,
      );
    }
    if (customSql) clauses.push(`(${customSql})`);
    const rows = (
      await runSqlite(
        settings.sqlitePath,
        settings.databasePath,
        `SELECT session.id, session.directory, session.title, session.model, session.agent, session.time_created, session.time_updated, session.cost, session.tokens_input, session.tokens_output, session.tokens_reasoning, session.time_archived, session.version`
        + `, json_extract(lm.data, '$.role') AS last_message_role`
        + `, json_extract(lm.data, '$.time.completed') AS last_completed`
        + `, lm.time_updated AS last_message_time`
        + ` FROM session${stateJoin} WHERE ${clauses.join(" AND ")} ORDER BY session.time_updated DESC`,
      )
    ).map((row) =>
      this.plugin.decorateRow(
        {
          ...row,
          time_suspended: null,
          state: this.heuristicState(row),
          connectorId: this.connector.id,
          connectorName: this.connector.name,
          source: "opencode1",
          readOnly: true,
        },
        basedir,
      ),
    );
    return rows.sort((a, b) => Number(b.time_updated || 0) - Number(a.time_updated || 0));
  }

  heuristicState(row) {
    const fresh = (value) => Number(value) && Date.now() - Number(value) < RUNNING_STALE_MS;
    if (
      (row.last_message_role === "assistant" && row.last_completed == null && fresh(row.last_message_time)) ||
      (row.last_message_role === "user" && fresh(row.time_updated))
    ) {
      return "running";
    }
    return "idle";
  }

  // Pinned-id lookups (widget mode); v1 sessions are historical, so rows
  // render idle like the v2 path's un-hinted lookups.
  async loadSessionRowsByIds(ids) {
    const settings = this.config;
    const rows = [];
    const missing = [];
    for (const id of ids) {
      try {
        const found = await runSqlite(
          settings.sqlitePath,
          settings.databasePath,
          `SELECT id, directory, title, model, agent, time_created, time_updated, cost, tokens_input, tokens_output, tokens_reasoning, time_archived, version FROM session WHERE id = ${quoteSql(id)} LIMIT 1`,
        );
        const row = found[0];
        if (row) {
          rows.push(
            this.plugin.decorateRow(
              {
                ...row,
                time_suspended: null,
                state: "idle",
                connectorId: this.connector.id,
                connectorName: this.connector.name,
                source: "opencode1",
                readOnly: true,
              },
              "",
            ),
          );
        } else {
          missing.push(id);
        }
      } catch {
        missing.push(id);
      }
    }
    return { rows, missing };
  }

  async getSession(sessionId) {
    const settings = this.config;
    const rows = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      `SELECT id, directory, title, agent, model, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated FROM session WHERE id = ${quoteSql(sessionId)} LIMIT 1`,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      title: row.title || "Untitled session",
      agent: row.agent || "",
      model: row.model || null,
      cost: row.cost || 0,
      tokens: {
        input: row.tokens_input || 0,
        output: row.tokens_output || 0,
        reasoning: row.tokens_reasoning || 0,
        cache: { read: row.tokens_cache_read || 0, write: row.tokens_cache_write || 0 },
      },
      time: { created: row.time_created, updated: row.time_updated },
      location: { directory: row.directory },
    };
  }

  async listMessages(sessionId, options = {}) {
    const messages = await this.loadMessages(sessionId);
    return paginateMessages(messages, options);
  }

  async loadMessages(sessionId) {
    const cached = this.parseCache.get(sessionId);
    if (cached && Date.now() - cached.at < OpenCode1Driver.CACHE_TTL_MS) {
      return cached.messages;
    }
    const settings = this.config;
    // Field-level extraction instead of raw `data`: the sqlite3 CLI's JSON
    // output mode is pathologically slow escaping large TEXT blobs (v1
    // message envelopes embed summary diffs up to ~500KB), while scalar
    // json_extract calls stay instant. Display-heavy fields are capped.
    const messageRows = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      `SELECT id, time_created`
      + `, json_extract(data, '$.role') AS role`
      + `, json_extract(data, '$.agent') AS agent`
      + `, json_extract(data, '$.time.created') AS data_created`
      + `, json_extract(data, '$.time.completed') AS data_completed`
      + `, json_extract(data, '$.model') AS model_json`
      + `, json_extract(data, '$.providerID') AS provider_id`
      + `, json_extract(data, '$.modelID') AS model_id`
      + `, json_extract(data, '$.error.data.message') AS error_message`
      + ` FROM message WHERE session_id = ${quoteSql(sessionId)} ORDER BY time_created, id`,
    );
    const partRows = await runSqlite(
      settings.sqlitePath,
      settings.databasePath,
      `SELECT id, message_id`
      + `, json_extract(data, '$.type') AS type`
      + `, substr(json_extract(data, '$.text'), 1, 500000) AS text`
      + `, json_extract(data, '$.tool') AS tool`
      + `, json_extract(data, '$.state.status') AS status`
      + `, substr(json_extract(data, '$.state.input'), 1, 100000) AS input`
      + `, substr(json_extract(data, '$.state.output'), 1, 50000) AS output`
      + `, json_extract(data, '$.state.error') AS state_error`
      + `, json_extract(data, '$.files') AS files`
      + ` FROM part WHERE session_id = ${quoteSql(sessionId)} ORDER BY id`,
    );
    const partsByMessage = new Map();
    for (const row of partRows) {
      if (!row.type) continue;
      if (!partsByMessage.has(row.message_id)) partsByMessage.set(row.message_id, []);
      partsByMessage.get(row.message_id).push(row);
    }
    const messages = [];
    for (const row of messageRows) {
      const content = [];
      const userText = [];
      const parts = partsByMessage.get(row.id) || [];
      for (const part of parts) {
        if (part.type === "text" && part.text) {
          if (row.role === "user") userText.push(part.text);
          else content.push({ type: "text", text: part.text });
        } else if (part.type === "reasoning" && part.text) {
          content.push({ type: "reasoning", text: part.text });
        } else if (part.type === "tool") {
          content.push({
            type: "tool",
            id: part.id,
            name: part.tool || "tool",
            state: {
              status: part.status || "completed",
              input: part.input ?? "",
              content: part.output != null ? [{ type: "text", text: capToolOutput(String(part.output)) }] : [],
              ...(part.state_error ? { error: { message: String(part.state_error) } } : {}),
            },
          });
        } else if (part.type === "patch") {
          let files = part.files;
          if (typeof files === "string") {
            try {
              files = JSON.parse(files);
            } catch {
              files = [];
            }
          }
          content.push({
            type: "tool",
            id: part.id,
            name: "patch",
            state: {
              status: "completed",
              input: JSON.stringify(Array.isArray(files) ? files : [], null, 2),
              content: [],
            },
          });
        }
        // step-start / step-finish / file / compaction / subtask: skipped
      }
      let model = null;
      if (typeof row.model_json === "string" && row.model_json.startsWith("{")) {
        try {
          model = JSON.parse(row.model_json);
        } catch {
          model = null;
        }
      } else if (row.provider_id || row.model_id) {
        model = { providerID: row.provider_id, modelID: row.model_id, id: row.model_id };
      }
      if (row.role === "user") {
        if (userText.length) {
          messages.push({
            id: row.id,
            type: "user",
            agent: row.agent || "",
            time: { created: row.data_created ?? row.time_created },
            text: userText.join("\n\n"),
          });
        }
        continue;
      }
      if (row.role === "assistant") {
        // Aborted turns leave part-less assistant messages; rendering them
        // as empty "…" pending dots would read as streaming in a connector
        // that can never stream.
        if (!content.length) continue;
        messages.push({
          id: row.id,
          type: "assistant",
          agent: row.agent || "",
          model,
          error: row.error_message ? { message: row.error_message } : undefined,
          time: {
            created: row.data_created ?? row.time_created,
            completed: row.data_completed ?? null,
          },
          content,
        });
      }
    }
    this.parseCache.set(sessionId, { messages, at: Date.now() });
    // Bound the cache the same way file drivers do.
    while (this.parseCache.size > FileConnectorDriver.PARSE_CACHE_LIMIT) {
      const oldest = this.parseCache.keys().next().value;
      this.parseCache.delete(oldest);
    }
    return messages;
  }
}

function createDriverFor(plugin, connector) {
  switch (connector.kind) {
    case "opencode1":
      return new OpenCode1Driver(plugin, connector);
    case "claude-code":
      return new ClaudeCodeDriver(plugin, connector);
    case "codex":
      return new CodexDriver(plugin, connector);
    case "cursor":
      return new CursorDriver(plugin, connector);
    case "opencode2":
    default:
      return new OpenCode2Driver(plugin, connector);
  }
}

// Capabilities for API surfacing; a broken descriptor must not take the
// whole config() call down with it.
function safeCapabilities(driver) {
  try {
    return driver.capabilities();
  } catch {
    return null;
  }
}

// Owns the drivers, resolves connectors by id/name, and picks the default
// one. Failures stay scoped to a connector: the registry never propagates
// one driver's errors into another's calls.
//
// Note: settings edits mutate the shared connector/config objects drivers
// hold references to, so no rebuild/diff pass is needed — only add/delete
// (and enable/disable) touch the registry. Per-connector status recording
// (lastError) arrives with the settings polish phase.
class ConnectorRegistry {
  constructor(plugin) {
    this.plugin = plugin;
    this.entries = new Map(); // connector id -> { connector, driver }
  }

  init() {
    for (const connector of this.plugin.settings.connectors || []) {
      this.create(connector);
    }
  }

  create(connector) {
    if (this.entries.has(connector.id)) return this.entries.get(connector.id);
    const entry = { connector, driver: createDriverFor(this.plugin, connector) };
    this.entries.set(connector.id, entry);
    // Disabled connectors stay registered (chats may still reference them)
    // but do not keep a live event connection.
    if (connector.enabled) entry.driver.start();
    return entry;
  }

  remove(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    entry.driver.dispose();
  }

  dispose() {
    for (const id of [...this.entries.keys()]) this.remove(id);
  }

  all() {
    return [...this.entries.values()];
  }

  enabled() {
    return this.all().filter(({ connector }) => connector.enabled);
  }

  get(id) {
    return (id && this.entries.get(id)) || null;
  }

  byName(name) {
    if (!name) return null;
    return this.all().find(({ connector }) => connector.name === name) || null;
  }

  // The configured default, else the first enabled connector; null when the
  // plugin has no usable connector at all.
  defaultConnector() {
    const preferred = this.get(this.plugin.settings.defaultConnectorId);
    if (preferred && preferred.connector.enabled) return preferred;
    return this.enabled()[0] || null;
  }
}

// ---------------------------------------------------------------------------
// Session notes. One ordinary markdown file per session, attached via a
// `session:` frontmatter id — never via the filename, so notes survive
// renames and moves anywhere in the vault. Lookup rides on Obsidian's
// metadataCache (frontmatter is already parsed in memory): one index pass
// at startup, then incremental updates from cache events. Works for every
// connector — notes live in the vault, not in the backend.
// ---------------------------------------------------------------------------

class SessionNotes {
  constructor(plugin) {
    this.plugin = plugin;
    // sessionId -> TFile (lookup) and TFile -> sessionId (bookkeeping, so a
    // frontmatter edit removes the stale mapping without a full rebuild).
    this.bySession = new Map();
    this.sessionByFile = new Map();
    // sessionId -> Map<normalizedTag, {display, frontmatter, inline}>
    this.tagsBySession = new Map();
  }

  // Accepts the `session` frontmatter value in its YAML-decoded form.
  static sessionKeyOf(frontmatter) {
    const value = frontmatter?.session;
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number") return String(value);
    return null;
  }

  // Extracts the note's tags with Obsidian tag-pane semantics: the
  // frontmatter `tags` property (list, comma string, or scalar) plus inline
  // #tags from the body. Keys are normalized (lowercase, no "#") for
  // case-insensitive matching; `display` keeps the first-seen spelling.
  static tagsOf(cache) {
    const tags = new Map();
    const add = (raw, source) => {
      const display = String(raw ?? "")
        .replace(/^#/, "")
        .trim();
      if (!display) return;
      const key = display.toLowerCase();
      const entry = tags.get(key) || { display, frontmatter: false, inline: false };
      if (source === "frontmatter") entry.frontmatter = true;
      else entry.inline = true;
      tags.set(key, entry);
    };
    const fmTags = cache?.frontmatter?.tags;
    if (Array.isArray(fmTags)) fmTags.forEach((tag) => add(tag, "frontmatter"));
    else if (typeof fmTags === "string") fmTags.split(",").forEach((tag) => add(tag, "frontmatter"));
    else if (typeof fmTags === "number") add(String(fmTags), "frontmatter");
    for (const tag of cache?.tags || []) add(tag?.tag, "inline");
    return tags;
  }

  // Stable serialization of a tag map for change detection.
  static tagsSignature(tags) {
    return [...tags.entries()]
      .map(([key, info]) => `${key}:${info.display}:${info.frontmatter ? 1 : 0}:${info.inline ? 1 : 0}`)
      .sort()
      .join("|");
  }

  // Startup / metadata-resolved pass. Cheap: reads only cached metadata,
  // never touches the disk.
  buildIndex() {
    this.bySession.clear();
    this.sessionByFile.clear();
    this.tagsBySession.clear();
    for (const file of this.app.vault.getMarkdownFiles()) this.indexFile(file);
  }

  // Upsert one file's index entry from its (possibly just-changed) cache.
  // Returns true only when the id → file mapping or the session's tag set
  // actually changed (callers refresh dashboards on true; tag-less body
  // edits must not trigger it).
  indexFile(file) {
    const previousId = this.sessionByFile.get(file) || null;
    let cache = null;
    try {
      cache = this.app.metadataCache.getFileCache(file);
    } catch {
      cache = null;
    }
    const id = cache ? SessionNotes.sessionKeyOf(cache.frontmatter) : null;
    if (!id) {
      if (!previousId) return false;
      this.sessionByFile.delete(file);
      if (this.bySession.get(previousId) === file) {
        this.bySession.delete(previousId);
        this.tagsBySession.delete(previousId);
      }
      return true;
    }
    const tags = SessionNotes.tagsOf(cache);
    const previousTags = this.tagsBySession.get(id) || null;
    const tagsChanged =
      !previousTags || SessionNotes.tagsSignature(previousTags) !== SessionNotes.tagsSignature(tags);
    if (previousId === id && this.bySession.get(id) === file) {
      if (tagsChanged) this.tagsBySession.set(id, tags);
      return tagsChanged;
    }
    if (previousId && previousId !== id && this.bySession.get(previousId) === file) {
      this.bySession.delete(previousId);
      this.tagsBySession.delete(previousId);
    }
    this.bySession.set(id, file);
    this.sessionByFile.set(file, id);
    this.tagsBySession.set(id, tags);
    return true;
  }

  // Returns true when a mapping was actually removed.
  unindexFile(file) {
    const id = this.sessionByFile.get(file);
    if (!id) return false;
    this.sessionByFile.delete(file);
    if (this.bySession.get(id) === file) {
      this.bySession.delete(id);
      this.tagsBySession.delete(id);
    }
    return true;
  }

  // Renames mutate the TFile in place, so both maps stay valid — nothing to do.

  find(sessionId) {
    return this.bySession.get(sessionId) || null;
  }

  // Session tags as Map<normalized, {display, frontmatter, inline}>; empty
  // (never null) for sessions without a note — callers iterate freely.
  tags(sessionId) {
    return this.tagsBySession.get(sessionId) || new Map();
  }

  // Returns the existing note for the session, or creates one in the notes
  // folder as `<session-id>-<title>.md`. Filename collisions get a numeric
  // suffix; the index is authoritative, so this is cosmetic only.
  async ensureNote(sessionId, meta = {}) {
    const existing = this.find(sessionId);
    if (existing) return existing;
    const folder = this.plugin.settings.notesDir;
    try {
      await this.app.vault.createFolder(folder);
    } catch {
      // Already exists — the happy path.
    }
    const base = `${sessionId}-${sanitizeNoteName(meta.title)}`;
    for (let attempt = 1; ; attempt += 1) {
      if (attempt > 26) throw new Error("could not find a free note filename");
      const name = attempt === 1 ? base : `${base}-${attempt}`;
      const notePath = `${folder}/${name}.md`;
      if (this.app.vault.getAbstractFileByPath(notePath)) continue;
      const content = buildNoteContent({
        sessionId,
        connectorName: meta.connectorName || "",
        title: meta.title || "",
      });
      try {
        const file = await this.app.vault.create(notePath, content);
        // The metadata cache may not have parsed the new file yet; seed the
        // index directly so an immediate reopen finds it, and let dashboards
        // know an attachment appeared.
        this.bySession.set(sessionId, file);
        this.sessionByFile.set(file, sessionId);
        this.plugin.scheduleListRefresh();
        return file;
      } catch (error) {
        if (attempt > 25) throw error;
        // Raced with a concurrent create — retry with the next suffix.
      }
    }
  }

  get app() {
    return this.plugin.app;
  }
}

// ---------------------------------------------------------------------------
// Dashboard (session list) — same renderer for the dedicated view and for
// ```vibed blocks embedded in notes.
// ---------------------------------------------------------------------------

class SessionsDashboard {
  // Obsidian access for modals/menus launched from toolbar actions — the
  // class itself only ever receives the plugin.
  get app() {
    return this.plugin.app;
  }

  constructor(plugin, container, options = {}) {
    this.plugin = plugin;
    this.container = container;
    this.options = options;
    this.sessions = [];
    this.filterQuery = { tags: [], states: [], dirs: [], models: [], phrases: [] };
    this.filterMenuEl = null;
    this.filterMenuDismiss = null;
    this.visible = DEFAULT_PAGE_SIZE;
    // State badges on screen: { el, row, text }. The minute clock re-labels
    // them without a re-render (spec/022).
    this.badgeEls = [];
    // Parents whose subsession list is expanded (show all instead of active
    // only). Keyed by parent session id; reset naturally on reload.
    this.expandedSubs = new Set();
    this.disposed = false;
    // Connectors are referenced by name in block configs; omitting one uses
    // the default connector. An unknown name is a visible error, not a
    // silent fallback.
    const connectorName =
      typeof options.connector === "string" && options.connector.trim()
        ? options.connector.trim()
        : null;
    // Explicitly named connectors pin this dashboard; without a name the
    // dashboard follows the default connector as settings change.
    this.requestedConnectorName = connectorName;
    this.connectorEntry = null;
    this.connectorId = null;
    this.connectorError = null;
    this.notices = { errors: [], warnings: [] };
  }

  // (Re)resolves the connector binding; runs on every load so default
  // switches, disables, and deletions take effect in mounted dashboards.
  refreshConnectorBinding() {
    if (this.requestedConnectorName) {
      const entry = this.plugin.registry.byName(this.requestedConnectorName);
      this.connectorEntry = entry;
      this.connectorId = entry?.connector.id || null;
      this.connectorError = entry ? null : `Unknown connector: ${this.requestedConnectorName}`;
      return;
    }
    this.connectorEntry = this.plugin.registry.defaultConnector();
    this.connectorId = this.connectorEntry?.connector.id || null;
    this.connectorError = null;
  }

  driver() {
    return this.connectorEntry?.driver || null;
  }

  connectorLabel() {
    // Chip text: show the connector name when it is not the implicit default.
    const name = this.connectorEntry?.connector.name;
    if (!name) return "";
    return name === this.plugin.registry.defaultConnector()?.connector.name ? "" : name;
  }

  basePageSize() {
    const block = Number(this.options.pageSize);
    if (Number.isFinite(block) && block > 0) return block;
    const setting = Number(this.plugin.settings?.pageSize);
    if (Number.isFinite(setting) && setting > 0) return setting;
    return DEFAULT_PAGE_SIZE;
  }

  layout() {
    return String(this.options.layout || "cards").toLowerCase() === "table" ? "table" : "cards";
  }

  // Serializes this dashboard (block options + current filter) back into a
  // vibed block body. Filter criteria the DSL can't express (is:/dir:/model:
  // and free text) ride along as a `# filter:` comment — the parser skips
  // `#` lines, so the pasted block still renders the unfiltered view while
  // the comment documents what the user had dialed in.
  copyAsBlock() {
    const filter = this.filterQuery || { tags: [], states: [], dirs: [], models: [], phrases: [] };
    const tags = [...new Set([...normalizeTagList(this.options.tags), ...filter.tags])];
    const hasCommentOnlyFilter =
      filter.states.length || filter.dirs.length || filter.models.length || filter.phrases.length;
    const defaultName = this.plugin.registry.defaultConnector()?.connector.name;
    const connectorName =
      this.requestedConnectorName ||
      (this.connectorEntry?.connector.name && this.connectorEntry.connector.name !== defaultName
        ? this.connectorEntry.connector.name
        : "");
    const body = composeVibedBlock({
      connector: connectorName,
      basedir: this.options.basedir,
      dirs: this.options.dirs,
      tags,
      archived: blockFlag(this.options.archived) ? "true" : "",
      layout: this.layout(),
      pageSize: this.options.pageSize,
      title: this.options.showSettings ? "" : this.options.title,
      comment: hasCommentOnlyFilter && this.filterInput ? `active filter: ${this.filterInput.value}` : "",
    });
    copyTextToClipboard(
      `\`\`\`vibed\n${body}\n\`\`\``,
      "vibed block copied — paste it into any note",
    );
  }

  // Explicit `sessions:` ids listed in the block (deduped, order preserved).
  pinnedSessionIds() {
    const raw = this.options.sessions;
    if (!Array.isArray(raw)) return [];
    return [...new Set(raw.map((id) => String(id || "").trim()).filter(Boolean))];
  }

  // Widget mode: only explicit session ids, no dirs — a clean pinned strip
  // without the toolbar (refresh/search/new).
  sessionsOnlyMode() {
    return (
      this.pinnedSessionIds().length > 0 &&
      this.options.dirs === undefined &&
      this.options.directories === undefined
    );
  }

  async mount() {
    const { container } = this;
    container.addClass("opencode-sessions-dashboard");

    if (this.options.title) {
      container.createEl("h2", { text: String(this.options.title) });
    }

    if (!this.sessionsOnlyMode()) {
      const toolbar = container.createDiv({ cls: "opencode-sessions-cards-toolbar" });
      this.statusEl = toolbar.createSpan({ cls: "opencode-sessions-cards-count", text: "Loading…" });
      this.filterInput = toolbar.createEl("input", {
        type: "search",
        cls: "opencode-sessions-cards-filter",
        placeholder: "Filter: #tag, is:state, dir:, model:, or title…",
      });
      this.filterInput.addEventListener("input", () => {
        this.filterQuery = parseFilterQuery(this.filterInput.value);
        this.visible = this.basePageSize();
        this.render();
      });
      // Advanced filters: a popover of per-criteria chips (tags, state,
      // model, directory) that edits the same query string as the input.
      const filterTools = toolbar.createDiv({ cls: "opencode-sessions-filter-tools" });
      this.filterToolsEl = filterTools;
      const toolButton = (parent, icon, label, title) => {
        const button = parent.createEl("button", {
          cls: "opencode-sessions-tool-button",
          attr: { "aria-label": label, title: title || label },
        });
        setIcon(button, icon);
        return button;
      };
      toolButton(filterTools, "list-filter", "Advanced filters").addEventListener("click", () =>
        this.toggleFilterMenu(),
      );
      // Copy the block's own config plus the active filter back as a vibed
      // block — the round-trip direction of authoring: filter here, paste
      // the snippet anywhere.
      toolButton(filterTools, "copy", "Copy as vibed block").addEventListener("click", () =>
        this.copyAsBlock(),
      );
      // Icon-only action buttons keep the toolbar compact in narrow embeds.
      toolButton(toolbar, "rotate-cw", "Refresh", "Refresh sessions").addEventListener("click", () =>
        this.load(),
      );
      // Tools menu: the OpenCode config sync tool (spec/018) first, then
      // help and authoring (spec/013) — one menu deep, so vibed keeps a
      // single sidebar presence.
      const toolsButton = toolButton(toolbar, "hammer", "Tools", "Tools: sync OpenCode config, help and authoring");
      if (!toolsButton.querySelector("svg")) setIcon(toolsButton, "wrench"); // icon set fallback
      toolsButton.addEventListener("click", (event) => {
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle(isPlainObject(this.options.opencode) ? "Sync OpenCode config…" : "Sync OpenCode config (the block has no opencode: key)")
            .setIcon("file-diff")
            .setDisabled(!isPlainObject(this.options.opencode))
            .onClick(() => this.openOpenCodeSync()),
        );
        menu.addSeparator();
        menu.addItem((item) =>
          item
            .setTitle("Quick-start guide")
            .setIcon("book-open")
            .onClick(() => new VibedHelpModal(this.app, this.plugin).open()),
        );
        menu.addSeparator();
        menu.addItem((item) =>
          item
            .setTitle("Insert session dashboard block")
            .setIcon("plus")
            .onClick(() => new VibedInsertModal(this.app, this.plugin).open()),
        );
        menu.addItem((item) =>
          item
            .setTitle("Save AI agent reference (AGENTS.md)")
            .setIcon("file-code")
            .onClick(() => new AgentReferenceFolderModal(this.app, this.plugin).open()),
        );
        menu.showAtMouseEvent(event);
      });
      // New sessions need a drafts-capable connector (OpenCode v2) — the
      // dashboard's own connector, not whatever is globally default.
      let draftsCapable = false;
      try {
        draftsCapable = !!this.plugin
          .driverForOptions({ connector: this.requestedConnectorName || undefined })
          ?.capabilities().drafts;
      } catch {
        draftsCapable = false;
      }
      if (draftsCapable) {
        toolButton(toolbar, "plus", "New session", "Start a new session").addEventListener("click", () => {
          // Snippet config (spec/007): extracted per click so live edits to
          // the block apply without remounting the dashboard.
          let snippet = null;
          try {
            snippet = extractSnippetSessionConfig(this.options);
          } catch (error) {
            new Notice(error.message);
            return;
          }
          this.plugin.newSession({
            dirs: this.options.dirs,
            basedir: this.options.basedir,
            connector: this.requestedConnectorName || undefined,
            snippet,
          });
        });
      }
      if (this.options.showSettings) {
        toolButton(toolbar, "settings", "Settings").addEventListener("click", () =>
          this.plugin.openSettings(),
        );
      }
    }

    // Config-level notices between the toolbar and the list: errors first
    // (e.g. `~` on an API-only connector), then warnings (e.g. subtree
    // globs without direct database access, empty directory config).
    this.noticesEl = container.createDiv({ cls: "opencode-sessions-notices" });
    this.errorEl = container.createDiv({ cls: "opencode-sessions-status" });
    this.listEl = container.createDiv({
      cls: this.layout() === "table" ? "opencode-sessions-table-wrap" : "opencode-sessions-cards",
    });
    this.moreButton = container.createEl("button", {
      cls: "opencode-sessions-cards-more",
      text: "Show more",
    });
    this.moreButton.addEventListener("click", () => {
      this.visible += this.basePageSize();
      this.render();
    });

    this.visible = this.basePageSize();
    this.unsubscribe = this.plugin.subscribe(() => this.load());
    // The minute clock (spec/022) re-labels badges; it never reloads.
    this.unsubscribeClock =
      typeof this.plugin.subscribeClock === "function"
        ? this.plugin.subscribeClock(() => this.tickClock())
        : null;
    await this.load();
  }

  destroy() {
    this.disposed = true;
    this.closeFilterMenu();
    if (this.unsubscribe) this.unsubscribe();
    if (this.unsubscribeClock) this.unsubscribeClock();
    this.badgeEls = [];
  }

  async load() {
    if (this.disposed) return;
    this.refreshConnectorBinding();
    this.notices = this.computeNotices();
    this.renderNotices();
    if (this.connectorError) {
      this.errorEl.setText(`OpenCode sessions error: ${this.connectorError}`);
      this.sessions = [];
      this.render();
      return;
    }
    const driver = this.driver();
    if (!driver || !this.connectorEntry.connector.enabled) {
      this.errorEl.setText("No connector configured — add one in OpenCode Sessions settings.");
      this.sessions = [];
      this.render();
      return;
    }
    const pinnedIds = this.pinnedSessionIds();
    let pinnedRows = [];
    let missingRows = [];
    try {
      if (pinnedIds.length) {
        const { rows, missing } = await driver.loadSessionRowsByIds(pinnedIds);
        pinnedRows = rows;
        missingRows = missing.map((id) => this.plugin.missingSessionRow(id, this.connectorEntry));
      }
      if (this.sessionsOnlyMode()) {
        this.sessions = [...pinnedRows, ...missingRows];
      } else {
        const rows = await driver.listSessions({
          dirs: this.options.dirs,
          basedir: this.options.basedir,
          archived: blockFlag(this.options.archived),
        });
        // Pinned sessions lead; exclude them from the directory-driven list
        // so nothing shows up twice.
        const pinnedSet = new Set(pinnedIds);
        this.sessions = [...pinnedRows, ...rows.filter((row) => !pinnedSet.has(row.id)), ...missingRows];
      }
      this.errorEl.setText("");
    } catch (error) {
      if (this.disposed) return;
      this.errorEl.setText(
        `OpenCode sessions unavailable: ${error.message}`,
      );
      this.sessions = [...pinnedRows, ...missingRows];
    }
    this.render();
  }

  // Directory entries as configured (strings, trimmed) — before resolution,
  // so `~` and "/*" markers stay visible for notices. Mirrors the source
  // selection of resolveDirectories.
  rawDirEntries() {
    const config = this.connectorEntry?.connector?.config;
    const raw = this.options.dirs !== undefined
      ? this.options.dirs
      : this.options.directories !== undefined
        ? this.options.directories
        : config?.directories;
    return (Array.isArray(raw) ? raw : [raw])
      .map((entry) => String(entry || "").trim())
      .filter(Boolean);
  }

  // Config-level notices for this dashboard: errors (misconfiguration that
  // silently changes results) and warnings (entries ignored by the active
  // listing mode). Recomputed on every load — the mode can flip when the
  // database appears/disappears.
  computeNotices() {
    const notices = { errors: [], warnings: [] };
    if (this.sessionsOnlyMode()) return notices;
    const driver = this.driver();
    const connector = this.connectorEntry?.connector;
    if (!driver || !connector) return notices;
    let capabilities = { home: true, subtree: true, localDirs: true };
    try {
      capabilities = driver.directoryCapabilities?.() || capabilities;
    } catch {
      /* defaults hold */
    }
    const rawEntries = this.rawDirEntries();
    if (!capabilities.home) {
      const homeEntries = rawEntries.filter((entry) => entry.startsWith("~"));
      if (homeEntries.length) {
        notices.errors.push(
          `${homeEntries.map((entry) => `"${entry}"`).join(", ")} — not supported for remote connectors; use absolute paths.`,
        );
        return notices; // those entries are left literal; glob checks moot
      }
    }
    if (!capabilities.subtree) {
      const globEntries = rawEntries.filter((entry) => entry.endsWith("/*"));
      if (globEntries.length) {
        notices.warnings.push(
          `Subtree dirs (${globEntries.map((entry) => `"${entry}"`).join(", ")}) need direct database access — ignored on the API-only connector "${connector.name}".`,
        );
      }
    }
    if (connector.kind === "opencode2") {
      let resolved = rawEntries;
      try {
        resolved = this.plugin.resolveDirectories(
          { dirs: this.options.dirs, basedir: this.options.basedir },
          connector,
        ).directories;
      } catch {
        /* raw fallback below */
      }
      if (!resolved.length) {
        notices.warnings.push(
          'No directories configured — OpenCode listings are empty without explicit directories. Add them to the block (dirs:) or the connector\'s settings.',
        );
      }
    }
    // Missing-dir warning (spec/015): a directory that doesn't exist on
    // this machine silently empties the widget. Only local-dirs
    // connectors — a remote server's paths can't be stat'ed here. Drivers
    // predating the flag inherit the `home` capability (home expansion
    // already implies paths resolve locally).
    const localDirs = capabilities.localDirs !== undefined ? capabilities.localDirs : capabilities.home;
    if (localDirs) {
      let basedir = "";
      try {
        basedir = this.plugin.resolveDirectories({ dirs: [], basedir: this.options.basedir }, connector).basedir;
      } catch {
        /* no basedir resolution available — entries check as-is */
      }
      const missing = rawEntries
        .map((entry) => {
          const expanded = expandHomePath(entry);
          const joined = basedir && !path.isAbsolute(expanded) ? path.join(basedir, expanded) : expanded;
          return { entry, target: path.normalize(joined).replace(/\/\*$/, "") };
        })
        .filter(({ target }) => target && !directoryExistsLocally(target));
      if (missing.length) {
        notices.warnings.push(
          `Not found on this machine: ${missing.map(({ entry }) => `"${entry}"`).join(", ")} — sessions in a missing directory stay invisible.`,
        );
      }
    }
    this.pushOpenCodeSyncNotices(notices, connector);
    return notices;
  }

  // Directories the block's `opencode:` config applies to (spec/018): the
  // configured dirs, `~` expanded and any `/*` subtree marker removed.
  // Only OpenCode v2 has a project config to write.
  opencodeSyncDirectories() {
    const connector = this.connectorEntry?.connector;
    if (connector?.kind !== "opencode2") return [];
    try {
      return this.plugin
        .resolveDirectories({ dirs: this.options.dirs, basedir: this.options.basedir }, connector)
        .directories.map((directory) => directory.replace(/[/\\]\*$/, ""))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  // The `opencode:` generator is applied only through the sync tool, so an
  // unapplied config is a standing warning whose button opens the tool.
  // Warnings are strings or `{ text, action: { label, run } }`.
  pushOpenCodeSyncNotices(notices, connector) {
    const desired = this.options.opencode;
    if (desired === undefined) return;
    if (!isPlainObject(desired)) {
      notices.errors.push("opencode: must be an object — write the OpenCode config keys indented beneath `opencode:`.");
      return;
    }
    if (connector.kind !== "opencode2") {
      notices.errors.push(`opencode: config is written to .opencode/opencode.json, but this dashboard uses the "${connector.name}" connector.`);
      return;
    }
    const directories = this.opencodeSyncDirectories();
    if (!directories.length) return;
    const overlap = openCodeOverlapKeys(this.options);
    if (overlap.length) {
      notices.warnings.push(
        `${overlap.map((key) => `"${key}"`).join(", ")} declared both under opencode: and as a legacy key — the session-start gate merges, the sync tool replaces. Keep one form.`,
      );
    }
    const statuses = directories.map((directory) => openCodeSyncStatus(directory, desired));
    for (const { directory, error } of statuses.filter((status) => status.error)) {
      notices.warnings.push(`Cannot check the OpenCode config for ${shortDirectory(directory)}: ${error}.`);
    }
    const pending = statuses.filter((status) => status.plan && !status.plan.inSync);
    if (pending.length) {
      notices.warnings.push({
        text: `OpenCode config from this block is not applied: ${pending
          .map(({ directory }) => shortDirectory(directory))
          .join(", ")}.`,
        action: { label: "Sync", run: () => this.openOpenCodeSync() },
      });
    }
  }

  openOpenCodeSync() {
    const desired = isPlainObject(this.options.opencode) ? this.options.opencode : null;
    if (!desired) {
      new Notice("Add an `opencode:` section to this block first — its keys are written to .opencode/opencode.json by this tool.");
      return;
    }
    new OpenCodeSyncModal(this.app, {
      directories: this.opencodeSyncDirectories(),
      desired,
      overlap: openCodeOverlapKeys(this.options),
      client: this.driver()?.client || null,
      onChange: () => this.load(),
    }).open();
  }

  renderNotices() {
    if (!this.noticesEl) return;
    this.noticesEl.empty();
    const { errors = [], warnings = [] } = this.notices || {};
    for (const text of errors) {
      const line = this.noticesEl.createDiv({ cls: "opencode-sessions-notice is-error" });
      setIcon(line.createSpan({ cls: "opencode-sessions-notice-icon" }), "alert-circle");
      line.createSpan({ cls: "opencode-sessions-notice-text", text });
    }
    for (const warning of warnings) {
      const text = typeof warning === "string" ? warning : String(warning?.text || "");
      const action = typeof warning === "string" ? null : warning.action;
      const line = this.noticesEl.createDiv({ cls: "opencode-sessions-notice is-warning" });
      setIcon(line.createSpan({ cls: "opencode-sessions-notice-icon" }), "alert-triangle");
      line.createSpan({ cls: "opencode-sessions-notice-text", text });
      if (action?.label && typeof action.run === "function") {
        line
          .createEl("button", { cls: "opencode-sessions-notice-action", text: action.label })
          .addEventListener("click", () => action.run());
      }
    }
  }

  // Widget-level tag pin from the block config (`tags:` list or comma
  // string) — intersected with directory filtering and the live query.
  widgetTagSet() {
    const raw = this.options.tags;
    const normalize = (value) =>
      String(value || "")
        .replace(/^#/, "")
        .trim()
        .toLowerCase();
    const entries = Array.isArray(raw)
      ? raw.map(normalize)
      : typeof raw === "string"
        ? raw.split(",").map(normalize)
        : [];
    const set = new Set(entries.filter(Boolean));
    return set.size ? set : null;
  }

  sessionHasTag(session, normalized) {
    return (this.plugin.notes?.tags(session.id) || new Map()).has(normalized);
  }

  filteredSessions() {
    const widgetTags = this.widgetTagSet();
    // Defensive defaults: a future grammar key must degrade, not crash.
    const { tags = [], states = [], dirs = [], models = [], phrases = [] } =
      this.filterQuery || {};
    const anyQuery =
      widgetTags || tags.length || states.length || dirs.length || models.length || phrases.length;
    if (!anyQuery) return this.sessions;
    return this.sessions.filter((session) => {
      if (widgetTags) {
        for (const tag of widgetTags) {
          if (!this.sessionHasTag(session, tag)) return false;
        }
      }
      for (const tag of tags) {
        if (!this.sessionHasTag(session, tag.toLowerCase())) return false;
      }
      // `delegating` is a running parent supervising subsessions — it should
      // keep matching is:running (and its own is:delegating).
      const stateKey = String(session.state || "").toLowerCase();
      const stateMatches =
        states.includes(stateKey) || (stateKey === "delegating" && states.includes("running"));
      if (states.length && !stateMatches) {
        return false;
      }
      if (dirs.length) {
        const blob = [session.directoryLabel, session.directory]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        for (const dir of dirs) {
          if (!blob.includes(dir.toLowerCase())) return false;
        }
      }
      if (models.length) {
        const blob = [
          session.modelLabel,
          typeof session.model === "string" ? session.model : "",
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        for (const model of models) {
          if (!blob.includes(model.toLowerCase())) return false;
        }
      }
      if (phrases.length) {
        const title = String(session.titleLabel || "").toLowerCase();
        for (const phrase of phrases) {
          if (!title.includes(phrase.toLowerCase())) return false;
        }
      }
      return true;
    });
  }

  render() {
    if (this.disposed || !this.listEl) return;
    this.badgeEls = [];
    const filtered = this.groupSubsessions(this.filteredSessions());
    const sessionsOnly = this.sessionsOnlyMode();
    // Widget mode shows everything listed; paginated mode never truncates
    // the pinned rows off the first page.
    const shown = sessionsOnly
      ? filtered
      : filtered.slice(0, Math.max(this.visible, this.pinnedSessionIds().length));
    if (this.statusEl) {
      let live;
      try {
        const caps = this.driver()?.capabilities();
        live = caps?.listing === "files"
          ? " · watching files"
          : caps?.live === "none"
            ? " · historical"
            : this.driver()?.streamConnected()
              ? " · live"
              : " · offline (db)";
      } catch {
        live = "";
      }
      const via = this.connectorLabel() ? ` · via ${this.connectorLabel()}` : "";
      this.statusEl.setText(
        `${filtered.length} of ${this.sessions.length} session${filtered.length === 1 ? "" : "s"}${live}${via}`,
      );
    }
    this.listEl.empty();
    if (!shown.length) {
      this.renderEmptyState();
    } else if (this.layout() === "table") {
      this.renderTable(shown);
    } else {
      this.renderCards(shown);
    }
    const remaining = sessionsOnly ? 0 : filtered.length - shown.length;
    this.moreButton.setText(remaining > 0 ? `Show more (${remaining} remaining)` : "");
    this.moreButton.style.display = remaining > 0 ? "" : "none";
  }

  copyId(sessionId) {
    navigator.clipboard
      .writeText(sessionId)
      .then(() => new Notice(`Copied ${sessionId}`))
      .catch(() => new Notice(sessionId));
  }

  // Any criterion set in the active filter (phrases count too).
  filterQueryActive() {
    const query = this.filterQuery;
    return !!(
      (query?.phrases || []).length ||
      (query?.tags || []).length ||
      (query?.states || []).length ||
      (query?.dirs || []).length ||
      (query?.models || []).length
    );
  }

  // Escape hatch for the "everything filtered away" trap: without it a
  // filter that hides every session can shrink the embed until its own
  // toolbar is too cramped to edit the filter back out of.
  clearFilter() {
    this.filterQuery = parseFilterQuery("");
    if (this.filterInput) this.filterInput.value = "";
    this.visible = this.basePageSize();
    if (this.filterMenuEl) this.renderFilterMenu();
    this.render();
  }

  // One-card-tall placeholder when nothing renders: keeps the widget
  // usable (the toolbar stays above a visible body) and, when a filter is
  // the cause, carries the way back out of it.
  renderEmptyState() {
    const el = this.listEl.createDiv({ cls: "opencode-sessions-empty" });
    if (this.filterQueryActive()) {
      el.createSpan({ text: "No sessions match the current filter." });
      const clear = el.createEl("button", {
        cls: "opencode-sessions-empty-clear",
        text: "Clear filter",
      });
      clear.addEventListener("click", () => this.clearFilter());
      return;
    }
    el.createSpan({
      text: this.sessionsOnlyMode()
        ? "No pinned sessions found — they may be deleted, or the connector is unreachable."
        : "No sessions for the configured directories yet.",
    });
  }

  // ----- subsession hierarchy ------------------------------------------------

  // Groups task-tool subsessions under their parent row: children disappear
  // from the top level and attach as `row.subsessions` (oldest first) with a
  // live count of active ones in `row.subsessionsActive`. Children whose
  // parent is not in the current rows (filtered-out directory, pinned
  // widget) stay top-level so nothing is silently dropped. A parent with
  // active children is re-stated as "delegating" — whether the parent
  // itself is running (foreground delegation) or idle (async subagents
  // outliving the parent's turn, spec/014) — OpenCode has no dedicated
  // server status for either, so the signal is derived here.
  groupSubsessions(rows) {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byParent = new Map();
    const nested = new Set();
    for (const row of rows) {
      const parentId = row.parent_id || row.parentID || null;
      if (!parentId || !byId.has(parentId) || parentId === row.id) continue;
      nested.add(row.id);
      if (!byParent.has(parentId)) byParent.set(parentId, []);
      byParent.get(parentId).push(row);
    }
    if (!nested.size) return rows;
    const top = [];
    for (const row of rows) {
      if (nested.has(row.id)) continue;
      // Idempotence: render() can re-group the same row objects (expand
      // toggles re-render without a reload), so the pre-derivation state is
      // kept aside and every pass derives from it fresh.
      if (row.rawState === undefined) row.rawState = row.state;
      if (row.rawSince === undefined) row.rawSince = row.stateSince;
      const children = byParent.get(row.id);
      // A state the children decide began with them: at the oldest turn
      // still open among them — the active ones for "Subagents running",
      // the blocked ones for "Subagent needs …" (spec/022).
      const oldestSince = (states) => (children ? oldestActiveSince(children, states) : 0);
      let derived = null;
      if (children) {
        row.subsessions = [...children].sort(
          (a, b) => Number(a.time_created || 0) - Number(b.time_created || 0),
        );
        row.subsessionsActive = row.subsessions.filter((child) => this.subsessionActive(child)).length;
        // A child blocked on a human blocks the parent's turn too — surface
        // that on the parent card (spec/011), outranking plain delegating.
        const childStates = children.map((child) => String(child.state || "").toLowerCase());
        if (childStates.includes("waiting")) {
          row.state = "waiting";
          row.stateLabel = "Subagent needs approval";
          derived = BLOCKED_STATES;
        } else if (childStates.includes("question")) {
          row.state = "question";
          row.stateLabel = "Subagent needs answer";
          derived = BLOCKED_STATES;
        } else if (
          row.subsessionsActive > 0 &&
          (row.rawState === "running" || row.rawState === "idle")
        ) {
          // Terminal parent states (error/interrupted/suspended/archived)
          // keep their label — the parent's own outcome outranks in-flight
          // children; only running and idle parents read as delegating.
          row.state = "delegating";
          row.stateLabel = STATE_LABELS.delegating;
          derived = ACTIVE_STATES;
        } else {
          row.state = row.rawState;
          row.stateLabel = STATE_LABELS[row.rawState] || "";
        }
      } else {
        row.subsessions = [];
        row.subsessionsActive = 0;
        row.state = row.rawState;
        row.stateLabel = STATE_LABELS[row.rawState] || "";
      }
      row.stateSince = (derived ? oldestSince(derived) : 0) || row.rawSince;
      top.push(row);
    }
    return top;
  }

  subsessionActive(row) {
    return ACTIVE_STATES.has(String(row.state || "").toLowerCase());
  }

  // The subsession strip for a card (or a table sub-row cell): collapsed it
  // lists only active subsessions, expanded all of them. The header line
  // always shows counts and toggles.
  renderSubsessions(container, session) {
    const subs = session.subsessions;
    if (!subs || !subs.length) return;
    const active = subs.filter((child) => this.subsessionActive(child));
    const expanded = this.expandedSubs.has(session.id);
    const shown = expanded ? subs : active;
    const wrap = container.createDiv({ cls: "opencode-sessions-subs" });
    const head = wrap.createDiv({ cls: "opencode-sessions-subs-head" });
    const toggle = () => {
      if (this.expandedSubs.has(session.id)) this.expandedSubs.delete(session.id);
      else this.expandedSubs.add(session.id);
      this.render();
    };
    const chevron = head.createSpan({
      cls: "opencode-sessions-subs-chevron",
      text: expanded ? "▾" : "▸",
    });
    head.createSpan({
      cls: `opencode-sessions-subs-label${active.length ? " oc-subs-active" : ""}`,
      text: active.length
        ? `${active.length} of ${subs.length} subagent${subs.length === 1 ? "" : "s"} running`
        : `${subs.length} subagent${subs.length === 1 ? "" : "s"} · finished`,
    });
    head.title = expanded ? "Show only running subsessions" : "Show all subsessions";
    head.addEventListener("click", (event) => {
      event.stopPropagation();
      toggle();
    });
    chevron.addEventListener("click", (event) => {
      event.stopPropagation();
      toggle();
    });
    for (const child of shown) {
      const entry = wrap.createDiv({
        cls: `opencode-sessions-sub opencode-sessions-sub-${child.state || "none"}`,
      });
      entry.title = `Open subsession · ${child.stateLabel || child.state || ""}`;
      entry.addEventListener("click", (event) => {
        event.stopPropagation();
        this.plugin.openSession({ connectorId: this.connectorId, sessionId: child.id });
      });
      entry.createSpan({ cls: "opencode-sessions-sub-dot" });
      entry.createSpan({ cls: "opencode-sessions-sub-title", text: child.titleLabel });
      entry.createSpan({
        cls: "opencode-sessions-sub-meta",
        text: [child.agent, child.modelLabel].filter(Boolean).join(" · "),
      });
    }
  }

  // ----- state badge: how long (spec/022) --------------------------------------

  // Writes a row's state badge — the word, how long, the exact moment on
  // hover — onto `el` and registers it for the minute clock.
  paintBadge(el, row) {
    const entry = { el, row, text: null };
    this.badgeEls.push(entry);
    this.relabelBadge(entry);
  }

  relabelBadge(entry) {
    const badge = stateBadge(entry.row);
    if (badge.text !== entry.text) {
      entry.text = badge.text;
      entry.el.setText(badge.text);
    }
    entry.el.title = badge.title;
  }

  // The minute clock: durations advance ("1m" → "2m"), nothing else moves.
  // Text only — a reload here would re-query the connector for every
  // mounted dashboard, which is what `subscribe()` listeners do.
  tickClock() {
    if (this.disposed) return;
    for (const entry of this.badgeEls) this.relabelBadge(entry);
  }

  // ----- filtering -------------------------------------------------------------

  // Toggles one criterion in the query and rewrites the input to match —
  // the string stays the single source of truth.
  // kind: "tag" | "state" | "dir" | "model" | "phrase".
  toggleFilter(kind, value) {
    const keys = { tag: "tags", state: "states", dir: "dirs", model: "models", phrase: "phrases" };
    const parts = {
      tags: [...this.filterQuery.tags],
      states: [...this.filterQuery.states],
      dirs: [...this.filterQuery.dirs],
      models: [...this.filterQuery.models],
      phrases: [...this.filterQuery.phrases],
    };
    const list = parts[keys[kind] || "phrases"];
    const key = value.toLowerCase();
    const index = list.findIndex((entry) => entry.toLowerCase() === key);
    if (index >= 0) list.splice(index, 1);
    else list.push(value);
    const composed = composeFilterQuery(parts);
    this.filterQuery = parseFilterQuery(composed);
    if (this.filterInput) this.filterInput.value = composed;
    this.visible = this.basePageSize();
    if (this.filterMenuEl) this.renderFilterMenu();
    this.render();
  }

  toggleFilterMenu() {
    if (this.filterMenuEl) {
      this.closeFilterMenu();
      return;
    }
    this.filterMenuEl = this.filterToolsEl.createDiv({ cls: "opencode-sessions-filter-menu" });
    this.renderFilterMenu();
    this.filterMenuDismiss = (event) => {
      if (this.filterToolsEl && !this.filterToolsEl.contains(event.target)) this.closeFilterMenu();
    };
    document.addEventListener("click", this.filterMenuDismiss);
  }

  closeFilterMenu() {
    if (this.filterMenuDismiss) {
      document.removeEventListener("click", this.filterMenuDismiss);
      this.filterMenuDismiss = null;
    }
    this.filterMenuEl?.remove();
    this.filterMenuEl = null;
  }

  // Chip groups for every criterion present in the (unfiltered) list; each
  // chip shows its live count and reflects whether it is in the query.
  renderFilterMenu() {
    const menu = this.filterMenuEl;
    if (!menu) return;
    menu.empty();

    // Header with an explicit close: the popover scrolls internally, so it
    // must stay dismissable even when taller than the surrounding embed.
    const head = menu.createDiv({ cls: "opencode-sessions-filter-head" });
    head.createDiv({ cls: "opencode-sessions-filter-head-label", text: "Filters" });
    const closeButton = head.createEl("button", {
      cls: "opencode-sessions-filter-close",
      attr: { "aria-label": "Close filters", title: "Close (Esc)" },
    });
    setIcon(closeButton, "x");
    closeButton.addEventListener("click", () => this.closeFilterMenu());

    const group = (label) => {
      const section = menu.createDiv({ cls: "opencode-sessions-filter-group" });
      section.createDiv({ cls: "opencode-sessions-filter-group-label", text: label });
      return section.createDiv({ cls: "opencode-sessions-filter-group-chips" });
    };
    const chip = (container, text, active, count, onClick) => {
      const el = container.createSpan({
        cls: `opencode-sessions-filter-chip${active ? " oc-active" : ""}`,
        text: count === undefined ? text : `${text} · ${count}`,
      });
      el.addEventListener("click", onClick);
      return el;
    };

    // Tags: from the notes index, counted across listed sessions.
    const tagCounts = new Map();
    for (const session of this.sessions) {
      for (const [key, info] of this.plugin.notes?.tags(session.id) || new Map()) {
        const entry = tagCounts.get(key) || { display: info.display, count: 0 };
        entry.count += 1;
        tagCounts.set(key, entry);
      }
    }
    const tagGroup = group("Tags");
    if (!tagCounts.size) {
      tagGroup.createSpan({
        cls: "opencode-sessions-filter-empty",
        text: "None yet — tag a session from its chat notes panel",
      });
    } else {
      const activeTags = new Set(this.filterQuery.tags.map((tag) => tag.toLowerCase()));
      for (const [key, info] of [...tagCounts.entries()].sort((a, b) => b[1].count - a[1].count)) {
        chip(
          tagGroup,
          `#${info.display}`,
          activeTags.has(key),
          info.count,
          () => this.toggleFilter("tag", info.display),
        );
      }
    }

    // State: labels for the states actually present.
    const stateCounts = new Map();
    for (const session of this.sessions) {
      const state = String(session.state || "").toLowerCase();
      if (!state) continue;
      stateCounts.set(state, (stateCounts.get(state) || 0) + 1);
    }
    const stateGroup = group("State");
    const activeStates = new Set(this.filterQuery.states.map((state) => state.toLowerCase()));
    for (const [state, count] of [...stateCounts.entries()].sort((a, b) => b[1] - a[1])) {
      chip(
        stateGroup,
        STATE_LABELS[state] || state,
        activeStates.has(state),
        count,
        () => this.toggleFilter("state", state),
      );
    }

    // Model / Directory: prefixed criteria (model: / dir:), values quoted in
    // the query when they contain spaces.
    const labelGroup = (label, field, kind) => {
      const counts = new Map();
      for (const session of this.sessions) {
        const value = String(session[field] || "").trim();
        if (!value) continue;
        counts.set(value, (counts.get(value) || 0) + 1);
      }
      if (!counts.size) return null;
      const chips = group(label);
      const activeValues = new Set(
        this.filterQuery[kind === "model" ? "models" : "dirs"].map((value) => value.toLowerCase()),
      );
      for (const [value, count] of [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
        chip(
          chips,
          value,
          activeValues.has(value.toLowerCase()),
          count,
          () => this.toggleFilter(kind, value),
        );
      }
      return chips;
    };
    labelGroup("Model", "modelLabel", "model");
    labelGroup("Directory", "directoryLabel", "dir");
  }

  // The vault note attached to this session, if any (frontmatter index).
  sessionNoteFile(session) {
    return this.plugin.notes?.find(session.id) || null;
  }

  openSessionNote(file) {
    const leaf = this.plugin.app.workspace.getLeaf("tab");
    leaf.openFile(file).catch(() => {});
  }

  noteButton(container, file) {
    const button = container.createEl("button", {
      cls: "opencode-sessions-note-button",
      attr: { "aria-label": "Open session note" },
    });
    button.title = "Open session note";
    setIcon(button, "sticky-note");
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      this.openSessionNote(file);
    });
    return button;
  }

  // Icon button (cards + tables): opens the session in the dialogue (spec/
  // 020) — the full chat in a modal over the dashboard. Quiet icon style
  // shared with the note button; the card/row itself still opens a tab, so
  // the button stops propagation.
  dialogueButton(container, session) {
    const button = container.createEl("button", {
      cls: "opencode-sessions-dialogue-button",
      attr: { "aria-label": "Open in dialogue", title: "Open in dialogue" },
    });
    setIcon(button, "picture-in-picture-2");
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      this.plugin.openSessionDialogue({ connectorId: this.connectorId, sessionId: session.id });
    });
    return button;
  }

  renderCards(sessions) {
    for (const session of sessions) {
      const card = this.listEl.createDiv({
        cls: `opencode-sessions-card opencode-sessions-card-${session.state || "none"}${session.missing ? " opencode-sessions-card-missing" : ""}`,
      });
      card.addEventListener("click", () =>
        this.plugin.openSession({ connectorId: this.connectorId, sessionId: session.id }),
      );
      const head = card.createDiv({ cls: "opencode-sessions-card-head" });
      const title = head.createSpan({
        cls: "opencode-sessions-card-title",
        text: session.missing ? `${session.titleLabel} (not found)` : session.titleLabel,
      });
      title.title = "Open session";
      const headRight = head.createDiv({ cls: "opencode-sessions-card-head-right" });
      const noteFile = this.sessionNoteFile(session);
      if (noteFile) this.noteButton(headRight, noteFile);
      this.paintBadge(
        headRight.createSpan({
          cls: `opencode-sessions-badge opencode-sessions-badge-${session.state || "none"}`,
        }),
        session,
      );
      card.createDiv({
        cls: "opencode-sessions-card-meta",
        text: [session.updatedLabel, session.directoryLabel, session.modelLabel, session.agent]
          .filter(Boolean)
          .join(" · "),
      });
      const sub = card.createDiv({ cls: "opencode-sessions-card-sub" });
      const idSpan = sub.createSpan({ cls: "opencode-sessions-mono", text: session.id });
      idSpan.title = "Copy session ID";
      idSpan.addEventListener("click", (event) => {
        event.stopPropagation();
        this.copyId(session.id);
      });
      if (session.tokensLabel) sub.appendText(`· ${session.tokensLabel} tokens`);
      this.renderTagChips(sub, session);
      // Bottom-right of the card's third row, after the content: the flex
      // row pins it to the right edge of the last line without growing the
      // row's line height.
      if (!session.missing) this.dialogueButton(sub, session);
      this.renderSubsessions(card, session);
    }
  }

  // Session tags (from its note) as clickable chips — clicking toggles the
  // tag into the filter. Also used by the table's Session ID cell.
  renderTagChips(container, session) {
    const tags = this.plugin.notes?.tags(session.id) || new Map();
    for (const info of tags.values()) {
      const chipEl = container.createSpan({
        cls: "opencode-sessions-tag-chip",
        text: `#${info.display}`,
      });
      chipEl.title = "Filter by tag";
      chipEl.addEventListener("click", (event) => {
        event.stopPropagation();
        this.toggleFilter("tag", info.display);
      });
    }
  }

  renderTable(sessions) {
    const table = this.listEl.createEl("table", { cls: "opencode-sessions-table" });
    const headerRow = table.createEl("thead").createEl("tr");
    ["Title", "State", "Last activity", "Model", "Agent", "Directory", "Tokens", "Session ID"].forEach(
      (label) => headerRow.createEl("th", { text: label }),
    );
    const body = table.createEl("tbody");
    for (const session of sessions) {
      const row = body.createEl("tr");
      row.addEventListener("click", () =>
        this.plugin.openSession({ connectorId: this.connectorId, sessionId: session.id }),
      );
      const title = row.createEl("td", { cls: "opencode-sessions-title", text: session.titleLabel });
      title.title = "Open session";
      const noteFile = this.sessionNoteFile(session);
      if (noteFile) this.noteButton(title, noteFile);
      if (!session.missing) this.dialogueButton(title, session);
      this.paintBadge(
        row.createEl("td", {
          cls: `opencode-sessions-state opencode-sessions-state-${session.state || "none"}`,
        }),
        session,
      );
      row.createEl("td", { text: session.updatedLabel });
      row.createEl("td", { text: session.modelLabel });
      row.createEl("td", { text: session.agent || "" });
      row.createEl("td", { text: session.directoryLabel });
      row.createEl("td", { text: session.tokensLabel });
      const idCell = row.createEl("td", { text: session.id, cls: "opencode-sessions-id" });
      idCell.title = "Copy session ID";
      idCell.addEventListener("click", (event) => {
        event.stopPropagation();
        this.copyId(session.id);
      });
      this.renderTagChips(idCell, session);
      if (session.subsessions && session.subsessions.length) {
        const subRow = body.createEl("tr", { cls: "opencode-sessions-table-subrow" });
        const cell = subRow.createEl("td", {
          cls: "opencode-sessions-table-subcell",
          attr: { colspan: "8" },
        });
        this.renderSubsessions(cell, session);
      }
    }
  }
}

// Wraps a dashboard embedded in a note so it is cleaned up when the
// rendered block leaves the DOM.
class SessionsDashboardChild extends MarkdownRenderChild {  constructor(containerEl, plugin, options) {
    super(containerEl);
    this.dashboard = plugin.createDashboard(containerEl, options);
  }

  async onload() {
    await this.dashboard.mount();
  }

  onunload() {
    this.dashboard.destroy();
  }
}

// Quick-start guide (spec/013). A wide modal, deliberately NOT a workspace
// leaf: a help view would add a second vibed icon to the right sidebar,
// and the plugin keeps exactly one sidebar presence (the sessions view).
// Static by design — the markdown constant carries yaml-fenced examples,
// never vibed fences, so no live dashboard mounts inside the guide.
class VibedHelpModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }

  async onOpen() {
    this.titleEl.setText("Vibed quick start");
    this.modalEl.addClass("vibed-help-modal");
    const body = this.contentEl.createDiv({ cls: "vibed-help-body" });
    await MarkdownRenderer.render(
      this.app,
      VIBED_HELP_MD.replaceAll(AGENT_REFERENCE_VERSION_TOKEN, this.plugin.manifest.version),
      body,
      "",
      this,
    );
  }
}

class OpenCodeSessionsView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.dashboard = null;
  }

  getViewType() {
    return VIEW_TYPE_SESSIONS;
  }

  getDisplayText() {
    return "OpenCode Sessions";
  }

  async onOpen() {
    this.contentEl.addClass("opencode-sessions-view");
    if (this.dashboard) return;
    this.dashboard = this.plugin.createDashboard(this.contentEl, {
      title: "OpenCode Sessions",
      showSettings: true,
    });
    await this.dashboard.mount();
  }

  async onClose() {
    if (this.dashboard) this.dashboard.destroy();
    this.dashboard = null;
  }

  async refresh() {
    if (this.dashboard) await this.dashboard.load();
  }
}

// ---------------------------------------------------------------------------
// Chat composer helpers (spec/009): slash-command parsing plus server-list
// normalizers. Pure functions — covered by scripts/dashboard-smoke.js.
// ---------------------------------------------------------------------------

// The composer is "typing a slash command word" while the text starts with
// "/" and no whitespace has closed the first token yet. Returns the filter
// (the text after the slash) or null.
function composerCommandQuery(value) {
  const match = /^\/([^\s/]*)$/.exec(String(value || ""));
  return match ? match[1] : null;
}

// Case-insensitive substring filter over the loaded command list.
function filterCommands(commands, query) {
  const needle = String(query || "").toLowerCase();
  return (Array.isArray(commands) ? commands : []).filter((command) =>
    command?.name ? !needle || String(command.name).toLowerCase().includes(needle) : false,
  );
}

// TUI-compatible split: the first word of the first line is the command name
// (without the "/"); everything after it — the first-line remainder plus any
// further lines — is the arguments string. Null when the text does not start
// with a /command.
function parseComposerCommand(text) {
  const input = String(text || "");
  const firstLineEnd = input.indexOf("\n");
  const firstLine = firstLineEnd === -1 ? input : input.slice(0, firstLineEnd);
  const spaceAt = firstLine.indexOf(" ");
  const head = spaceAt === -1 ? firstLine : firstLine.slice(0, spaceAt);
  if (!head.startsWith("/") || head.length < 2) return null;
  const firstLineArgs = spaceAt === -1 ? "" : firstLine.slice(spaceAt + 1);
  const restLines = firstLineEnd === -1 ? "" : input.slice(firstLineEnd + 1);
  return { name: head.slice(1), args: [firstLineArgs, restLines].filter(Boolean).join("\n") };
}

// Newest-first merge of the two prompt-history sources (spec/015): the
// in-window log of send attempts (recorded before delivery, so failed
// prompts survive) and the loaded transcript's user prompts (chronological
// order — the server's own record). Deduplicated by exact text; the
// in-window log leads because its tail is the most recent.
function mergePromptHistory(localEntries, transcriptTexts, limit = 100) {
  const seen = new Set();
  const entries = [];
  const admit = (raw) => {
    const text = String(raw || "").trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    entries.push(text);
  };
  const local = Array.isArray(localEntries) ? localEntries : [];
  for (let index = local.length - 1; index >= 0; index -= 1) admit(local[index]);
  const transcript = Array.isArray(transcriptTexts) ? transcriptTexts : [];
  for (let index = transcript.length - 1; index >= 0; index -= 1) admit(transcript[index]);
  return entries.slice(0, limit);
}

// /api/mcp replies differ across server generations: released v2 wraps an
// array ({location, data: [{name, status: {status, error?}}]}), newer builds
// return a name → status record, possibly without the wrapper. Normalized to
// [{ name, status, error, title, integrationID }], sorted by name. `title`
// is the display name (v2.4+, e.g. "Context7" for `context7`) and
// `integrationID` links the server to its Integrations API entry — both ""
// when the server does not send them (spec/017).
function normalizeMcpList(response) {
  const body =
    response && (Array.isArray(response.data) || isPlainObject(response.data)) ? response.data : response;
  const list = [];
  if (Array.isArray(body)) {
    for (const item of body) {
      if (!item?.name) continue;
      const status = isPlainObject(item.status) ? item.status : {};
      list.push({
        name: String(item.name),
        status: String(status.status || (typeof item.status === "string" ? item.status : "") || "unknown"),
        error: String(status.error || item.error || ""),
        title: String(item.title || ""),
        integrationID: String(item.integrationID || ""),
      });
    }
  } else if (isPlainObject(body)) {
    for (const [name, value] of Object.entries(body)) {
      const status = typeof value === "string" ? { status: value } : isPlainObject(value) ? value : {};
      list.push({
        name,
        status: String(status.status || "unknown"),
        error: String(status.error || ""),
        title: String(value?.title || ""),
        integrationID: String(value?.integrationID || ""),
      });
    }
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

// /api/command replies: {data: [{name, description?}]} (v1 wrap) or a bare
// array. Normalized to [{name, description}], sorted by name.
function normalizeCommandList(response) {
  const body = Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : [];
  const list = [];
  for (const item of body) {
    if (!item?.name) continue;
    list.push({ name: String(item.name), description: String(item.description || "") });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

// /api/skill replies share the v1 wrap; items carry id (spec/007 used ids).
function normalizeSkillList(response) {
  const body = Array.isArray(response?.data) ? response.data : Array.isArray(response) ? response : [];
  const list = [];
  for (const item of body) {
    const name = item?.id || item?.name;
    if (!name) continue;
    list.push({ name: String(name), description: String(item?.description || "") });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return list;
}

// Status labels for the environment popup, mirroring the TUI's MCP sidebar
// (connected/pending/disabled/failed/needs auth). `needs_client_registration`
// is no longer in the server's enum but older servers still emit it.
const MCP_STATUS_META = {
  connected: { label: "Connected", cls: "connected" },
  pending: { label: "Connecting…", cls: "pending" },
  disabled: { label: "Disabled", cls: "disabled" },
  failed: { label: "Failed", cls: "failed" },
  needs_auth: { label: "Needs auth", cls: "auth" },
  needs_client_registration: { label: "Needs client ID", cls: "failed" },
};

// Label + style class for a server status; anything the server adds later
// renders as its raw text in the muted style instead of breaking the row.
function mcpStatusMeta(status) {
  return MCP_STATUS_META[status] || { label: String(status || "unknown"), cls: "unknown" };
}

// `mcp.status.changed` events carry the location they belong to. A listener
// bound to a directory is notified only for that directory; one without a
// directory (a session that has none yet) matches every location, and an
// event without a location reaches everyone.
function mcpStatusEventMatches(event, directory) {
  const at = event?.location?.directory;
  if (!at || !directory) return true;
  // Same normalization as resolveDirectories: path.normalize alone keeps a
  // trailing separator ("/proj/" would not equal "/proj").
  const norm = (value) => path.normalize(String(value)).replace(/[/\\]+$/, "") || path.sep;
  return norm(at) === norm(directory);
}

// Fans `mcp.status.changed` out to open environment popups. Listeners are
// `{ driver, directory, refresh }`; events from another connector's server
// never reach a popup opened against this one. Pure — no Obsidian types —
// so the smoke test can drive it directly (spec/017).
class McpStatusHub {
  constructor() {
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(driver, event) {
    for (const listener of [...this.listeners]) {
      if (listener.driver !== driver) continue;
      if (!mcpStatusEventMatches(event, listener.directory)) continue;
      try {
        listener.refresh();
      } catch (error) {
        console.error("OpenCode Sessions MCP status listener failed:", error);
      }
    }
  }

  clear() {
    this.listeners.clear();
  }
}

// ---------------------------------------------------------------------------
// MCP Apps (spec/019). With the `mcp_apps` flag an MCP server can attach a
// `ui://` HTML view to a tool (the io.modelcontextprotocol/ui extension);
// the call's result then carries `metadata.mcpApp` and the chat draws the
// view under the call, in a sandboxed frame that talks JSON-RPC to this
// host. Everything below is pure (the frame hands the bridge what the view
// posts and sends back what it returns), so the smoke test can drive it.
// ---------------------------------------------------------------------------

const MCP_APP_PROTOCOL = "2026-01-26";
// ext-apps 1.x views announce the first; the wire protocol is unchanged.
const MCP_APP_PROTOCOLS = new Set([MCP_APP_PROTOCOL, "2025-11-21"]);
// How tall a view's box starts, in px, until the view reports its own
// size — and the tallest it grows in the transcript (it scrolls inside).
const MCP_APP_INITIAL_HEIGHT = 160;
const MCP_APP_MAX_HEIGHT = 600;
// An origin, optionally with a wildcard subdomain or port. Anything else
// could break out of its CSP directive.
const MCP_APP_SOURCE = /^(?:https?|wss?):\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::(?:\d+|\*))?(?:\/[\w\-./~%]*)?$/i;
const MCP_APP_LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);

// The server states an MCP App refusal in a JSON body ({message}); the
// message alone ("" when none arrives — a route miss is a bodiless 404).
function mcpAppServerMessage(error) {
  const raw = error?.body ?? String(error?.message || "").replace(/^\d{3} — /, "");
  try {
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) && typeof parsed.message === "string" ? parsed.message : "";
  } catch {
    return "";
  }
}

// What a failed MCP App request shows: the server's own words, or how to
// act on the two a user can fix.
function mcpAppErrorText(error) {
  const message = mcpAppServerMessage(error);
  if (message) {
    return /MCP Apps are not enabled/i.test(message)
      ? "MCP Apps are off on this server — set experimental.mcp_apps: true (or OPENCODE_FLAGS=mcp_apps) and reload its config"
      : message;
  }
  if (error?.status === 404) return "This OpenCode server has no MCP App endpoints (v2.5 or newer)";
  const text = String(error?.message || error || "Request failed").replace(/^\d{3} — /, "").trim();
  return text || "Request failed";
}

// One view a tool call carries: where it lives and the input + result it
// draws. `metadata.mcpApp` = {server, resourceUri, content, structuredContent?,
// meta?}; `meta` reaches the view as the call result's `_meta`.
function mcpAppDescriptor(metadata, input) {
  const app = metadata?.mcpApp;
  if (!isPlainObject(app)) return null;
  if (typeof app.server !== "string" || typeof app.resourceUri !== "string") return null;
  if (!Array.isArray(app.content)) return null;
  const result = { content: app.content };
  if (app.structuredContent !== undefined) result.structuredContent = app.structuredContent;
  if (app.meta !== undefined) result._meta = app.meta;
  return { server: app.server, resourceUri: app.resourceUri, input: isPlainObject(input) ? input : {}, result };
}

// The views a call shows: its own, or — for a Code Mode `execute` script —
// one per tool the script called (`metadata.toolCalls[]`, input from the
// row). Stored parts pass `state.metadata`/`state.input`; the live
// `session.tool.success` event passes `data.metadata` and the input the
// earlier `tool.called` event left on the part.
function mcpAppsFromTool(name, metadata, input) {
  const apps = [];
  if (name === "execute") {
    for (const row of Array.isArray(metadata?.toolCalls) ? metadata.toolCalls : []) {
      const app = mcpAppDescriptor(row?.metadata, row?.input);
      if (app) apps.push(app);
    }
    return apps;
  }
  const app = mcpAppDescriptor(metadata, input);
  if (app) apps.push(app);
  return apps;
}

function mcpAppCspSources(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((entry) => typeof entry === "string" && MCP_APP_SOURCE.test(entry)).map((entry) => entry);
}

// The view in a resource read's answer, or null when the server sent no
// HTML for it. `csp` holds only the origins the server declared for the
// view; everything else stays closed.
function mcpAppDocument(contents, uri) {
  const parts = Array.isArray(contents) ? contents : [];
  const part = parts.find((entry) => entry?.uri === uri) || parts[0];
  if (!isPlainObject(part)) return null;
  const mimeType = typeof part.mimeType === "string" ? part.mimeType : "";
  if (mimeType && !mimeType.startsWith("text/html")) return null;
  let html = "";
  if (typeof part.text === "string") html = part.text;
  else if (typeof part.blob === "string" && part.blob) {
    try {
      html = Buffer.from(part.blob, "base64").toString("utf8");
    } catch {
      return null;
    }
  }
  if (!html.trim()) return null;
  const ui = isPlainObject(part._meta?.ui) ? part._meta.ui : {};
  const declared = isPlainObject(ui.csp) ? ui.csp : {};
  return {
    html,
    border: ui.prefersBorder !== false,
    csp: {
      connectDomains: mcpAppCspSources(declared.connectDomains),
      resourceDomains: mcpAppCspSources(declared.resourceDomains),
      frameDomains: mcpAppCspSources(declared.frameDomains),
      baseUriDomains: mcpAppCspSources(declared.baseUriDomains),
    },
  };
}

// The view document's policy: code may run however the view bundles it,
// while the network and nested frames stay closed to undeclared origins.
function mcpAppPolicy(csp) {
  const domains = csp || {};
  const list = (key) => (Array.isArray(domains[key]) ? domains[key] : []).join(" ");
  const directive = (name, values) => `${name} ${values}`.trim();
  const resources = list("resourceDomains");
  return [
    "default-src 'none'",
    directive("script-src", `'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${resources}`),
    directive("style-src", `'self' 'unsafe-inline' blob: data: ${resources}`),
    directive("img-src", `'self' data: blob: ${resources}`),
    directive("font-src", `'self' data: blob: ${resources}`),
    directive("media-src", `'self' data: blob: ${resources}`),
    directive("worker-src", `'self' blob: ${resources}`),
    directive("connect-src", list("connectDomains") || "'none'"),
    directive("frame-src", list("frameDomains") || "'none'"),
    "object-src 'none'",
    "form-action 'none'",
    directive("base-uri", list("baseUriDomains") || "'self'"),
  ].join("; ");
}

// The srcdoc the frame loads: the policy first, then the view.
function mcpAppSourceDoc(document) {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${mcpAppPolicy(document.csp).replaceAll('"', "&quot;")}">${document.html}`;
}

// A link a view may open: http(s) or mailto, nothing else.
function mcpAppLink(url) {
  try {
    const parsed = new URL(String(url ?? "").trim());
    return MCP_APP_LINK_SCHEMES.has(parsed.protocol) ? parsed.href : "";
  } catch {
    return "";
  }
}

// The MCP Apps style variables, mapped from the vault theme so a view that
// uses them (var(--color-background-primary), …) matches the chat. Only
// variables the theme actually defines are passed.
function mcpAppStyleVariables(root) {
  if (typeof getComputedStyle !== "function") return {};
  const style = getComputedStyle(root || document.body);
  const read = (name) => String(style.getPropertyValue(name) || "").trim();
  const variables = {};
  const sources = {
    "--color-background-primary": "--background-primary",
    "--color-background-secondary": "--background-secondary",
    "--color-background-tertiary": "--background-tertiary",
    "--color-text-primary": "--text-normal",
    "--color-text-secondary": "--text-muted",
    "--color-text-tertiary": "--text-faint",
    "--color-text-info": "--color-blue",
    "--color-text-danger": "--text-error",
    "--color-text-success": "--color-green",
    "--color-text-warning": "--color-orange",
    "--color-border-primary": "--background-modifier-border",
    "--color-border-secondary": "--background-modifier-border-hover",
    "--font-sans": "--font-interface-theme",
    "--font-mono": "--font-monospace",
    "--border-radius-sm": "--radius-s",
    "--border-radius-md": "--radius-m",
    "--border-radius-lg": "--radius-l",
  };
  for (const [target, source] of Object.entries(sources)) {
    const value = read(source);
    if (value) variables[target] = value;
  }
  return variables;
}

// RPC failure with a code, as the bridge raises them internally.
function mcpAppRpcError(code, message) {
  const error = new Error(message);
  error.rpcCode = code;
  return error;
}

// Answers a view's JSON-RPC messages the way the MCP Apps extension asks a
// host to. `call(name, args)` → the server's call result; `read(uri)` → the
// resource's contents; `post(message)` delivers to the view; `resize(px)`;
// `openLink(url)`; `userActive()` tells whether the user just interacted
// (a view may not open a link on its own); `host` is `{ version, context }`
// with `context()` building the current host context.
class McpAppBridge {
  constructor({ csp, toolInput, toolResult, host, call, read, openLink, userActive, resize, post }) {
    this.csp = csp;
    this.toolInput = toolInput;
    this.toolResult = toolResult;
    this.host = host;
    this.callTool = call;
    this.readResource = read;
    this.openLink = openLink;
    this.userActive = userActive || (() => true);
    this.resize = resize;
    this.post = post;
    this.closed = false;
    this.teardownId = 0;
  }

  // A reloaded view initializes again: the input and result are re-sent.
  sendToolData() {
    this.post({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: this.toolInput } });
    this.post({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: this.toolResult });
  }

  async receive(message) {
    if (this.closed || !isPlainObject(message) || message.jsonrpc !== "2.0") return;
    if (typeof message.method !== "string") return; // a reply to one of ours
    const params = isPlainObject(message.params) ? message.params : {};
    if (message.id === undefined || message.id === null) {
      if (message.method === "ui/notifications/initialized") this.sendToolData();
      else if (message.method === "ui/notifications/size-changed") {
        const height = Number(params.height);
        if (Number.isFinite(height) && height > 0) this.resize(Math.min(Math.ceil(height), MCP_APP_MAX_HEIGHT));
      }
      return;
    }
    let response;
    try {
      response = { jsonrpc: "2.0", id: message.id, result: await this.request(message.method, params) };
    } catch (error) {
      const own = typeof error.rpcCode === "number";
      response = {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: own ? error.rpcCode : -32000, message: own ? error.message : mcpAppErrorText(error) },
      };
    }
    this.post(response);
  }

  // The vault theme changed: the view merges the new context into its own.
  themeChanged() {
    if (this.closed) return;
    this.post({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: this.host.context() });
  }

  // Asked of the view before the frame goes (not waited on — the DOM
  // removal that triggers it is synchronous).
  teardown(reason) {
    if (this.closed) return;
    this.closed = true;
    this.teardownId += 1;
    this.post({ jsonrpc: "2.0", id: `teardown-${this.teardownId}`, method: "ui/resource-teardown", params: { reason } });
  }

  async request(method, params) {
    if (method === "ui/initialize") return this.initialize(params);
    if (method === "ping") return {};
    if (method === "tools/call") {
      if (typeof params.name !== "string" || !params.name) throw mcpAppRpcError(-32602, "tools/call needs a tool name");
      return this.callTool(params.name, isPlainObject(params.arguments) ? params.arguments : {});
    }
    if (method === "resources/read") {
      if (typeof params.uri !== "string" || !params.uri) throw mcpAppRpcError(-32602, "resources/read needs a uri");
      const contents = await this.readResource(params.uri);
      return {
        // The transport-only `type` (text|blob) is not part of the
        // resource contents a client reads.
        contents: (Array.isArray(contents) ? contents : []).map((part) => {
          if (!isPlainObject(part)) return part;
          const { type, ...rest } = part;
          return rest;
        }),
      };
    }
    if (method === "ui/open-link") {
      const url = mcpAppLink(params.url);
      if (!url) throw mcpAppRpcError(-32602, "Invalid URL");
      if (!this.userActive()) throw mcpAppRpcError(-32000, "A link opens only after a click in the view");
      this.openLink(url);
      return {};
    }
    if (method === "ui/request-display-mode") return { mode: "inline" };
    // Text and context updates from a view would reach the model unseen.
    if (method === "ui/message" || method === "ui/update-model-context") {
      throw mcpAppRpcError(-32000, "vibed does not accept this from MCP Apps");
    }
    throw mcpAppRpcError(-32601, `Method not found: ${method}`);
  }

  initialize(params) {
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    return {
      protocolVersion: MCP_APP_PROTOCOLS.has(requested) ? requested : MCP_APP_PROTOCOL,
      hostInfo: { name: "vibed", version: this.host.version },
      hostCapabilities: {
        openLinks: {},
        serverTools: {},
        serverResources: {},
        logging: {},
        sandbox: { csp: { ...this.csp }, permissions: {} },
      },
      hostContext: this.host.context(),
    };
  }
}

function isRenderablePart(item) {
  return Boolean(item) && (item.type === "text" || item.type === "reasoning" || item.type === "tool");
}

// Whether `root` shows a view that is loading or live — one worth keeping
// across a re-render of its message.
function hasLiveMcpApps(root) {
  return Boolean(root?.querySelector?.(".oc-mcp-app.is-live, .oc-mcp-app.is-loading"));
}

// Key of a rendered content item in a message record's `parts`.
function contentPartKey(item, index) {
  if (item.type === "text") return `text:${index}`;
  if (item.type === "reasoning") return `reasoning:${index}`;
  return `tool:${item.id || `idx:${index}`}`;
}

// Whether an already-rendered part stays as is when its message is patched
// in place (spec/019 §E): a tool part hosting views survives on the same
// app payload (server, resource, input, result) — the live call and the
// stored one describe the same views — and any part survives when its item
// did not change.
function mcpAppPartKept(part, item) {
  if (!part || !item) return false;
  if (part.kind === "tool" && Array.isArray(part.apps) && part.apps.length) {
    const state = isPlainObject(item.state) ? item.state : {};
    return deepEqual(part.apps, mcpAppsFromTool(part.name, state.metadata, state.input));
  }
  return Boolean(part.renderedFrom) && deepEqual(part.renderedFrom, item);
}

// Markdown source behind each rendered text part (element → string): the
// copy button hands this to the clipboard (spec/021), so an answer pastes
// into a note as the markdown the model wrote, not as the rendered HTML.
// The final render and every streaming delta go through it, so the source
// always follows the element on screen.
const textPartSource = new WeakMap();

// The text parts of an assistant message on screen, in order: the markdown
// source of each direct `.oc-text` child, trimmed, blanks dropped. Direct
// children only, so a stray `.oc-text` nested in rendered markdown cannot
// double up; an unregistered element falls back to its rendered text.
function messageTextParts(record) {
  const body = record?.el?.querySelector?.(":scope > .oc-msg-body");
  const texts = [];
  for (const node of body?.children || []) {
    if (!node.classList?.contains("oc-text")) continue;
    const source = textPartSource.get(node);
    const text = String(source ?? node.textContent ?? "").trim();
    if (text) texts.push(text);
  }
  return texts;
}

// What a prompt's copy button copies (spec/021): its text as typed. An
// assistant message alone is not a copy unit — see copyableResponseText.
function copyableMessageText(record) {
  const msg = record?.msg;
  if (!msg) return "";
  if (msg.type === "user") return String(msg.text ?? "");
  if (msg.type === "assistant") return messageTextParts(record).join("\n\n");
  return "";
}

// What a response's copy button copies (spec/021): the text parts of every
// assistant message in the response — the run of messages since the
// previous prompt — in order, joined by blank lines. Thinking and tool
// calls never ride along: the button hands over the answer, and a pasted
// `bash: npm test` line is noise in every destination (a note, an issue,
// another chat); a call that matters is a select-away in its Input block.
// Read from the parts on screen rather than the message payloads: while a
// turn streams, the text exists only there.
function copyableResponseText(run) {
  return (run || []).flatMap((record) => messageTextParts(record)).join("\n\n");
}

function responseHasText(run) {
  return (run || []).some((record) => messageTextParts(record).length > 0);
}

// http(s) links go through window.open, which Obsidian routes to the
// system browser; anything else (mailto:) through Electron's shell.
function openExternalUrl(url) {
  if (/^https?:/i.test(url)) {
    if (typeof window !== "undefined" && window.open) window.open(url, "_blank");
    return;
  }
  try {
    require("electron").shell.openExternal(url);
  } catch {
    if (typeof window !== "undefined" && window.open) window.open(url, "_blank");
  }
}

// ---------------------------------------------------------------------------
// Session chat view. Streams the conversation in real time from the shared
// /api/event connection; prompt + interrupt included.
// ---------------------------------------------------------------------------

// Normalizes a permission request — from the API list or a permission.asked
// event, both carry the same shape — into the banner render target.
// `sessionID` rides along: subagent asks render on the parent but reply
// against the child session (spec/011).
function permissionView(request) {
  return {
    id: request.id,
    sessionID: request.sessionID || null,
    action: request.action || "permission",
    resources: Array.isArray(request.resources) ? request.resources : [],
    save: Array.isArray(request.save) ? request.save : [],
    message: request.message || "",
  };
}

// ---------------------------------------------------------------------------
// Session chat pane (spec/020): the whole chat — header, transcript,
// composer, approvals, notes — as a host-agnostic Component. Two hosts:
// SessionChatView (workspace tab, below) and SessionChatModal (the session
// dialogue). The pane keeps the `contentEl` name it was written against.
// ---------------------------------------------------------------------------
class SessionChatPane extends Component {
  // options: { sessionId, connectorId, connectorName, draftDirectory,
  //            snippetConfig, notesOpen, prefill: {text, model, agent},
  //            dialogue: { navigate(ref), back(), openInTab(), setTitle(t) } }
  // `dialogue` marks dialogue mode: session links navigate in place, the
  // back arrow walks the dialogue's history, and the header gains the
  // "open in separate page" button.
  constructor(containerEl, plugin, options = {}) {
    super(containerEl);
    this.plugin = plugin;
    this.app = plugin.app;
    this.contentEl = containerEl;
    this.sessionId = options.sessionId || null;
    this.connectorId = options.connectorId || null;
    // Connector name persisted alongside the id for resilience when the
    // connector was deleted between reloads (fall back by name, then default).
    this.connectorName = options.connectorName || null;
    this.connector = null;
    this.driver = null;
    // Draft mode: a not-yet-created session in this directory; the server
    // session is created lazily when the first message is sent.
    this.draftDirectory = options.draftDirectory || null;
    // Snippet session config (spec/007): when the draft was started from a
    // config-carrying vibed block. Ephemeral keys prefill the selectors and
    // ride on session create; root-state keys gate at first send.
    this.snippetConfig = options.snippetConfig || null;
    // Composer prefill (spec/020): text now, model/agent once the selectors
    // are populated — a dialogue handing its pane to a tab, or a navigation
    // step coming back.
    this.prefill = isPlainObject(options.prefill) ? { ...options.prefill } : null;
    this.dialogue = options.dialogue || null;
    this.mounted = false;
    this.tornDown = false;
    this.session = null;
    this.offline = false;
    this.busy = false;
    this.liveOutcome = "";
    // messageID -> { el, msg, json, parts: Map(key -> {el, kind, text, ...}) }
    this.messages = new Map();
    this.order = [];
    this.cursorOlder = null;
    this.loadingOlder = false;
    this.unsubscribed = false;
    this.reconcileTimer = null;
    this.loadSeq = 0;
    // Context-window usage of the latest assistant step (TUI parity):
    // tokens from the last completed step + the model ref that produced it,
    // resolved against the picker's model list for the context limit.
    this.contextTokens = null;
    this.contextModel = null;
    this.models = [];
    // Pending permissions are a batch: a parallel tool block parks one ask
    // per tool, all of them live until each is replied.
    this.pendingPermissions = [];
    this.pendingPermission = null; // head of pendingPermissions (render target)
    this.replyingPermission = false;
    // Subagent blockers surfaced on this (parent) view (spec/011): asks
    // parked on descendant sessions, and descendants with question forms.
    this.descendantAsks = [];
    this.descendantQuestionIds = new Set();
    // Descendants with work still in flight (spec/014): async subagents
    // outlive the parent's turn, so an "idle" live state alone hides them.
    this.descendantActive = [];
    this.replyingDescendant = false;
    this.pendingQuestion = null;
    this.replyingQuestion = false;
    // question key -> selected option value(s), custom text, boolean, number
    this.questionAnswers = new Map();
    this.lastLoadedAt = 0;
    this.refreshing = false;
    // Session notes panel: file binding + debounced autosave bookkeeping.
    this.notesOpen = !!options.notesOpen;
    this.notesPanelEl = null;
    this.noteFile = null;
    this.noteFrontmatter = null;
    this.noteArea = null;
    this.noteStatusEl = null;
    this.noteSaveTimer = null;
    this.noteSavePending = false;
    this.noteBody = "";
    this.noteLoadedFor = null;
    this.noteSeq = 0;
    // Find-in-chat bar: query state, collected matches (live Ranges), and
    // the DOM watcher that keeps results honest while content streams in.
    this.findOpen = false;
    this.findQuery = "";
    this.findCaseSensitive = false;
    this.findMatches = [];
    this.findIndex = -1;
    this.findObserver = null;
    this.findRefreshTimer = null;
    this.findRestoreFocus = null;
    this.findTargetEl = null;
    // Jump-to-latest (spec/009): unread bookkeeping while the transcript is
    // scrolled away from the newest message.
    this.awayUnread = 0;
    // Slash commands (spec/009): per-directory command list plus the
    // composer autocomplete menu state (cmdQuery null = menu closed).
    this.commands = [];
    this.cmdMenuEl = null;
    this.cmdListEl = null;
    this.cmdRows = [];
    this.cmdIndex = -1;
    this.cmdQuery = null;
    // Prompt history (spec/015): in-window log of send attempts (kept
    // even when delivery fails), the history popup's DOM/state, and the
    // arrow-key recall position (recallIndex -1 = not recalling).
    this.promptHistory = [];
    this.historyMenuEl = null;
    this.historyListEl = null;
    this.historyFilterEl = null;
    this.historyOpen = false;
    this.historyRows = [];
    this.historyIndex = -1;
    this.recallIndex = -1;
    this.recallDraft = "";
    // Pending inbox (spec/010): admitted-but-undelivered items by inboxID
    // (= future message id), plus endpoint support (null = unprobed,
    // false = server without inbox API → legacy rendering).
    this.inbox = new Map();
    this.inboxSupported = null;
    // Copy buttons (spec/021): the assistant messages of the running turn
    // — a response holding one is still being written — and the coalesced
    // pass that places the response buttons.
    this.liveStepIds = new Set();
    this.copySyncQueued = false;
    // MCP Apps (spec/019): live view frames by their box element, and the
    // observer that loads a view once it scrolls near.
    this.mcpAppFrames = new Map();
    this.mcpAppObserver = null;
  }

  // Resolves the owning connector: by id, then persisted name, then the
  // default connector (covers legacy states and deleted connectors).
  resolveConnector() {
    const registry = this.plugin.registry;
    if (!registry) {
      this.connector = null;
      this.driver = null;
      return;
    }
    const entry =
      (this.connectorId ? registry.get(this.connectorId) : null) ||
      (this.connectorName ? registry.byName(this.connectorName) : null) ||
      registry.defaultConnector();
    this.connector = entry?.connector || null;
    this.driver = entry?.driver || null;
    // Always sync to the resolved connector: a stale id (connector deleted
    // between reloads) must not linger — it keys SSE subscriptions, view
    // dedupe, and persisted state.
    if (this.connector) {
      this.connectorId = this.connector.id;
      this.connectorName = this.connector.name;
    }
  }

  // The persisted-shape state of the pane. The tab view returns it from
  // getState() so it survives Obsidian reloads (workspace.json otherwise
  // restores `"state": {}` and the tab keeps a stale title with no content);
  // the dialogue snapshots it for its navigation history (spec/020).
  getState() {
    return {
      sessionId: this.sessionId,
      draftDirectory: this.draftDirectory,
      snippetConfig: this.snippetConfig || null,
      connectorId: this.connectorId || this.connector?.id || null,
      connectorName: this.connectorName || this.connector?.name || null,
      notesOpen: this.notesOpen,
    };
  }

  // Restores a getState() shape onto the not-yet-mounted fields. Obsidian
  // calls the view's setState() before onOpen() on restore.
  applyState(state) {
    if (state && typeof state === "object") {
      if (typeof state.connectorId === "string" && state.connectorId && !this.connectorId) {
        this.connectorId = state.connectorId;
      }
      if (typeof state.connectorName === "string" && state.connectorName && !this.connectorName) {
        this.connectorName = state.connectorName;
      }
      if (typeof state.notesOpen === "boolean") {
        this.notesOpen = state.notesOpen;
      }
      if (typeof state.sessionId === "string" && state.sessionId) {
        if (!this.sessionId) this.sessionId = state.sessionId;
        if (!this.draftDirectory && typeof state.draftDirectory === "string") {
          this.draftDirectory = state.draftDirectory || null;
        }
      } else if (typeof state.draftDirectory === "string" && state.draftDirectory) {
        if (!this.sessionId) this.draftDirectory = state.draftDirectory;
      }
      if (!this.sessionId && isPlainObject(state.snippetConfig)) {
        if (!this.snippetConfig) this.snippetConfig = state.snippetConfig;
      }
    }
  }

  // Cache the capability descriptor per view; a broken driver must not
  // take the chat down with it.
  driverCapabilities() {
    if (!this.capsCache) {
      try {
        this.capsCache = this.driver?.capabilities() || {};
      } catch {
        this.capsCache = {};
      }
    }
    return this.capsCache;
  }

  // File connectors have no event stream; a light poll reconciles the chat
  // (the parse cache makes untouched files free).
  startPollingIfFileBacked() {
    if (this.filePollTimer || !(this.driver instanceof FileConnectorDriver)) return;
    if (!this.driverCapabilities().messages) return;
    this.filePollTimer = window.setInterval(() => {
      if (this.unsubscribed) return;
      this.reconcileNow().catch(() => {});
    }, 3000);
  }

  async mount() {
    if (this.mounted) return;
    this.mounted = true;
    this.tornDown = false;
    this.contentEl.empty();
    this.contentEl.addClass("opencode-session-view");
    this.resolveConnector();
    if (!this.driver) {
      this.contentEl.createDiv({
        cls: "opencode-session-empty",
        text: "Connector unavailable — it may have been removed in OpenCode Sessions settings.",
      });
      return;
    }
    if (this.sessionId) {
      this.buildSkeleton();
      this.bindSession(this.sessionId);
      this.unsubscribeStream = this.plugin.subscribe(() => this.updateComposer());
      this.startPollingIfFileBacked();
      this.applyComposerPrefill();
      await this.loadInitial();
      return;
    }
    if (this.draftDirectory) {
      this.buildSkeleton();
      this.unsubscribeStream = this.plugin.subscribe(() => this.updateComposer());
      this.applyComposerPrefill();
      this.renderHeader();
      this.renderBadge();
      this.updateComposer();
      this.loadModels().catch(() => {});
      this.loadAgents().catch(() => {});
      this.loadCommands().catch(() => {});
      return;
    }
    this.contentEl.createDiv({ cls: "opencode-session-empty", text: "No session selected." });
  }

  // Stash key (spec/020): a bound session by connector + id, a draft by its
  // directory.
  stashKey() {
    return composerStashKey(this.connectorId, this.sessionId, this.draftDirectory);
  }

  // Composer prefill + stash (spec/020): an explicit prefill wins (a
  // dialogue handing its pane to a tab, a navigation step coming back);
  // otherwise text stashed for this session/directory — left behind by a
  // dialogue closed with unsent input — is restored once. Model/agent ride
  // along in `prefill` and are applied by loadModels()/loadAgents(), which
  // (re)build the options.
  applyComposerPrefill() {
    if (!this.inputEl || this.readOnly) return;
    let text = String(this.prefill?.text || "");
    if (this.prefill) this.prefill.text = "";
    if (!text) text = this.plugin.takeComposerStash(this.stashKey());
    if (!text) return;
    this.inputEl.value = text;
    this.autoGrow();
    this.updateComposer();
  }

  // A handoff arriving at an already-mounted pane (spec/020): "Open in
  // separate page" targeted a session whose tab is already open. The text
  // joins the composer — appended on a new line when something is typed —
  // and the agent/model picks apply now (selectors populated) or with the
  // pending loadModels()/loadAgents().
  receivePrefill(prefill) {
    if (!isPlainObject(prefill)) return;
    const text = String(prefill.text || "");
    const model = prefill.model || null;
    const agent = prefill.agent || null;
    if (!text && !model && !agent) return;
    this.prefill = { ...(this.prefill || {}), ...(model ? { model } : {}), ...(agent ? { agent } : {}) };
    if (text && this.inputEl) {
      this.inputEl.value = this.inputEl.value ? `${this.inputEl.value}\n${text}` : text;
      this.autoGrow();
      this.updateComposer();
    }
    if (model && this.modelSelect?.options?.length) {
      this.selectModelRef(model, null);
      this.prefill.model = "";
    }
    if (agent && this.agentSelect?.options?.length) {
      this.selectAgentId(agent);
      this.prefill.agent = "";
    }
  }

  // Everything a tab needs to continue this pane elsewhere (spec/020):
  // the session/draft identity plus the unsent composer state.
  handoff() {
    const draft = this.isDraft();
    return {
      sessionId: draft ? null : this.sessionId || null,
      connectorId: this.connectorId,
      connectorName: this.connectorName,
      draftDirectory: draft ? this.draftDirectory : null,
      snippetConfig: draft ? this.snippetConfig : null,
      prefill: {
        text: this.inputEl?.value || "",
        model: this.selectedModelRef(),
        agent: this.selectedAgentId(),
      },
    };
  }

  // Session jumps from inside the chat (subsession → main session, subagent
  // ask/question/subsession cards). A dialogue navigates in place through
  // its history (spec/020); a tab opens another tab, as before.
  openRelated(ref) {
    if (this.dialogue?.navigate) this.dialogue.navigate(ref);
    else this.plugin.openSession(ref);
  }

  // Header title, mirrored to the dialogue's modal title (spec/020): the
  // dialogue shows the session title in its title bar and hides the
  // in-pane copy.
  setPaneTitle(text) {
    this.titleEl.setText(text);
    if (this.dialogue?.setTitle) this.dialogue.setTitle(text);
  }

  focusComposer() {
    if (this.readOnly) return;
    this.inputEl?.focus();
  }

  // (Re)wires the per-session event listener; used on open and again when a
  // draft is promoted to a real session on the server. Session listeners are
  // keyed `${connectorId}:${sessionId}` so multiple connectors' event
  // streams never collide.
  bindSession(sessionId) {
    if (this.unsubscribeEvents) this.unsubscribeEvents();
    this.sessionId = sessionId;
    this.resolveConnector();
    const key = this.connectorId ? `${this.connectorId}:${sessionId}` : sessionId;
    this.unsubscribeEvents = this.plugin.subscribeSession(key, (event) =>
      this.onServerEvent(event),
    );
  }

  // Tears the pane down (idempotent) — the former view onClose(). The
  // hosts call it explicitly while the content element is still theirs;
  // onunload() repeats it for the Component path (a tab leaf detaching).
  // `stash: false` skips the composer stash when the text is carried
  // elsewhere instead (handoff to a tab, in-dialogue navigation).
  teardown({ stash = true } = {}) {
    if (this.tornDown) return;
    this.tornDown = true;
    this.mounted = false;
    this.unsubscribed = true;
    if (stash) this.plugin.stashComposerText(this.stashKey(), this.inputEl?.value || "");
    // Close the find bar: stop its DOM watcher and clear the global
    // highlight registry (CSS.highlights is document-scoped, not per-view).
    this.closeFind();
    // Flush an in-flight note edit: the debounce may have a keystroke left.
    if (this.noteSaveTimer) {
      window.clearTimeout(this.noteSaveTimer);
      this.noteSaveTimer = null;
      this.saveNoteNow().catch(() => {});
    }
    if (this.unsubscribeEvents) this.unsubscribeEvents();
    if (this.unsubscribeStream) this.unsubscribeStream();
    if (this.filePollTimer) {
      window.clearInterval(this.filePollTimer);
      this.filePollTimer = null;
    }
    if (this.reconcileTimer) window.clearTimeout(this.reconcileTimer);
    this.teardownMcpApps(this.contentEl, "view closed");
    if (this.mcpAppObserver) {
      this.mcpAppObserver.disconnect();
      this.mcpAppObserver = null;
    }
  }

  onunload() {
    this.teardown();
  }

  buildSkeleton() {
    const { contentEl } = this;
    // Side-by-side layout: the chat column (everything below) plus an
    // optional notes panel (created on demand at contentEl level).
    const main = contentEl.createDiv({ cls: "oc-main" });
    const header = main.createDiv({ cls: "oc-header" });
    const titleRow = header.createDiv({ cls: "oc-header-row" });
    const inDialogue = !!this.dialogue;
    this.backButton = titleRow.createEl("button", {
      cls: "oc-icon-button oc-back",
      attr: {
        "aria-label": inDialogue ? "Back" : "Back to sessions",
        title: inDialogue
          ? "Back — the previous session of this dialogue, or close it"
          : "Back to sessions",
      },
    });
    setIcon(this.backButton, "arrow-left");
    this.backButton.addEventListener("click", () => {
      if (this.dialogue) this.dialogue.back();
      else this.plugin.activateView();
    });
    this.titleEl = titleRow.createEl("span", { cls: "oc-title", text: this.sessionId });
    // Connector chip: shown when this chat does not belong to the default
    // connector (e.g. a remote OpenCode server).
    this.connectorChipEl = titleRow.createSpan({ cls: "oc-connector-chip", text: "" });
    this.connectorChipEl.style.display = "none";
    // Subsession link: shown when this session is a task-tool child — jumps
    // to its parent ("main") session in the same connector.
    this.parentLinkEl = titleRow.createEl("button", {
      cls: "oc-parent-link",
      attr: { "aria-label": "Open main session", title: "This is a subsession — open the main session" },
    });
    setIcon(this.parentLinkEl, "git-branch");
    this.parentLinkEl.createSpan({ cls: "oc-parent-link-text", text: "subsession" });
    this.parentLinkEl.style.display = "none";
    this.parentLinkEl.addEventListener("click", (event) => {
      event.stopPropagation();
      const parentId = this.parentSessionId();
      if (parentId) this.openRelated({ connectorId: this.connectorId, sessionId: parentId });
    });
    this.badgeEl = titleRow.createSpan({
      cls: "opencode-sessions-badge opencode-sessions-badge-none",
      text: "",
    });
    // Action block, anchored to the right edge of the header row:
    // <Find (icon)> <Env (icon)> <Open in page (icon; dialogue only)>
    // <Notes (icon)> <More (⋮: Copy ID, Refresh, and working-directory
    // operations)>.
    const headerActions = titleRow.createDiv({ cls: "oc-header-actions" });
    this.findButton = headerActions.createEl("button", {
      cls: "oc-icon-button oc-find-toggle",
      attr: {
        "aria-label": "Find in chat",
        title: "Find in chat (Ctrl+F / Cmd+F)",
      },
    });
    setIcon(this.findButton, "search");
    this.findButton.addEventListener("click", () => this.openFind());
    // Environment popup (spec/009): MCP servers, commands, and skills the
    // server exposes for this session's directory. v2-only endpoints.
    this.envButton = headerActions.createEl("button", {
      cls: "oc-icon-button oc-env-toggle",
      attr: {
        "aria-label": "Session environment",
        title: "Session environment — MCP servers, commands, skills",
      },
    });
    setIcon(this.envButton, "plug-zap");
    const envCaps = this.driverCapabilities();
    this.envButton.style.display = envCaps.mcp || envCaps.commands ? "" : "none";
    this.envButton.addEventListener("click", () => this.showEnvironment());
    // Open in a separate page (spec/020, dialogue only): closes the
    // dialogue and continues this session — a not-yet-sent draft or a
    // running one — in a workspace tab, carrying the composer's unsent
    // text and the agent/model picks.
    if (this.dialogue) {
      this.openTabButton = headerActions.createEl("button", {
        cls: "oc-icon-button oc-open-tab",
        attr: {
          "aria-label": "Open in separate page",
          title: "Open in separate page — continue in a tab, carrying the draft text and agent/model",
        },
      });
      setIcon(this.openTabButton, "square-arrow-out-up-right");
      this.openTabButton.addEventListener("click", () => this.dialogue.openInTab());
    }
    this.notesButton = headerActions.createEl("button", {
      cls: "oc-icon-button oc-notes-toggle",
      attr: { "aria-label": "Session notes" },
    });
    setIcon(this.notesButton, "sticky-note");
    this.notesButton.style.display = "none";
    this.notesButton.addEventListener("click", () => this.toggleNotes());
    this.moreButton = headerActions.createEl("button", {
      cls: "oc-icon-button oc-more",
      attr: { "aria-label": "More actions", title: "More actions" },
    });
    setIcon(this.moreButton, "more-vertical");
    this.moreButton.addEventListener("click", (event) => this.showHeaderMenu(event));
    this.metaEl = header.createDiv({ cls: "oc-meta", text: "Loading…" });
    this.offlineEl = header.createDiv({ cls: "oc-offline", text: "" });
    this.offlineEl.style.display = "none";

    // External note edits (made in the editor or another pane) sync into an
    // open notes panel — but never clobber text being typed or a pending save.
    this.registerEvent(
      this.app.vault.on("modify", (file) => this.syncNoteFromOutside(file)),
    );
    // The panel may have opened before the metadata index finished (startup
    // restore) or the note may appear later (created elsewhere) — re-resolve
    // when the index catches up. Cheap: guarded to noteless open panels.
    this.registerEvent(
      this.app.metadataCache.on("resolved", () => {
        if (this.notesOpen && !this.noteFile && !this.unsubscribed) {
          this.loadNote().catch(() => {});
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("create", () => {
        if (this.notesOpen && !this.noteFile && !this.noteSavePending && !this.unsubscribed) {
          this.loadNote().catch(() => {});
        }
      }),
    );
    // A theme or snippet change recolors every live MCP App view (spec/019).
    this.registerEvent(this.app.workspace.on("css-change", () => this.onMcpAppThemeChange()));

    // The chat trick: column-reverse keeps content attached to the bottom.
    // Newest message = FIRST DOM child (visual bottom); scrollTop 0 is the
    // bottom, so streaming growth stays pinned to the latest content without
    // any scroll juggling. "Load older" sits LAST (visual top).
    this.chatEl = main.createDiv({ cls: "oc-chat" });
    this.olderButton = this.chatEl.createEl("button", {
      cls: "oc-load-older",
      text: "Load older messages",
    });
    this.olderButton.addEventListener("click", () => this.loadOlder());
    this.olderButton.style.display = "none";
    // Infinite scroll upward: in a column-reverse container scrollTop is 0 at
    // the bottom and most negative at the visual top, so hitting the top of
    // the loaded history pages in the previous 100 messages automatically.
    // The same listener updates the jump-to-latest button's visibility.
    this.chatEl.addEventListener("scroll", () => {
      this.updateJumpButton();
      if (this.loadingOlder || !this.cursorOlder || this.offline) return;
      const el = this.chatEl;
      const visualTop = -(el.scrollHeight - el.clientHeight);
      if (el.scrollTop <= visualTop + 140) this.loadOlder();
    });

    // Find bar (Ctrl/Cmd+F): overlays the transcript's top-right corner.
    // Built before the read-only early return so every connector gets it.
    this.findBarEl = main.createDiv({ cls: "oc-findbar", attr: { hidden: "" } });
    this.findInputEl = this.findBarEl.createEl("input", {
      cls: "oc-find-input",
      attr: {
        type: "text",
        placeholder: "Find in chat…",
        spellcheck: "false",
        "aria-label": "Find in chat",
      },
    });
    this.findCountEl = this.findBarEl.createSpan({ cls: "oc-find-count", text: "" });
    this.findCaseButton = this.findBarEl.createEl("button", {
      cls: "oc-icon-button oc-find-case",
      text: "Aa",
      attr: { "aria-label": "Match case", title: "Match case", "aria-pressed": "false" },
    });
    this.findPrevButton = this.findBarEl.createEl("button", {
      cls: "oc-icon-button oc-find-prev",
      attr: { "aria-label": "Previous match", title: "Previous match (Shift+Enter)" },
    });
    setIcon(this.findPrevButton, "chevron-up");
    this.findNextButton = this.findBarEl.createEl("button", {
      cls: "oc-icon-button oc-find-next",
      attr: { "aria-label": "Next match", title: "Next match (Enter)" },
    });
    setIcon(this.findNextButton, "chevron-down");
    this.findCloseButton = this.findBarEl.createEl("button", {
      cls: "oc-icon-button oc-find-close",
      attr: { "aria-label": "Close find bar", title: "Close (Esc)" },
    });
    setIcon(this.findCloseButton, "x");
    this.findInputEl.addEventListener("input", () => {
      this.findQuery = this.findInputEl.value;
      this.runFind(true, true);
    });
    this.findCaseButton.addEventListener("click", () => this.toggleFindCase());
    this.findPrevButton.addEventListener("click", () => this.stepFind(-1));
    this.findNextButton.addEventListener("click", () => this.stepFind(1));
    this.findCloseButton.addEventListener("click", () => this.closeFind());
    // Expanding/collapsing a <details> changes what is searchable — "toggle"
    // does not bubble, but it does travel the capture path.
    this.registerDomEvent(this.chatEl, "toggle", () => this.scheduleFindRefresh(), true);
    // The platform-standard binding: Cmd+F (macOS) / Ctrl+F (Win/Linux),
    // plus the usual navigation keys, caught in the capture phase so they
    // win over anything else while this view owns the focus.
    this.registerDomEvent(this.contentEl, "keydown", (event) => this.onFindKeydown(event), true);

    // Permission approval banner: sits between the transcript and the
    // composer so a pending approval is always visible (the chat is
    // bottom-anchored, a banner inside the stream could scroll away).
    this.permissionEl = main.createDiv({ cls: "oc-permission" });
    this.permissionEl.style.display = "none";

    // Subagent blockers (spec/011): asks/questions parked on descendant
    // sessions, surfaced here so the parent thread matches the TUI. Same
    // placement; own approvals above, subagent ones below.
    this.descendantEl = main.createDiv({ cls: "oc-permission oc-permission-subagent" });
    this.descendantEl.style.display = "none";

    // Agent question banner: same placement rationale — the session is
    // paused until the batch is answered or dismissed.
    this.questionEl = main.createDiv({ cls: "oc-question" });
    this.questionEl.style.display = "none";

    const composer = main.createDiv({ cls: "oc-composer" });
    // Jump-to-latest (spec/009): floats above the composer's right edge
    // while the user is scrolled up, counting messages that arrived since.
    // Anchored to the composer (position: relative) so textarea growth
    // never overlaps it. Purely client-side — every connector gets it.
    this.jumpButton = composer.createEl("button", {
      cls: "oc-icon-button oc-jump",
      attr: { "aria-label": "Jump to latest", title: "Jump to latest messages" },
    });
    setIcon(this.jumpButton, "chevrons-down");
    this.jumpBadgeEl = this.jumpButton.createSpan({ cls: "oc-jump-badge", text: "" });
    this.jumpButton.addEventListener("click", () => this.jumpToBottom());
    this.jumpButton.style.display = "none";
    const caps = this.driverCapabilities();
    this.readOnly = !caps.chat;
    if (this.readOnly) {
      // Read-only connectors (file backends): no composer, just a notice.
      composer.addClass("oc-composer-readonly");
      composer.createDiv({
        cls: "oc-readonly-note",
        text: "Read-only connector — this view shows recorded history; prompting applies to OpenCode connectors.",
      });
      this.inputEl = composer.createEl("textarea", { cls: "oc-input", attr: { rows: "1" } });
      this.inputEl.style.display = "none";
      this.inputEl.disabled = true;
      const actions = composer.createDiv({ cls: "oc-composer-actions" });
      this.agentSelect = actions.createEl("select", { cls: "oc-agent-select" });
      this.agentSelect.style.display = "none";
      this.modelSelect = actions.createEl("select", { cls: "oc-model-select" });
      this.modelSelect.style.display = "none";
      this.hintEl = actions.createSpan({ cls: "oc-hint", text: "" });
      this.stopButton = actions.createEl("button", { cls: "oc-stop", text: "Stop" });
      this.stopButton.style.display = "none";
      this.sendButton = actions.createEl("button", { cls: "oc-send", text: "Send" });
      this.sendButton.style.display = "none";
      this.queueButton = actions.createEl("button", { cls: "oc-send oc-send-queue", text: "Queue" });
      this.queueButton.createSpan({ cls: "oc-kbd", text: modEnterHint() });
      this.queueButton.style.display = "none";
      this.updateComposer();
      return;
    }
    this.inputEl = composer.createEl("textarea", {
      cls: "oc-input",
      attr: {
        placeholder:
          "Message this session… (Enter to send, Shift+Enter for newline, Ctrl/Cmd+Enter to queue)",
        rows: "1",
      },
    });
    this.inputEl.addEventListener("keydown", (event) => this.onComposerKeydown(event));
    this.inputEl.addEventListener("input", () => {
      // Any manual edit ends an arrow-key recall (spec/015) — the draft
      // it would restore is stale now. Programmatic sets don't fire
      // "input", so recall itself is unaffected.
      this.recallIndex = -1;
      this.recallDraft = "";
      this.autoGrow();
      this.updateCommandMenu();
    });
    // Slash-command autocomplete (spec/009): anchored above the input while
    // the composer text is a leading "/word", mirroring the TUI.
    this.cmdMenuEl = composer.createDiv({ cls: "oc-cmdmenu", attr: { hidden: "" } });
    this.cmdListEl = this.cmdMenuEl.createDiv({ cls: "oc-cmdmenu-list" });
    // Prompt-history popup (spec/015): same anchor as the command menu,
    // with its own filter field — the GUI perk over the TUI's raw ↑/↓.
    this.historyMenuEl = composer.createDiv({ cls: "oc-historymenu", attr: { hidden: "" } });
    const historyHead = this.historyMenuEl.createDiv({ cls: "oc-historymenu-head" });
    this.historyFilterEl = historyHead.createEl("input", {
      type: "search",
      cls: "oc-historymenu-filter",
      attr: {
        placeholder: "Filter prompts…  (↑/↓ to move, Enter to insert, Esc to close)",
        spellcheck: "false",
      },
    });
    this.historyFilterEl.addEventListener("input", () => {
      this.historyIndex = 0;
      this.renderHistoryMenu();
    });
    this.historyFilterEl.addEventListener("keydown", (event) => this.onHistoryFilterKeydown(event));
    this.historyListEl = this.historyMenuEl.createDiv({ cls: "oc-historymenu-list" });
    const actions = composer.createDiv({ cls: "oc-composer-actions" });
    this.agentSelect = actions.createEl("select", { cls: "oc-agent-select" });
    this.agentSelect.title = "Agent";
    this.agentSelect.addEventListener("change", () => this.onAgentChange());
    this.modelSelect = actions.createEl("select", { cls: "oc-model-select" });
    this.modelSelect.title = "Model";
    this.modelSelect.addEventListener("change", () => this.onModelChange());
    this.hintEl = actions.createSpan({ cls: "oc-hint", text: "" });
    // Prompt history (spec/015): failed sends stay reachable here even
    // when the composer moved on.
    this.historyButton = actions.createEl("button", {
      cls: "oc-icon-button oc-history-button",
      attr: {
        "aria-label": "Prompt history",
        title: "Prompt history (Ctrl/Cmd+↑) — recent prompts from this session and this window",
      },
    });
    setIcon(this.historyButton, "history");
    this.historyButton.addEventListener("click", () => this.toggleHistoryMenu());
    this.stopButton = actions.createEl("button", { cls: "oc-stop", text: "Stop" });
    this.stopButton.addEventListener("click", () => this.stop());
    // Queue (spec/010): visible only while the session runs — the one
    // state where queue (hold for idle) differs from steer (join the
    // running turn). Doubles as the Mod+Enter reminder.
    this.queueButton = actions.createEl("button", {
      cls: "oc-send oc-send-queue",
      text: "Queue",
      attr: {
        title: `Hold this prompt until the current turn finishes (${modEnterLabel()})`,
      },
    });
    this.queueButton.createSpan({ cls: "oc-kbd", text: modEnterHint() });
    this.queueButton.addEventListener("click", () => this.send("queue"));
    this.sendButton = actions.createEl("button", { cls: "oc-send", text: "Send" });
    this.sendButton.addEventListener("click", () => this.send());

    this.updateComposer();
  }

  autoGrow() {
    this.inputEl.style.height = "auto";
    this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 160)}px`;
  }

  // ----- jump to latest (spec/009) --------------------------------------------

  // column-reverse: scrollTop 0 is the newest message (visual bottom);
  // anything more negative than the threshold counts as "scrolled away".
  chatAtBottom(threshold = 60) {
    const el = this.chatEl;
    return !el || el.scrollTop >= -threshold;
  }

  updateJumpButton() {
    if (!this.jumpButton) return;
    const away = !this.chatAtBottom();
    this.jumpButton.style.display = away ? "" : "none";
    // Returning to the bottom (however it happened) re-arms the counter.
    if (!away) this.awayUnread = 0;
    if (this.jumpBadgeEl) {
      this.jumpBadgeEl.setText(this.awayUnread > 9 ? "9+" : this.awayUnread ? String(this.awayUnread) : "");
    }
  }

  jumpToBottom(instant = false) {
    const el = this.chatEl;
    if (!el) return;
    this.awayUnread = 0;
    this.updateJumpButton();
    if (instant) el.scrollTop = 0;
    else el.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ----- slash commands (spec/009) --------------------------------------------

  onComposerKeydown(event) {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      // With the menu open, Enter completes the highlighted command — or
      // sends outright when the typed word already is an exact name.
      if (this.cmdQuery !== null && this.cmdRows.length) {
        event.preventDefault();
        const exact = this.cmdRows.find((command) => command.name === this.cmdQuery) || null;
        if (exact) this.send();
        else this.applyCommandSelection(this.cmdRows[Math.max(this.cmdIndex, 0)]);
        return;
      }
      // Mod+Enter queues instead of steering (spec/010, the TUI's
      // <leader>return): the prompt waits for the current turn to finish.
      // With the menu open this branch is unreachable — commands cannot
      // be queued server-side.
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        this.send("queue");
        return;
      }
      event.preventDefault();
      this.send();
      return;
    }
    if (this.cmdQuery !== null) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        this.moveCommandSelection(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        if (this.cmdRows.length) this.applyCommandSelection(this.cmdRows[Math.max(this.cmdIndex, 0)]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeCommandMenu();
        return;
      }
    }
    // Prompt history (spec/015): Mod+↑ opens the popup; plain ↑/↓ recall
    // prompts TUI-style when the caret sits at the textarea's start/end
    // (or a recall is already under way — then the arrows are ours).
    const plainArrow =
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && !event.isComposing;
    if ((event.metaKey || event.ctrlKey) && event.key === "ArrowUp" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      this.openHistoryMenu();
      return;
    }
    if (this.historyOpen) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeHistoryMenu(true);
        return;
      }
      // The popup holds focus while open; keys arriving here mean the
      // user clicked back into the textarea — step aside and let them
      // type (the event falls through to normal handling).
      this.closeHistoryMenu();
    }
    if (plainArrow && this.cmdQuery === null) {
      const down = event.key === "ArrowDown";
      if (this.recallIndex >= 0) {
        event.preventDefault();
        this.recallPrompt(down ? 1 : -1);
        return;
      }
      const length = this.inputEl.value.length;
      const atEdge = down
        ? this.inputEl.selectionStart === length && this.inputEl.selectionEnd === length
        : this.inputEl.selectionStart === 0 && this.inputEl.selectionEnd === 0;
      if (atEdge && this.promptHistoryEntries().length) {
        event.preventDefault();
        this.recallPrompt(down ? 1 : -1);
      }
    }
  }

  // Loads the directory's slash commands (same location scoping as the
  // model/agent selectors); failure just disables the feature quietly.
  async loadCommands() {
    if (!this.driverCapabilities().commands || !this.driver?.client) return;
    const directory = this.session?.location?.directory || this.draftDirectory;
    try {
      this.commands = normalizeCommandList(await this.driver.client.commands(directory));
    } catch {
      this.commands = [];
    }
    if (!this.unsubscribed && this.cmdQuery !== null) this.renderCommandMenu();
  }

  // Show/hide the autocomplete menu from the current composer text.
  updateCommandMenu() {
    const raw =
      this.readOnly || !this.commands.length ? null : composerCommandQuery(this.inputEl?.value || "");
    if (raw !== this.cmdQuery) this.cmdIndex = 0;
    this.cmdQuery = raw;
    if (raw === null) {
      this.closeCommandMenu();
      return;
    }
    this.renderCommandMenu();
  }

  renderCommandMenu() {
    if (!this.cmdMenuEl || this.cmdQuery === null) return;
    const matches = filterCommands(this.commands, this.cmdQuery);
    if (!matches.length) {
      this.closeCommandMenu();
      return;
    }
    this.cmdMenuEl.hidden = false;
    this.cmdRows = matches.slice(0, 12);
    this.cmdIndex = Math.min(Math.max(this.cmdIndex, 0), this.cmdRows.length - 1);
    this.cmdListEl.empty();
    this.cmdRows.forEach((command, index) => {
      const row = this.cmdListEl.createDiv({ cls: "oc-cmdmenu-row" });
      if (index === this.cmdIndex) row.addClass("is-selected");
      row.createSpan({ cls: "oc-cmdmenu-name", text: `/${command.name}` });
      if (command.description) row.createSpan({ cls: "oc-cmdmenu-desc", text: command.description });
      // mousedown (not click) so the textarea never loses focus mid-press.
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        this.applyCommandSelection(command);
      });
    });
  }

  moveCommandSelection(delta) {
    if (!this.cmdRows.length) return;
    this.cmdIndex = (this.cmdIndex + delta + this.cmdRows.length) % this.cmdRows.length;
    const rows = this.cmdListEl?.children || [];
    for (let index = 0; index < rows.length; index += 1) {
      rows[index].toggleClass("is-selected", index === this.cmdIndex);
    }
    rows[this.cmdIndex]?.scrollIntoView({ block: "nearest" });
  }

  applyCommandSelection(command) {
    if (!this.inputEl || !command?.name) return;
    this.inputEl.value = `/${command.name} `;
    this.autoGrow();
    this.closeCommandMenu();
    this.updateComposer();
    this.inputEl.focus();
  }

  closeCommandMenu() {
    this.cmdQuery = null;
    this.cmdRows = [];
    this.cmdIndex = -1;
    if (this.cmdMenuEl) this.cmdMenuEl.hidden = true;
  }

  // ----- prompt history (spec/015) ---------------------------------------------

  // Records a send attempt BEFORE delivery — failed prompts (missing
  // directory, server down) stay recallable even though the server never
  // saw them.
  rememberPrompt(text) {
    const value = String(text || "").trim();
    if (!value) return;
    if (this.promptHistory[this.promptHistory.length - 1] === value) return;
    this.promptHistory.push(value);
    if (this.promptHistory.length > 200) this.promptHistory.shift();
    this.recallIndex = -1;
    this.recallDraft = "";
  }

  // Merged history (newest first): the in-window log plus the loaded
  // transcript's user prompts — the server's own record of what was sent.
  promptHistoryEntries(limit = 100) {
    const transcriptTexts = [];
    for (const id of this.order) {
      const record = this.messages.get(id);
      if (record?.msg?.type === "user") transcriptTexts.push(record.msg.text);
    }
    return mergePromptHistory(this.promptHistory, transcriptTexts, limit);
  }

  // TUI-style ↑/↓ recall: walks entries newest → oldest; cycling past the
  // newest restores the pre-recall draft. Manual edits end the recall
  // (input listener).
  recallPrompt(delta) {
    const entries = this.promptHistoryEntries();
    if (!entries.length) return;
    if (this.recallIndex === -1) {
      if (delta > 0) return; // ↓ from a fresh composer has nothing newer
      this.recallDraft = this.inputEl.value;
      this.recallIndex = entries.length - 1;
    } else {
      this.recallIndex += delta;
      if (this.recallIndex >= entries.length) {
        const draft = this.recallDraft;
        this.recallIndex = -1;
        this.recallDraft = "";
        this.setComposerText(draft);
        return;
      }
    }
    if (this.recallIndex < 0) this.recallIndex = 0;
    this.setComposerText(entries[this.recallIndex]);
  }

  // Programmatic composer write: no "input" event fires, so an ongoing
  // recall survives; caret lands at the end.
  setComposerText(text) {
    if (!this.inputEl) return;
    this.inputEl.value = text;
    this.autoGrow();
    this.updateCommandMenu();
    this.updateComposer();
    this.inputEl.setSelectionRange(text.length, text.length);
  }

  // Puts a failed prompt back into the composer — unless the user typed
  // something new while the request was in flight (history still holds
  // the failed prompt). Returns whether the composer took it.
  restoreComposerPrompt(text) {
    if (!this.inputEl || this.inputEl.value.trim()) return false;
    this.inputEl.value = text;
    this.autoGrow();
    this.updateComposer();
    return true;
  }

  toggleHistoryMenu() {
    if (this.historyOpen) this.closeHistoryMenu(true);
    else this.openHistoryMenu();
  }

  openHistoryMenu() {
    if (this.readOnly || !this.historyMenuEl) return;
    this.historyOpen = true;
    this.historyMenuEl.hidden = false;
    if (this.historyFilterEl) {
      this.historyFilterEl.value = "";
      this.historyFilterEl.focus();
    }
    this.historyIndex = 0;
    this.renderHistoryMenu();
  }

  closeHistoryMenu(refocus = false) {
    this.historyOpen = false;
    this.historyRows = [];
    this.historyIndex = -1;
    if (this.historyMenuEl) this.historyMenuEl.hidden = true;
    if (refocus) this.inputEl?.focus();
  }

  renderHistoryMenu() {
    if (!this.historyOpen || !this.historyListEl) return;
    const query = (this.historyFilterEl?.value || "").trim().toLowerCase();
    const entries = this.promptHistoryEntries().filter((text) =>
      !query ? true : text.toLowerCase().includes(query),
    );
    this.historyRows = entries.slice(0, 30);
    this.historyIndex = Math.min(Math.max(this.historyIndex, 0), Math.max(this.historyRows.length - 1, -1));
    this.historyListEl.empty();
    if (!this.historyRows.length) {
      this.historyListEl.createDiv({
        cls: "oc-historymenu-empty",
        text: entries.length
          ? "No prompts match the filter"
          : "No prompts yet — sent and failed prompts land here",
      });
      return;
    }
    this.historyRows.forEach((text, index) => {
      const row = this.historyListEl.createDiv({ cls: "oc-historymenu-row" });
      if (index === this.historyIndex) row.addClass("is-selected");
      const lines = text.split("\n");
      row.createSpan({ cls: "oc-historymenu-text", text: lines[0] || "(empty first line)" });
      if (lines.length > 1) {
        row.createSpan({
          cls: "oc-historymenu-meta",
          text: `${lines.length - 1} more line${lines.length === 2 ? "" : "s"}`,
        });
      }
      // mousedown (not click) so focus never leaves the popup mid-press.
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        this.applyHistoryEntry(text);
      });
    });
  }

  moveHistorySelection(delta) {
    if (!this.historyRows.length) return;
    this.historyIndex = (this.historyIndex + delta + this.historyRows.length) % this.historyRows.length;
    const rows = this.historyListEl?.children || [];
    for (let index = 0; index < rows.length; index += 1) {
      rows[index].toggleClass("is-selected", index === this.historyIndex);
    }
    rows[this.historyIndex]?.scrollIntoView({ block: "nearest" });
  }

  onHistoryFilterKeydown(event) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      this.moveHistorySelection(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const entry = this.historyRows[Math.max(this.historyIndex, 0)];
      if (entry) this.applyHistoryEntry(entry);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.closeHistoryMenu(true);
    }
  }

  applyHistoryEntry(text) {
    this.recallIndex = -1;
    this.recallDraft = "";
    this.setComposerText(text);
    this.closeHistoryMenu(true);
    this.inputEl?.focus();
  }

  setOffline(offline, reason = "") {
    this.offline = offline;
    const detail = this.driver instanceof FileConnectorDriver
      ? `Could not read this session's transcript${reason ? ` — ${reason}` : ""}. It may have been moved, deleted, or is too large; retrying.`
      : this.driver instanceof OpenCode1Driver
        ? `Could not read the v1 database${reason ? ` — ${reason}` : ""}. Check the connector's database path and sqlite3 setting.`
        : `Server unreachable${reason ? ` — ${reason}` : ""}`;
    const hasDbFallback = typeof this.driver?.databaseUsable === "function" && this.driver.databaseUsable();
    this.offlineEl.setText(
      offline
        ? hasDbFallback
          ? `${detail}. Showing messages from the local database (read-only).`
          : `${detail}.`
        : "",
    );
    this.offlineEl.style.display = offline ? "" : "none";
    this.updateComposer();
  }

  updateComposer() {
    if (this.readOnly) {
      if (this.hintEl) {
        this.hintEl.setText(
          this.driver instanceof FileConnectorDriver
            ? `History from ${this.connector?.name || "this connector"} — refreshed every few seconds`
            : "Read-only — input is unavailable for this connector",
        );
      }
      return;
    }
    const connected = this.driver?.streamConnected() || false;
    const pendingCount = this.inboxSupported === false ? 0 : this.inbox.size;
    const pendingLabel = `${pendingCount} prompt${pendingCount === 1 ? "" : "s"} pending`;
    this.sendButton.disabled = !!this.offline || !this.inputEl?.value?.trim();
    this.stopButton.disabled = !!this.offline || !this.busy;
    this.stopButton.style.display = "";
    // Queue differs from plain Send only while a turn is running (an idle
    // session picks either up immediately) — hide it the rest of the time
    // so the composer stays compact (spec/010).
    const queueUseful = this.busy && !this.offline && !this.isDraft();
    this.queueButton.style.display = queueUseful ? "" : "none";
    this.queueButton.disabled = !this.inputEl?.value?.trim();
    if (this.offline) {
      this.hintEl.setText("Offline — input disabled");
    } else if (this.pendingPermission) {
      this.hintEl.setText("Waiting for your approval — the session is paused");
    } else if (this.pendingQuestion) {
      this.hintEl.setText(
        this.pendingQuestion.sessionID === "global"
          ? "An MCP server asks for input — the session keeps running"
          : "Waiting for your answer — the session is paused",
      );
    } else if (this.descendantAsks.length || this.descendantQuestionIds.size) {
      this.hintEl.setText("A subagent is waiting on you — see the banner below");
    } else if (this.descendantActive.length) {
      this.hintEl.setText("Subagents running in the background — see the banner below");
    } else if (this.isDraft()) {
      this.hintEl.setText("Draft — your first message will create the session");
    } else if (this.busy) {
      this.hintEl.setText(
        pendingCount
          ? `Streaming… ${pendingLabel} — Stop interrupts`
          : "Streaming… new messages attach at the bottom; Stop interrupts",
      );
    } else if (pendingCount) {
      this.hintEl.setText(`${pendingLabel} — shown at the bottom of the transcript`);
    } else if (connected) {
      this.hintEl.setText("Live — connected to the OpenCode v2 event stream");
    } else {
      this.hintEl.setText("Reconnecting…");
    }
  }

  isDraft() {
    return !this.sessionId && !!this.draftDirectory;
  }

  setBusy(busy, outcome = "") {
    this.busy = busy;
    this.liveOutcome = outcome;
    // A turn that ended leaves no live steps: its responses are complete.
    if (!busy) this.liveStepIds.clear();
    this.scheduleCopySync();
    this.renderBadge();
    this.updateComposer();
  }

  renderBadge() {
    if (!this.sessionId) {
      this.badgeEl.className = `opencode-sessions-badge ${this.isDraft() ? "oc-picker-draft" : "opencode-sessions-badge-none"}`;
      this.badgeEl.setText(this.isDraft() ? "New" : "");
      this.badgeEl.title = "";
      return;
    }
    const live = this.driver?.getLiveState(this.sessionId) || null;
    let state;
    if (this.pendingPermission) {
      state = "waiting";
    } else if (this.pendingQuestion?.sessionID === "global") {
      // Location-owned elicitation — the session's own state stands.
      state = this.busy ? "running" : live && live.status !== "running" ? live.status : "idle";
    } else if (this.pendingQuestion) {
      state = "question";
    } else if (this.descendantAsks.length) {
      state = "waiting"; // a subagent is blocked on approval (spec/011)
    } else if (this.descendantQuestionIds.size) {
      state = "question"; // a subagent is blocked on a question (spec/011)
    } else if (this.busy) {
      state = "running";
    } else if (this.descendantActive.length) {
      // Async subagents still running under this session (spec/014) — the
      // parent's own turn is done, so live state alone reads "idle". A busy
      // parent keeps "running": its own stream outranks the children.
      state = "delegating";
    } else if (live) {
      // v2 streams carry terminal states (interrupted/error); a live
      // "running" without local busy tracking reads as idle there. File
      // drivers only report running when a transcript is genuinely active.
      state = this.driver instanceof FileConnectorDriver
        ? live.status || "idle"
        : live.status !== "running"
          ? live.status
          : "idle";
      // Archived outranks plain idle — same precedence as the dashboard's
      // sessionState() (spec/012 §1/§3).
      if (state === "idle" && this.session?.time?.archived) state = "archived";
    } else {
      state = this.session?.time?.archived ? "archived" : "idle";
    }
    this.badgeEl.className = `opencode-sessions-badge opencode-sessions-badge-${state}`;
    const badge = stateBadge(this.badgeRow(state));
    this.badgeEl.setText(badge.text);
    this.badgeEl.title = badge.title;
  }

  // This session in row shape, for the badge's "how long" (spec/022): the
  // server session carries time.busy / time.idle, the SQLite fallback the
  // same stamps under the row's column names.
  badgeRow(state) {
    const time = this.session?.time || {};
    return {
      state,
      stateLabel: STATE_LABELS[state] || "",
      stateSince: stateSinceMs({
        state,
        time_busy: time.busy,
        time_idle: time.idle,
        time_archived: time.archived,
        time_updated: time.updated,
      }),
    };
  }

  // The server stamps time.busy / time.idle as a turn starts and ends, and
  // the same moments ride on the event envelope — so the badge reads right
  // at once; the after-turn reconcile later swaps in the server's copy.
  markSessionTime(key, created) {
    if (!this.session) return;
    this.session.time = { ...(this.session.time || {}), [key]: created || Date.now() };
  }

  // This session's parent id (task-tool subsessions); null for main
  // sessions. API sessions carry parentID, the offline DB fallback
  // parent_id — both normalize here.
  parentSessionId() {
    return this.session?.parentID || this.session?.parent_id || null;
  }

  renderHeader() {
    this.updateNotesChrome();
    const defaultName = this.plugin.registry?.defaultConnector()?.connector.name;
    const chipName = this.connector && this.connector.name !== defaultName ? this.connector.name : "";
    if (this.connectorChipEl) {
      this.connectorChipEl.setText(chipName ? `via ${chipName}` : "");
      this.connectorChipEl.style.display = chipName ? "" : "none";
    }
    if (!this.session) {
      if (this.isDraft()) {
        this.setPaneTitle("New session");
        this.metaEl.setText(
          [
            `Draft in ${this.draftDirectory}`,
            this.draftDirectory === this.plugin.vaultRoot
              ? "this vault"
              : displayDirectory(this.draftDirectory, this.plugin.vaultRoot),
          ].join(" · "),
        );
      }
      return;
    }
    this.setPaneTitle(this.session.title || "Untitled session");
    // Subsession indicator: API sessions carry parentID, the offline DB
    // fallback parent_id — parentSessionId() normalizes both.
    if (this.parentLinkEl) {
      this.parentLinkEl.style.display = this.parentSessionId() ? "" : "none";
      this.parentLinkEl.title = this.parentSessionId()
        ? `Subsession — open main session (${this.parentSessionId()})`
        : "";
    }
    const model = this.session.model ? modelLabel(this.session.model) : "";
    // TUI parity: "283.2K (28%)" context usage of the latest step, with the
    // cumulative session total beside it. Exact figures go to the tooltip.
    const usage = contextUsage(this.contextTokens, this.contextModel, this.models);
    const total = sumTokens(this.session.tokens);
    const tokensEntry = usage
      ? `${usage.label}${total ? ` · ${compactTokens(total)} total` : ""}`
      : total
        ? `${compactTokens(total)} tokens`
        : "";
    this.metaEl.title = usage
      ? `${usage.used.toLocaleString()} context tokens${usage.window ? ` of ${usage.window.toLocaleString()} (${usage.percent}%)` : ""}` +
        (total ? ` · ${total.toLocaleString()} session total` : "")
      : total
        ? `${total.toLocaleString()} session tokens`
        : "";
    const cost = Number(this.session.cost || 0);
    const directory = this.session.location?.directory || "";
    this.metaEl.setText(
      [
        this.session.agent || "",
        model,
        directory,
        tokensEntry,
        cost ? `$${cost.toFixed(2)}` : "",
        formatDate(this.session.time?.updated),
      ]
        .filter(Boolean)
        .join(" · "),
    );
  }

  // ----- session notes ---------------------------------------------------------

  // Notes attachment is vault-side, so it works for every connector. The
  // toggle exists only for bound sessions (drafts have no id yet).
  updateNotesChrome() {
    if (!this.notesButton) return;
    this.notesButton.style.display = this.sessionId ? "" : "none";
    this.notesButton.classList.toggle("oc-active", this.notesOpen && !!this.noteFile);
    this.notesButton.title = this.noteFile ? this.noteFile.path : "Session notes";
    // Deferred open: notesOpen was set before a session was bound (draft
    // promotion, workspace restore) — build the panel now that there is one.
    if (this.sessionId && this.notesOpen && !this.notesPanelEl && this.contentEl) {
      this.renderNotes();
    }
  }

  toggleNotes() {
    if (this.notesOpen && this.noteSaveTimer) {
      // Flush before tearing the textarea out of the DOM.
      window.clearTimeout(this.noteSaveTimer);
      this.noteSaveTimer = null;
      this.saveNoteNow().catch(() => {});
    }
    this.notesOpen = !this.notesOpen;
    this.renderNotes();
  }

  // Idempotent panel render from current state; async state changes funnel
  // through loadNote() and re-render here. Never rebuilt while the textarea
  // is focused (external sync is guarded), so typing is never clobbered.
  // NOTE: the panel element is created/removed BEFORE updateNotesChrome() —
  // its deferred-open path calls back into renderNotes and relies on
  // notesPanelEl already existing (or notesOpen being false).
  renderNotes() {
    if (!this.notesOpen || !this.sessionId) {
      this.teardownNotesPanel();
      this.updateNotesChrome();
      return;
    }
    if (!this.notesPanelEl) this.notesPanelEl = this.contentEl.createDiv({ cls: "oc-notes" });
    this.updateNotesChrome();
    this.contentEl.addClass("has-notes");
    this.notesPanelEl.empty();
    this.noteArea = null;
    this.noteStatusEl = null;
    const header = this.notesPanelEl.createDiv({ cls: "oc-notes-header" });
    header.createSpan({ cls: "oc-notes-title", text: "Session note" });
    const actions = header.createDiv({ cls: "oc-notes-actions" });
    if (this.noteFile) {
      const openButton = actions.createEl("button", {
        cls: "oc-icon-button",
        attr: { "aria-label": "Open in editor", title: "Open in editor" },
      });
      setIcon(openButton, "arrow-up-right");
      openButton.addEventListener("click", () => this.openNoteInEditor());
    }
    const closeButton = actions.createEl("button", {
      cls: "oc-icon-button",
      attr: { "aria-label": "Close notes" },
    });
    setIcon(closeButton, "x");
    closeButton.addEventListener("click", () => this.toggleNotes());

    if (!this.noteFile) {
      const empty = this.notesPanelEl.createDiv({ cls: "oc-notes-empty" });
      if (this.noteLoadedFor !== this.sessionId) {
        empty.createDiv({ cls: "oc-notes-loading", text: "Looking for a note…" });
        this.loadNote().catch(() => {});
        return;
      }
      empty.createDiv({ text: "No note attached to this session yet." });
      empty.createDiv({
        cls: "oc-notes-empty-hint",
        text: `Creates a markdown file in ${this.plugin.settings.notesDir}/ with this session's id in its frontmatter — a normal vault note, linkable and searchable.`,
      });
      const createButton = empty.createEl("button", { cls: "mod-cta", text: "Create note" });
      createButton.addEventListener("click", () => this.createNote());
      return;
    }

    this.noteTagsEl = this.notesPanelEl.createDiv({ cls: "oc-notes-tags" });
    this.renderNoteTagsRow();
    this.noteArea = this.notesPanelEl.createEl("textarea", {
      cls: "oc-notes-area",
      attr: { placeholder: "Notes for this session… (frontmatter is preserved)", spellcheck: "false" },
    });
    this.noteArea.value = this.noteBody;
    this.noteArea.addEventListener("input", () => this.scheduleNoteSave());
    this.noteStatusEl = this.notesPanelEl.createSpan({
      cls: "oc-notes-status",
      text: this.noteSavePending ? "Edited…" : "",
    });
  }

  teardownNotesPanel() {
    this.notesPanelEl?.remove();
    this.notesPanelEl = null;
    this.noteTagsEl = null;
    this.noteTagInputEl = null;
    this.noteArea = null;
    this.noteStatusEl = null;
    this.contentEl?.removeClass("has-notes");
  }

  // Tag chips with Obsidian-properties feel: frontmatter tags are removable
  // (×), inline body tags are marked read-only (edit the body to change
  // them — exactly like the tag pane treats them).
  renderNoteTagsRow() {
    if (!this.noteTagsEl) return;
    this.noteTagsEl.empty();
    this.noteTagInputEl = null;
    const tags = this.plugin.notes ? this.plugin.notes.tags(this.sessionId) : new Map();
    for (const info of tags.values()) {
      const chipEl = this.noteTagsEl.createSpan({ cls: "oc-notes-tag" });
      chipEl.createSpan({ cls: "oc-notes-tag-name", text: `#${info.display}` });
      if (info.frontmatter) {
        const removeEl = chipEl.createSpan({ cls: "oc-notes-tag-x", text: "×" });
        removeEl.title = "Remove tag";
        removeEl.addEventListener("click", () => this.removeNoteTag(info.display));
      } else {
        chipEl.addClass("oc-notes-tag-inline");
        chipEl.title = "Inline tag — edit the note body to change it";
      }
    }
    const addButton = this.noteTagsEl.createEl("button", {
      cls: "oc-notes-tag-add",
      attr: { "aria-label": "Add tag", title: "Add tag" },
    });
    setIcon(addButton, "plus");
    addButton.addEventListener("click", () => this.beginAddNoteTag());
  }

  beginAddNoteTag() {
    if (!this.noteTagsEl || this.noteTagInputEl) return;
    const input = this.noteTagsEl.createEl("input", {
      cls: "oc-notes-tag-input",
      attr: { placeholder: "tag — Enter to add, Esc to cancel", spellcheck: "false" },
    });
    this.noteTagInputEl = input;
    input.focus();
    const commit = async () => {
      if (this.noteTagInputEl !== input) return;
      this.noteTagInputEl = null;
      const value = sanitizeTagName(input.value);
      input.remove();
      this.renderNoteTagsRow();
      if (value) await this.addNoteTag(value);
    };
    const cancel = () => {
      if (this.noteTagInputEl !== input) return;
      this.noteTagInputEl = null;
      input.remove();
      this.renderNoteTagsRow();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      }
    });
    input.addEventListener("blur", () => commit());
  }

  async addNoteTag(display) {
    await this.applyNoteTags((tags) =>
      tags.some((tag) => tag.toLowerCase() === display.toLowerCase()) ? tags : [...tags, display],
    );
  }

  async removeNoteTag(display) {
    const key = display.toLowerCase();
    await this.applyNoteTags((tags) => tags.filter((tag) => tag.toLowerCase() !== key));
  }

  // Rewrites the frontmatter `tags:` list. Creates the note on first tag and
  // flushes any pending body edit first, so nothing typed is ever lost.
  async applyNoteTags(mutate) {
    if (!this.sessionId || !this.plugin.notes) return;
    try {
      if (!this.noteFile) {
        await this.createNote();
        if (!this.noteFile) return;
      } else if (this.noteSaveTimer) {
        window.clearTimeout(this.noteSaveTimer);
        this.noteSaveTimer = null;
        await this.saveNoteNow();
      }
      const next = mutate(parseFrontmatterTags(this.noteFrontmatter));
      const frontmatter = upsertFrontmatterTags(this.noteFrontmatter, next);
      const body = this.noteArea ? this.noteArea.value : this.noteBody;
      await this.app.vault.modify(this.noteFile, `---\n${frontmatter}\n---\n${body}`);
      this.noteFrontmatter = frontmatter;
      this.noteBody = body;
      this.noteSavePending = false;
      if (this.noteStatusEl) this.noteStatusEl.setText("Saved");
      this.renderNoteTagsRow();
    } catch (error) {
      new Notice(`Could not update tags: ${error.message}`);
    }
  }

  // Resolves the session's note from the frontmatter index. A file whose
  // `session:` frontmatter was removed is no longer attached — treated as
  // missing rather than silently re-attached.
  async loadNote() {
    if (!this.sessionId || this.unsubscribed) return;
    const seq = ++this.noteSeq;
    let file = null;
    let frontmatter = null;
    let body = "";
    const indexed = this.plugin.notes ? this.plugin.notes.find(this.sessionId) : null;
    if (indexed) {
      try {
        const text = await this.app.vault.read(indexed);
        const split = splitNoteFrontmatter(text);
        if (split) {
          file = indexed;
          frontmatter = split.frontmatter;
          body = split.body;
        }
      } catch {
        // Unreadable note behaves like a missing one; next open retries.
      }
    }
    if (seq !== this.noteSeq || this.unsubscribed) return;
    this.noteFile = file;
    this.noteFrontmatter = frontmatter;
    this.noteBody = body;
    this.noteLoadedFor = this.sessionId;
    this.renderNotes();
  }

  async createNote() {
    if (!this.sessionId || !this.plugin.notes) return;
    try {
      await this.plugin.notes.ensureNote(this.sessionId, {
        title: this.session?.title || this.titleEl?.getText() || "",
        connectorName: this.connector?.name || "",
      });
      this.noteLoadedFor = null;
      await this.loadNote();
      this.noteArea?.focus();
    } catch (error) {
      new Notice(`Could not create note: ${error.message}`);
    }
  }

  scheduleNoteSave() {
    this.noteSavePending = true;
    if (this.noteStatusEl) this.noteStatusEl.setText("Edited…");
    if (this.noteSaveTimer) window.clearTimeout(this.noteSaveTimer);
    this.noteSaveTimer = window.setTimeout(() => {
      this.noteSaveTimer = null;
      this.saveNoteNow().catch(() => {});
    }, NOTES_SAVE_DEBOUNCE_MS);
  }

  // Rewrites the file with the ORIGINAL frontmatter block (user-added
  // properties survive) and the edited body.
  async saveNoteNow() {
    if (!this.noteFile || !this.noteArea || !this.noteSavePending || !this.noteFrontmatter) return;
    const content = `---\n${this.noteFrontmatter}\n---\n${this.noteArea.value}`;
    if (this.noteStatusEl) this.noteStatusEl.setText("Saving…");
    try {
      await this.app.vault.modify(this.noteFile, content);
      this.noteSavePending = false;
      this.noteBody = this.noteArea.value;
      if (this.noteStatusEl) this.noteStatusEl.setText("Saved");
    } catch (error) {
      if (this.noteStatusEl) this.noteStatusEl.setText(`Save failed: ${error.message}`);
    }
  }

  // External edits (editor, another pane) sync into an open panel — but
  // never clobber typing or a pending autosave of our own.
  syncNoteFromOutside(file) {
    if (!this.notesOpen || this.unsubscribed) return;
    if (this.noteSavePending || document.activeElement === this.noteArea) return;
    if (file !== this.noteFile) return;
    this.loadNote().catch(() => {});
  }

  // Called by the plugin after the notes index is (re)built — a panel that
  // rendered before the index was warm must not sit on a false "no note".
  refreshNoteBinding() {
    if (!this.unsubscribed && this.notesOpen && !this.noteFile && !this.noteSavePending) {
      this.loadNote().catch(() => {});
    }
  }

  async openNoteInEditor() {
    if (!this.noteFile) return;
    const leaf = this.app.workspace.getLeaf("split");
    await leaf.openFile(this.noteFile);
  }

  async loadInitial() {
    const seq = ++this.loadSeq;
    try {
      const [session, messagesResponse] = await Promise.all([
        this.driver.getSession(this.sessionId),
        // Newest page first: order=desc guarantees the latest messages are
        // included even in long sessions (order=asc&limit returns the
        // OLDEST page — sessions over the limit lose their tail).
        this.driver.listMessages(this.sessionId, { limit: DEFAULT_MESSAGE_PAGE, order: "desc" }),
      ]);
      if (this.unsubscribed || seq !== this.loadSeq) return;
      this.setOffline(false);
      this.session = session;
      this.resetMessages();
      const listed = [...(messagesResponse?.data || [])];
      this.appendMessages([...listed].reverse(), messagesResponse?.cursor?.next || null);
      // Pending-inbox hydration (spec/010) needs the listing to tell
      // delivered ids from cancelled ones.
      this.refreshInbox(new Set(listed.map((message) => message.id))).catch(() => {});
      // If the session is already running (view opened mid-stream), adopt it.
      const live = this.driver.getLiveState(this.sessionId);
      const running = live?.status === "running" || live?.status === "waiting";
      // Its steps arrived with the listing, not as step events.
      if (running) this.adoptLiveRun();
      this.setBusy(running);
      this.renderHeader();
      this.renderBadge();
      this.lastLoadedAt = Date.now();
      this.loadModels().catch(() => {});
      this.loadAgents().catch(() => {});
      this.loadCommands().catch(() => {});
      this.refreshPendingPermission().catch(() => {});
      this.refreshPendingQuestion().catch(() => {});
      this.refreshPendingDescendants().catch(() => {});
    } catch (error) {
      if (this.unsubscribed || seq !== this.loadSeq) return;
      this.setOffline(true, error.message);
      await this.loadFromDb();
    }
  }

  // ----- model selector ------------------------------------------------------

  modelRefKey(ref) {
    return ref ? `${ref.providerID}/${ref.id}${ref.variant ? `·${ref.variant}` : ""}` : "";
  }

  selectedModelRef() {
    if (!this.modelSelect?.value) return null;
    try {
      const ref = JSON.parse(this.modelSelect.value);
      return ref?.id && ref?.providerID ? ref : null;
    } catch {
      return null;
    }
  }

  // Populates the model dropdown: a Default entry resolved in the OpenCode
  // TUI's order (config model → last-used model with its persisted variant →
  // the server's location-aware default; see resolveDefaultModelRef), then
  // every available model grouped by provider, variants expanded inline.
  async loadModels() {
    if (!this.modelSelect || !this.driverCapabilities().models) return;
    const directory = this.session?.location?.directory || this.draftDirectory;
    let models = [];
    let defaultRef = null;
    try {
      // The list feeds both the options and the default's availability
      // check, so it is requested once and shared.
      const listPromise = this.driver.client.models(directory);
      const [listResponse, resolvedDefault] = await Promise.all([
        listPromise,
        this.plugin.resolveDefaultModel(directory, this.driver, listPromise),
      ]);
      models = Array.isArray(listResponse?.data) ? listResponse.data : [];
      defaultRef = resolvedDefault;
    } catch {
      this.modelSelect.style.display = "none";
      return;
    }
    if (this.unsubscribed) return;
    // Kept for the context-usage header: model entries carry limit.context.
    this.models = models;
    this.renderHeader();
    const select = this.modelSelect;
    select.empty();

    const defaultOption = select.createEl("option", {
      value: defaultRef ? JSON.stringify(defaultRef) : "",
      text: defaultRef
        ? `Default — ${defaultRef.id}${defaultRef.variant ? ` (${defaultRef.variant})` : ""}`
        : "Default",
    });
    defaultOption.dataset.isDefault = "1";

    const byProvider = new Map();
    for (const model of models) {
      if (!model?.id || !model?.providerID) continue;
      // Only chat models can run a session (upstream: "an unset type means
      // chat"); image/decision models — in the catalog by default since
      // image_generate ships enabled — stay out of the picker (spec/012 §4).
      if (model.type && model.type.toLowerCase() !== "chat") continue;
      if (!byProvider.has(model.providerID)) byProvider.set(model.providerID, []);
      byProvider.get(model.providerID).push(model);
    }
    for (const [providerID, providerModels] of [...byProvider.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const group = select.createEl("optgroup", { attr: { label: providerID } });
      for (const model of providerModels) {
        const base = { id: model.id, providerID };
        group.createEl("option", {
          value: JSON.stringify(base),
          text: model.name || model.id,
        });
        for (const variant of model.variants || []) {
          if (!variant?.id) continue;
          group.createEl("option", {
            value: JSON.stringify({ ...base, variant: variant.id }),
            text: `${model.name || model.id} · ${variant.id}`,
          });
        }
      }
    }

    // Reflect the session's current model (existing sessions), else keep the
    // Default entry selected so drafts visibly match OpenCode's default.
    const current = this.session?.model
      ? { id: this.session.model.id, providerID: this.session.model.providerID, ...(this.session.model.variant ? { variant: this.session.model.variant } : {}) }
      : null;
    if (current) this.selectModelRef(current, null);
    else select.value = defaultOption.value;
    // Snippet model (spec/007) is the draft default — the user can still
    // pick another before the first message.
    if (!current && this.snippetConfig) {
      const ref = normalizeModelRef(this.snippetConfig.ephemeral.model);
      if (ref) this.selectModelRef(ref, null);
    }
    // A carried pick (spec/020 — a dialogue handoff or a navigation step
    // coming back) outranks both: it is what the user chose.
    if (this.prefill?.model) {
      this.selectModelRef(this.prefill.model, null);
      this.prefill.model = "";
    }
    select.style.display = "";
  }

  selectModelRef(ref, fallbackValue) {
    const select = this.modelSelect;
    if (!select || !ref) {
      if (select && fallbackValue !== null) select.value = fallbackValue;
      return;
    }
    const exact = this.modelRefKey(ref);
    const base = `${ref.providerID}/${ref.id}`;
    let match = null;
    let baseMatch = null;
    for (const option of select.options) {
      if (!option.value) continue;
      try {
        const parsed = JSON.parse(option.value);
        const key = this.modelRefKey(parsed);
        if (key === exact) match = option;
        if (key === base) baseMatch = baseMatch || option;
      } catch {
        // skip
      }
    }
    if (match) select.value = match.value;
    else if (baseMatch) select.value = baseMatch.value;
    else {
      const injected = select.createEl("option", {
        value: JSON.stringify(ref),
        text: `${ref.id}${ref.variant ? ` (${ref.variant})` : ""}`,
      });
      select.value = injected.value;
    }
  }

  async onModelChange() {
    if (this.isDraft()) return; // stored in the select; applied at creation
    const ref = this.selectedModelRef();
    if (!ref || !this.sessionId) return;
    const current = this.session?.model;
    if (
      current &&
      current.id === ref.id &&
      current.providerID === ref.providerID &&
      (current.variant || null) === (ref.variant || null)
    ) {
      return;
    }
    try {
      await this.driver.client.setSessionModel(this.sessionId, ref);
      this.session = { ...this.session, model: ref };
      this.renderHeader();
      new Notice(`Model switched to ${ref.id}${ref.variant ? ` (${ref.variant})` : ""}`);
    } catch (error) {
      new Notice(`Could not switch model: ${error.message}`);
      this.selectModelRef(current || null, null);
    }
  }

  // ----- agent selector ------------------------------------------------------

  selectedAgentId() {
    const value = this.agentSelect?.value || "";
    // The empty value is the Default entry — it lets the server resolve its
    // own default agent (default_agent config → build), like OpenCode itself.
    return value || null;
  }

  // Populates the agent dropdown: a Default entry resolved by the server at
  // prompt time, then every chatty agent for this location. Hidden and
  // subagent-only entries are skipped — they are internal machinery
  // (compaction/title/summary) or invoked via the task tool, not runnable as
  // the session agent.
  async loadAgents() {
    if (!this.agentSelect || !this.driverCapabilities().agents) return;
    const directory = this.session?.location?.directory || this.draftDirectory;
    let agents = [];
    try {
      const response = await this.driver.client.agents(directory);
      agents = Array.isArray(response?.data) ? response.data : [];
    } catch {
      this.agentSelect.style.display = "none";
      return;
    }
    if (this.unsubscribed) return;
    const select = this.agentSelect;
    select.empty();

    const defaultOption = select.createEl("option", { value: "", text: "Default agent" });
    defaultOption.dataset.isDefault = "1";

    for (const agent of agents) {
      if (!agent?.id || agent.hidden || agent.mode === "subagent") continue;
      const option = select.createEl("option", {
        value: agent.id,
        text: agent.name || agent.id,
      });
      if (agent.description) option.title = agent.description;
    }

    // Reflect the session's current agent (existing sessions), else keep the
    // Default entry selected so drafts match the server's default agent.
    const current = this.session?.agent || "";
    if (current) this.selectAgentId(current);
    else select.value = defaultOption.value;
    // Snippet agent (spec/007) is the draft default; selectAgentId injects
    // the option when the location does not list it yet.
    if (!current && this.snippetConfig?.ephemeral?.agent) {
      this.selectAgentId(String(this.snippetConfig.ephemeral.agent));
    }
    // A carried pick (spec/020) outranks the snippet default.
    if (this.prefill?.agent) {
      this.selectAgentId(String(this.prefill.agent));
      this.prefill.agent = "";
    }
    select.style.display = "";
  }

  selectAgentId(agentId) {
    const select = this.agentSelect;
    if (!select || !agentId) return;
    let match = null;
    for (const option of select.options) {
      if (option.value === agentId) {
        match = option;
        break;
      }
    }
    if (!match) {
      // Agent no longer registered (config changed) — keep it selectable.
      match = select.createEl("option", { value: agentId, text: agentId });
    }
    select.value = match.value;
  }

  async onAgentChange() {
    if (this.isDraft()) return; // stored in the select; applied at creation
    const agentId = this.selectedAgentId();
    if (!agentId || !this.sessionId) return;
    if (this.session?.agent === agentId) return;
    const label = this.agentSelect.selectedOptions[0]?.textContent || agentId;
    try {
      await this.driver.client.setSessionAgent(this.sessionId, agentId);
    } catch (error) {
      new Notice(`Could not switch agent: ${error.message}`);
      this.selectAgentId(this.session?.agent || "");
      return;
    }
    this.session = { ...this.session, agent: agentId };
    this.renderHeader();
    new Notice(`Agent switched to ${label}`);
    // Agents carry their own default model; the server may have swapped it
    // — re-sync the session so the model selector stays truthful.
    try {
      const session = await this.driver.getSession(this.sessionId);
      if (!this.unsubscribed && session) {
        this.session = session;
        this.renderHeader();
        if (session.model) this.selectModelRef(session.model, null);
      }
    } catch {
      // switching worked; the resync is best-effort
    }
  }

  // ----- session environment popup (spec/009) ---------------------------------

  showEnvironment() {
    if (!this.driver?.client) return;
    new SessionEnvironmentModal(
      this.app,
      this.driver.client,
      this.session?.location?.directory || this.draftDirectory || null,
      this.driver,
    ).open();
  }

  // Header ⋮ menu: chat actions (Copy ID, Refresh) plus the shared
  // working-directory section. Drafts have no id yet — those entries stay
  // disabled until the first message creates the session.
  showHeaderMenu(event) {
    const menu = new Menu();
    const draft = this.isDraft();
    const client = this.driver?.client;
    const canUpdate = !draft && !!this.sessionId && typeof client?.updateSession === "function";
    menu.addItem((item) =>
      item
        .setTitle("Copy ID")
        .setIcon("copy")
        .setDisabled(draft || !this.sessionId)
        .onClick(() => copyTextToClipboard(this.sessionId, "Copied session ID")),
    );
    menu.addItem((item) =>
      item
        .setTitle("Rename…")
        .setIcon("pencil")
        .setDisabled(!canUpdate)
        .onClick(() => this.promptRename()),
    );
    const archived = !!this.session?.time?.archived;
    menu.addItem((item) =>
      item
        .setTitle(archived ? "Unarchive" : "Archive")
        .setIcon(archived ? "archive-restore" : "archive")
        .setDisabled(!canUpdate)
        // Re-read at click time — the state may flip while the menu is open.
        .onClick(() => this.setSessionArchived(!this.session?.time?.archived, client)),
    );
    menu.addItem((item) =>
      item
        .setTitle("Refresh")
        .setIcon("rotate-cw")
        .setDisabled(draft)
        .onClick(() => this.refresh(true)),
    );
    appendDirectoryMenuItems(menu, this.session?.location?.directory || this.draftDirectory || "");
    menu.showAtMouseEvent(event);
  }

  // Rename via PATCH /api/session/:id (spec/012 §3). An empty title asks
  // the server to regenerate one; the header follows the session.renamed
  // event, with a local fallback while offline.
  promptRename() {
    const client = this.driver?.client;
    if (!this.sessionId || typeof client?.updateSession !== "function") return;
    const modal = new Modal(this.app);
    modal.titleEl.setText("Rename session");
    modal.contentEl.addClass("vibed-rename-modal");
    const input = modal.contentEl.createEl("input", {
      type: "text",
      cls: "oc-id-input",
      attr: { placeholder: "New title — empty regenerates it", spellcheck: "false" },
    });
    input.value = this.session?.title || "";
    let submitting = false;
    const submit = async () => {
      if (submitting) return;
      submitting = true;
      const title = input.value.trim();
      try {
        // Empty title asks the server to regenerate (verified upstream:
        // falsy title → title.generate → session.renamed).
        await client.updateSession(this.sessionId, { title });
        if (this.session) this.session.title = title || this.session.title;
        this.renderHeader();
        new Notice(title ? "Session renamed" : "Title regeneration requested");
      } catch (error) {
        new Notice(`Rename failed: ${error.message}`);
      } finally {
        modal.close();
      }
    };
    input.addEventListener("keydown", (keydownEvent) => {
      if (keydownEvent.key === "Enter" && !keydownEvent.shiftKey && !keydownEvent.isComposing) {
        keydownEvent.preventDefault();
        submit();
      }
    });
    modal.contentEl.createEl("button", { cls: "mod-cta", text: "Rename" }).addEventListener("click", submit);
    modal.onOpen = () => input.focus();
    modal.open();
  }

  async setSessionArchived(archived, client = this.driver?.client) {
    if (!this.sessionId || typeof client?.updateSession !== "function") return;
    try {
      await client.updateSession(this.sessionId, { archived });
      if (this.session) {
        this.session.time = { ...(this.session.time || {}) };
        if (archived) this.session.time.archived = Date.now();
        else delete this.session.time.archived;
      }
      this.renderHeader();
      this.renderBadge();
      new Notice(
        archived
          ? "Session archived — hidden from dashboards (archived: true shows it)"
          : "Session unarchived",
      );
    } catch (error) {
      new Notice(`${archived ? "Archive" : "Unarchive"} failed: ${error.message}`);
    }
  }

  // Manual + automatic refresh entry points (⋮ menu, tab focus,
  // stream reconnect, layout-ready). Full reload when idle; non-destructive
  // upsert when streaming so live deltas are not clobbered.
  async refresh(manual = false) {
    if (!this.sessionId || !this.driver || this.refreshing || this.unsubscribed) return;
    if (this.isDraft()) return;
    if (this.busy && !manual) {
      await this.reconcileNow();
      return;
    }
    this.refreshing = true;
    if (this.moreButton) {
      this.moreButton.disabled = true;
      this.moreButton.addClass("oc-busy");
    }
    try {
      await this.loadInitial();
    } finally {
      this.refreshing = false;
      if (this.moreButton) {
        this.moreButton.disabled = false;
        this.moreButton.removeClass("oc-busy");
      }
    }
  }

  // Called when the leaf becomes active (page load / tab switch back).
  // Skips fresh views and live streams; reloads stale (>30s) or offline views.
  async onBecameActive() {
    await this.refreshIfStale();
  }

  async refreshIfStale(options = {}) {
    const { force = false } = options;
    if (!this.sessionId || this.refreshing || this.unsubscribed || this.isDraft()) return;
    if (this.busy && !force) return;
    const staleMs = Date.now() - (this.lastLoadedAt || 0);
    if (!force && !this.offline && this.lastLoadedAt && staleMs < 30000) return;
    await this.refresh(force);
  }

  // Stream was lost and recovered: SSE deltas in the gap are gone for good,
  // so reconcile against the server immediately.
  async refreshAfterReconnect() {
    if (!this.sessionId || this.unsubscribed || this.isDraft()) return;
    if (this.busy) await this.reconcileNow();
    else await this.refresh(false);
  }

  // Offline fallback: session row + messages straight from SQLite
  // (OpenCode v2 connectors only; file backends surface the load error).
  async loadFromDb() {
    if (typeof this.driver?.loadMessagesFromDb !== "function") {
      this.metaEl.setText("Could not load session — this connector has no offline fallback.");
      return;
    }
    try {
      const row = await this.driver.loadSessionFromDb(this.sessionId);
      if (row) {
        this.session = {
          id: row.id,
          parentID: row.parent_id || null,
          title: row.title,
          agent: row.agent || "",
          model: row.model || null,
          cost: row.cost,
          tokens: {
            input: row.tokens_input,
            output: row.tokens_output,
            reasoning: row.tokens_reasoning,
          },
          time: {
            created: row.time_created,
            updated: row.time_updated,
            busy: row.time_busy ?? undefined,
            idle: row.time_idle ?? undefined,
            archived: row.time_archived ?? undefined,
          },
          location: { directory: row.directory },
        };
      }
      const messages = await this.driver.loadMessagesFromDb(this.sessionId);
      if (this.unsubscribed) return;
      this.resetMessages();
      this.appendMessages(messages, null);
      this.renderHeader();
      this.renderBadge();
    } catch (error) {
      this.metaEl.setText(`Could not load session: ${error.message}`);
    }
  }

  resetMessages() {
    this.teardownMcpApps(this.chatEl, "history reloaded");
    this.chatEl.findAll(".oc-msg").forEach((el) => el.remove());
    this.messages.clear();
    this.order = [];
    // The listing decides afresh which turn is running (loadInitial).
    this.liveStepIds.clear();
    this.cursorOlder = null;
    this.olderButton.style.display = "none";
    // Replaced history is not "new" — a full reload must not light the
    // jump button's unread badge (spec/009).
    this.awayUnread = 0;
    this.updateJumpButton();
  }

  // `cursorOlder` continues pagination toward older messages (cursor-only
  // requests; with order=desc the "next" cursor pages older).
  appendMessages(list, cursorOlder) {
    for (const message of list || []) {
      this.upsertMessage(message);
    }
    if (cursorOlder !== null && cursorOlder !== undefined) {
      this.cursorOlder = cursorOlder;
    }
    this.olderButton.style.display = this.cursorOlder ? "" : "none";
    this.recomputeContextUsage();
  }

  // Creates or updates a message element. Returns the message record.
  upsertMessage(message) {
    if (!message || !message.id) return null;
    // "idle" rows are internal run-lifecycle markers (carrying an outcome),
    // not conversation content — released servers include them in listings.
    if (message.type === "idle") return null;
    let record = this.messages.get(message.id);
    const json = JSON.stringify(this.stableMessage(message));
    if (record) {
      if (record.json !== json) {
        record.json = json;
        record.msg = message;
        this.renderMessageBody(record);
      }
      return record;
    }
    const el = this.chatEl.createDiv({ cls: "oc-msg", attr: { "data-id": message.id } });
    // column-reverse chat: the FIRST DOM child is the visual bottom, so
    // inserting before the current first child attaches new messages at the
    // end of the conversation (the "Load older" button stays last = top).
    this.chatEl.insertBefore(el, this.chatEl.firstElementChild);
    record = { el, msg: message, json, parts: new Map(), streaming: false };
    this.messages.set(message.id, record);
    this.order.push(message.id);
    // A step the listing delivers mid-turn (its start event was missed)
    // belongs to the running turn as much as an announced one (spec/021).
    if (message.type === "assistant" && this.busy) this.liveStepIds.add(message.id);
    // Arrived while the user is scrolled away (spec/009): bump the
    // jump button's badge instead of yanking the viewport — streaming
    // growth stays pinned to the bottom only when the user is there.
    // (Older pages bypass this via renderOlderMessageEl; full reloads
    // reset the counter in resetMessages.)
    if (!this.chatAtBottom()) {
      this.awayUnread += 1;
      this.updateJumpButton();
    }
    this.renderMessageBody(record);
    return record;
  }

  stableMessage(message) {
    // `tokens` participates in the diff: a listing that only adds the final
    // usage must still refresh the record (the context-usage header reads it).
    const { id, type, time, text, agent, model, content, error, finish, tokens } = message;
    return { id, type, time, text, agent, model, content, error, finish, tokens };
  }

  // ----- pending inbox (spec/010) ---------------------------------------------

  // Tracks a live-arriving inbox item and (re)renders its bubble with the
  // pending chrome. upsertMessage diffs payloads only, so the record is
  // always re-rendered explicitly — a pending-state change never changes
  // the payload JSON.
  trackInboxItem(item) {
    this.inbox.set(item.id, item);
    const record = this.upsertMessage(inboxMessageFrom(item));
    if (record) this.renderMessageBody(record);
    this.updateComposer();
  }

  // Drops a message record + element. Used for cancelled inbox items —
  // the id never became a real message, so nothing may stay on screen.
  removeMessage(id) {
    const record = this.messages.get(id);
    if (!record) return;
    this.teardownMcpApps(record.el, "message removed");
    record.el.remove();
    this.messages.delete(id);
    const index = this.order.indexOf(id);
    if (index >= 0) this.order.splice(index, 1);
    // A prompt that leaves changes where a response ends (spec/021).
    this.scheduleCopySync();
  }

  // Rehydrates pending state from GET /api/session/:id/inbox. `listedIds`
  // are the ids present in the freshest message listing: an id that left
  // the server inbox and IS listed was delivered (strip chrome, keep the
  // bubble); absent from both, it was cancelled (drop the bubble). This
  // heals missed SSE events after reconnects. Servers without the endpoint
  // (404/405) fall back to legacy rendering: no chrome, no actions.
  async refreshInbox(listedIds = null) {
    if (!this.sessionId || !this.driver || this.isDraft()) return;
    if (typeof this.driver.client?.inboxList !== "function") return;
    let response;
    try {
      response = await this.driver.client.inboxList(this.sessionId);
    } catch (error) {
      if (/^40[45]/.test(String(error.message)) && this.inboxSupported !== false) {
        this.inboxSupported = false;
        this.inbox.clear();
        for (const record of this.messages.values()) this.renderMessageBody(record);
        this.updateComposer();
      }
      return;
    }
    if (this.unsubscribed) return;
    this.inboxSupported = true;
    const next = new Map();
    for (const raw of response?.data || []) {
      const item = normalizeInboxItem(raw);
      if (item) next.set(item.id, item);
    }
    for (const item of next.values()) {
      this.inbox.set(item.id, item);
      const record = this.upsertMessage(inboxMessageFrom(item));
      if (record) this.renderMessageBody(record);
    }
    for (const id of [...this.inbox.keys()]) {
      if (next.has(id)) continue;
      this.inbox.delete(id);
      if (listedIds && !listedIds.has(id)) {
        // Absent from the server inbox AND the message listing: cancelled —
        // the id never became a message, so drop the bubble.
        this.removeMessage(id);
      } else {
        // Delivered (it is listed) or unknown (no listing to consult):
        // strip the chrome, keep the bubble — deleting a delivered message
        // would lose content until the next full refresh.
        const record = this.messages.get(id);
        if (record) this.renderMessageBody(record);
      }
    }
    this.updateComposer();
  }

  // Cancel (DELETE) a pending item. `recall` additionally puts a user
  // prompt's text back into the composer — the TUI's ctrl+u "undo".
  async cancelInboxItem(inboxId, options = {}) {
    if (!this.sessionId || !this.driver) return;
    const pending = this.inbox.get(inboxId);
    try {
      await this.driver.client.inboxCancel(this.sessionId, inboxId);
    } catch (error) {
      new Notice(`Cancel failed: ${error.message}`);
      return;
    }
    if (options.recall && pending?.type === "user" && pending.text && this.inputEl && !this.readOnly) {
      const current = this.inputEl.value.trim();
      this.inputEl.value = current ? `${current}\n${pending.text}` : pending.text;
      this.autoGrow();
      this.updateCommandMenu();
      this.updateComposer();
      this.inputEl.focus();
    }
    // Removal itself rides the session.inbox.cancelled event; a missed
    // event is healed by the next refreshInbox.
  }

  // Flips steer ⇄ queue (PATCH). The optimistic local flip keeps the row
  // responsive; session.inbox.delivery.changed confirms or corrects it.
  async toggleInboxDelivery(inboxId) {
    const pending = this.inbox.get(inboxId);
    if (!pending || !this.sessionId || !this.driver) return;
    const next = pending.delivery === "queue" ? "steer" : "queue";
    pending.delivery = next;
    const record = this.messages.get(inboxId);
    if (record) this.renderMessageBody(record);
    try {
      await this.driver.client.inboxUpdate(this.sessionId, inboxId, next);
    } catch (error) {
      pending.delivery = next === "queue" ? "steer" : "queue";
      if (record) this.renderMessageBody(record);
      new Notice(`Could not change delivery: ${error.message}`);
    }
  }

  renderMessageBody(record) {
    const { el, msg } = record;
    // A rebuild takes the copy row with it; where the response buttons go
    // is settled once this batch of renders is done (spec/021).
    record.copyRow = null;
    record.copyRun = null;
    this.scheduleCopySync();
    // A message showing a live MCP App is updated in place: its frame must
    // not leave the document, or the view reloads (spec/019 §E).
    if (msg.type === "assistant" && this.patchAssistantBody(record)) return;
    this.teardownMcpApps(el, "message re-rendered");
    el.empty();
    el.className = `oc-msg oc-msg-${msg.type || "system"}`;
    if (msg.type === "user") {
      const pending = this.pendingInbox(msg.id);
      const bubble = el.createDiv({
        cls: `oc-bubble oc-bubble-user${pending ? " is-pending" : ""}`,
      });
      bubble.setText(String(msg.text ?? ""));
      this.renderAttachments(bubble, msg);
      if (pending) this.renderInboxRow(el, pending);
      if (copyableMessageText(record).trim()) this.renderCopyButton(record);
      return;
    }
    if (msg.type === "assistant") {
      this.renderAssistantHeader(el, msg, null);
      const body = el.createDiv({ cls: "oc-msg-body" });
      const content = Array.isArray(msg.content) ? msg.content : [];
      record.parts.clear();
      content.forEach((item, index) => {
        const rendered = this.renderContentItem(body, item, index);
        if (rendered) record.parts.set(rendered.key, rendered.part);
      });
      if (!content.length) {
        record.emptyEl = body.createDiv({ cls: "oc-msg-pending", text: "…" });
      } else {
        record.emptyEl = null;
      }
      return;
    }
    // system / synthetic / compaction / agent-switched / model-switched / …
    const note = el.createDiv({ cls: "oc-note" });
    const pending = this.pendingInbox(msg.id);
    if (pending) note.addClass("is-pending");
    const label = String(msg.type || "system").replaceAll("-", " ");
    note.createSpan({ cls: "oc-note-kind", text: label });
    if (msg.text) note.createSpan({ text: ` — ${msg.text}` });
    if (pending) this.renderInboxRow(el, pending);
  }

  // Pending-inbox access for rendering (spec/010): chrome is suppressed on
  // servers without the inbox API so their bubbles render legacy-style.
  pendingInbox(id) {
    if (this.inboxSupported === false) return null;
    return this.inbox.get(id) || null;
  }

  // Status + action row under a pending bubble/note: delivery mode, and the
  // controls the inbox API allows — flip steer/queue, recall into the
  // composer, cancel.
  renderInboxRow(container, pending) {
    const row = container.createDiv({ cls: "oc-inbox-row" });
    const status = row.createSpan({ cls: "oc-inbox-status" });
    status.createSpan({ cls: "oc-inbox-dot" });
    status.createSpan({
      text:
        pending.delivery === "queue"
          ? "Queued — runs when the session is idle"
          : "Sent — picks up at the next step boundary",
    });
    if (this.inboxSupported === false) return;
    const actions = row.createDiv({ cls: "oc-inbox-actions" });
    const toggle = actions.createEl("button", {
      cls: "oc-inbox-button",
      text: pending.delivery === "queue" ? "Steer now" : "Move to queue",
      attr: {
        title:
          pending.delivery === "queue"
            ? "Deliver at the next step boundary, even mid-turn"
            : "Hold until the current turn finishes",
      },
    });
    toggle.addEventListener("click", () => this.toggleInboxDelivery(pending.id));
    if (pending.type === "user") {
      const recall = actions.createEl("button", {
        cls: "oc-inbox-button",
        text: "Recall",
        attr: { title: "Cancel and put the text back in the composer" },
      });
      recall.addEventListener("click", () => this.cancelInboxItem(pending.id, { recall: true }));
    }
    const cancel = actions.createEl("button", {
      cls: "oc-inbox-button oc-inbox-cancel",
      text: "Cancel",
      attr: { title: "Cancel this message before the session processes it" },
    });
    cancel.addEventListener("click", () => this.cancelInboxItem(pending.id));
  }

  renderAttachments(container, msg) {
    const chips = [...(msg.files || []), ...(msg.agents || []), ...(msg.skills || [])];
    if (!chips.length) return;
    const wrap = container.createDiv({ cls: "oc-attachments" });
    for (const chip of chips) {
      wrap.createSpan({ cls: "oc-chip", text: chip.name || chip.id || "attachment" });
    }
  }

  // ----- copy buttons (spec/021) ---------------------------------------------
  //
  // A prompt's button sits under its bubble whenever the prompt has text.
  // An answer's is one per response — the run of assistant messages since
  // the previous prompt (a turn writes one message per step) — under the
  // last of them, and only once the response has finished.

  // The action row with the one icon button; visibility is the caller's.
  renderCopyButton(record) {
    const row = record.el.createDiv({ cls: "oc-msg-actions" });
    const button = row.createEl("button", {
      cls: "oc-msg-copy",
      attr: { "aria-label": "Copy message", title: "Copy" },
    });
    setIcon(button, "copy");
    button.addEventListener("click", () => this.copyMessage(record, button));
    record.copyRow = row;
    return row;
  }

  // One button per response, at its end, once it has finished. Only the
  // last message of a run carries it; a run is still being written while
  // it holds a message of the running turn (`liveStepIds`), and a run
  // without text has nothing to copy. Coalesced into a microtask — a
  // reconcile re-renders many messages in one tick — which lands before
  // the paint, so a rebuilt row never blinks.
  scheduleCopySync() {
    if (this.copySyncQueued) return;
    this.copySyncQueued = true;
    queueMicrotask(() => {
      this.copySyncQueued = false;
      if (!this.unsubscribed) this.syncCopyControls();
    });
  }

  syncCopyControls() {
    let run = [];
    let live = false;
    const settle = () => {
      const tail = run[run.length - 1];
      if (tail) {
        // A step appended after a run's old tail takes the button over.
        for (const record of run.slice(0, -1)) {
          if (record.copyRow) record.copyRow.style.display = "none";
        }
        const show = !live && responseHasText(run);
        const row = show ? tail.copyRow || this.renderCopyButton(tail) : tail.copyRow;
        tail.copyRun = run;
        if (row) row.style.display = show ? "" : "none";
      }
      run = [];
      live = false;
    };
    for (const id of this.order) {
      const record = this.messages.get(id);
      if (record?.msg?.type !== "assistant") {
        settle();
        continue;
      }
      run.push(record);
      if (this.liveStepIds.has(id)) live = true;
    }
    settle();
  }

  // The session was found running with its steps already on screen (view
  // opened mid-stream): the last response is the turn in progress.
  adoptLiveRun() {
    for (let i = this.order.length - 1; i >= 0; i--) {
      if (this.messages.get(this.order[i])?.msg?.type !== "assistant") break;
      this.liveStepIds.add(this.order[i]);
    }
  }

  copyMessage(record, button) {
    const text =
      record.msg.type === "user"
        ? copyableMessageText(record)
        : copyableResponseText(record.copyRun || [record]);
    if (!text.trim()) return;
    navigator.clipboard
      .writeText(text)
      .then(() => this.flashCopied(button))
      .catch(() => new Notice("Copy failed"));
  }

  // Copy feedback: the icon flips to a check for a moment — the usual chat
  // acknowledgement, nothing to dismiss.
  flashCopied(button) {
    const draw = (icon, label, title) => {
      button.empty();
      setIcon(button, icon);
      button.setAttribute("aria-label", label);
      button.setAttribute("title", title);
    };
    window.clearTimeout(button.copiedTimer);
    button.addClass("is-copied");
    draw("check", "Copied", "Copied");
    button.copiedTimer = window.setTimeout(() => {
      button.removeClass("is-copied");
      draw("copy", "Copy message", "Copy");
    }, 1500);
  }

  // The meta line and the error note above an assistant message's body.
  // With `before`, both are inserted ahead of that element — the in-place
  // patch keeps the body where it is.
  renderAssistantHeader(el, msg, before) {
    const place = (node) => (before ? el.insertBefore(node, before) : node);
    const meta = place(el.createDiv({ cls: "oc-msg-meta" }));
    const metaParts = [msg.agent || "assistant"];
    if (msg.model) metaParts.push(modelLabel(msg.model));
    const timeLabel = formatTime(msg.time?.created || msg.time?.streamed);
    if (timeLabel) metaParts.push(timeLabel);
    meta.setText(metaParts.join(" · "));
    if (msg.error) {
      place(
        el.createDiv({
          cls: "oc-msg-error",
          text: `Error: ${msg.error.message || msg.error.type || "unknown"}`,
        }),
      );
    }
  }

  // An assistant message that shows a live MCP App is patched in place
  // rather than rebuilt (spec/019 §E): an iframe that leaves the document
  // reloads, and the rebuild after each turn would reset the very view the
  // user may be working in. The parts already on screen are matched by
  // position with the items that render; each stays when it is unchanged
  // or hosts the same views as before (`mcpAppPartKept`), and is replaced
  // in place otherwise. Returns false when there is nothing to preserve —
  // the caller then renders from scratch.
  patchAssistantBody(record) {
    const { el, msg } = record;
    const body = el.querySelector(":scope > .oc-msg-body");
    if (!body || !hasLiveMcpApps(body)) return false;
    for (const child of [...el.children]) {
      if (child !== body) child.remove();
    }
    el.className = `oc-msg oc-msg-${msg.type || "system"}`;
    this.renderAssistantHeader(el, msg, body);
    const content = Array.isArray(msg.content) ? msg.content : [];
    const rendered = [];
    content.forEach((item, index) => {
      if (isRenderablePart(item)) rendered.push({ item, index });
    });
    const existing = [...body.children];
    const byElement = new Map();
    for (const part of record.parts.values()) byElement.set(part.details || part.el, part);
    const parts = new Map();
    rendered.forEach(({ item, index }, position) => {
      const key = contentPartKey(item, index);
      const child = existing[position];
      const part = child ? byElement.get(child) : undefined;
      if (part && mcpAppPartKept(part, item)) {
        // Keep the element (and any view frame in it) exactly where it is;
        // in-flight events may still look the part up by its old key.
        for (const [oldKey, oldPart] of record.parts) {
          if (oldPart === part) parts.set(oldKey, oldPart);
        }
        parts.set(key, part);
        return;
      }
      // Rendered off-tree, then placed where the old part was (or at the
      // end): the kept neighbours never move.
      const holder = document.createElement("div");
      const fresh = this.renderContentItem(holder, item, index);
      const node = holder.firstElementChild || holder;
      if (child) {
        this.teardownMcpApps(child, "call replaced");
        child.replaceWith(node);
      } else {
        body.appendChild(node);
      }
      holder.remove();
      if (fresh) parts.set(key, fresh.part);
    });
    for (const stale of existing.slice(rendered.length)) {
      this.teardownMcpApps(stale, "call removed");
      stale.remove();
    }
    record.parts = parts;
    record.emptyEl = rendered.length ? null : body.createDiv({ cls: "oc-msg-pending", text: "…" });
    return true;
  }

  // Renders one content item of an assistant message and returns its entry
  // `{key, part}` — the caller registers it in the record — or null for
  // item types the chat does not draw (step markers, snapshots, …).
  renderContentItem(container, item, index) {
    if (!item) return null;
    if (item.type === "text") {
      const el = container.createDiv({ cls: "oc-text" });
      this.renderTextPart(el, item.text, true);
      return { key: contentPartKey(item, index), part: { el, kind: "text", markdown: true, renderedFrom: item } };
    }
    if (item.type === "reasoning") {
      const details = container.createEl("details", { cls: "oc-reasoning" });
      details.createEl("summary", { text: "Thinking" });
      const body = details.createDiv({ cls: "oc-reasoning-body" });
      this.renderTextPart(body, item.text, false);
      return { key: contentPartKey(item, index), part: { el: body, details, kind: "reasoning", renderedFrom: item } };
    }
    if (item.type === "tool") {
      return { key: contentPartKey(item, index), part: this.renderToolPart(container, item) };
    }
    return null;
  }

  renderTextPart(el, text, markdown) {
    textPartSource.set(el, String(text || ""));
    if (markdown && el.dataset.rendered !== "streaming") {
      el.empty();
      MarkdownRenderer.render(this.app, String(text || ""), el, "", this).catch(() => {
        el.setText(String(text || ""));
      });
    } else {
      el.setText(String(text || ""));
    }
  }

  renderToolPart(container, item) {
    const wrap = container.createDiv({ cls: "oc-tool" });
    const head = wrap.createDiv({ cls: "oc-tool-head" });
    head.createSpan({ cls: "oc-tool-dot" });
    const nameEl = head.createSpan({ cls: "oc-tool-name", text: item.name || "tool" });
    const statusEl = head.createSpan({ cls: "oc-tool-status" });
    const inputDetails = wrap.createEl("details", { cls: "oc-tool-io" });
    inputDetails.createEl("summary", { text: "Input" });
    const inputEl = inputDetails.createEl("pre", { cls: "oc-tool-input" });
    // Views an MCP server attached to the call draw here, under the head
    // and above the raw input/output (spec/019).
    const appWrap = wrap.createDiv({ cls: "oc-tool-apps" });
    wrap.insertBefore(appWrap, inputDetails);
    const outputWrap = wrap.createDiv({ cls: "oc-tool-output-wrap" });
    const state = item.state || {};
    const setStatus = (text, cls) => {
      statusEl.setText(text);
      statusEl.className = `oc-tool-status ${cls || ""}`;
      wrap.className = `oc-tool ${cls ? `is-${cls.replace("is-", "")}` : ""}`.trim();
    };
    const setInput = (value) => {
      inputEl.setText(typeof value === "string" ? value : JSON.stringify(value, null, 2));
    };
    setInput(state.input ?? item.input ?? "");
    if (state.status === "streaming") setStatus("streaming input…", "is-running");
    else if (state.status === "running") setStatus("running…", "is-running");
    else if (state.status === "completed") setStatus("done", "is-done");
    else if (state.status === "error") setStatus("failed", "is-error");
    else setStatus("");
    if (Array.isArray(state.content) && state.content.length) {
      this.renderToolOutput(outputWrap, state.content);
    }
    if (state.error) {
      outputWrap.createDiv({ cls: "oc-msg-error", text: `Error: ${state.error.message || state.error.type || "tool failed"}` });
    }
    // `input` and `apps` feed a view (the tool-input notification and the
    // in-place patch's same-views check); live events fill them in later.
    const part = {
      el: wrap,
      kind: "tool",
      nameEl,
      statusEl,
      inputEl,
      outputWrap,
      appWrap,
      setInput,
      setStatus,
      name: item.name || "tool",
      input: isPlainObject(state.input) ? state.input : {},
      renderedFrom: item,
      apps: [],
    };
    this.renderToolApps(part, mcpAppsFromTool(part.name, state.metadata, part.input));
    return part;
  }

  // The views a tool call carries, each in its own box under the call.
  renderToolApps(part, apps) {
    part.apps = apps;
    for (const app of apps) this.mountMcpApp(part.appWrap, app);
  }

  renderToolOutput(wrap, content, options = {}) {
    wrap.empty();
    const details = wrap.createEl("details", { cls: "oc-tool-io" });
    details.createEl("summary", { text: "Output" });
    let fileBlocks = 0;
    for (const block of content || []) {
      if (block?.type === "text") {
        details.createEl("pre", { cls: "oc-tool-output", text: String(block.text ?? "") });
      } else if (block?.type === "file") {
        fileBlocks += 1;
        this.renderToolFileBlock(details, block);
      }
    }
    // Auto-expanding every Output on transcript load would decode all
    // inline images at once (loading=lazy only defers until intersection,
    // and an open <details> intersects) — so only the live streaming tail
    // expands; stored output starts collapsed like text (spec/012 §5).
    if (fileBlocks && options.autoExpand) details.setAttribute("open", "");
  }

  // A file block from a tool result: {type: "file", uri, mime, name?} —
  // e.g. image_generate output (default-on since OpenCode v2.2.2) and
  // inline read results (data: URIs). Images preview inline when possible;
  // everything renders as a chip, openable unless the payload is inline
  // data (nothing on disk to open).
  renderToolFileBlock(container, block) {
    const uri = String(block.uri || "").trim();
    const name = String(block.name || toolFileLabel(uri, block.mime));
    const mime = String(block.mime || "");
    const inlineData = /^data:/i.test(uri);
    const chip = container.createDiv({ cls: "oc-tool-file" });
    setIcon(chip.createSpan({ cls: "oc-tool-file-icon" }), mime.startsWith("image/") ? "image" : "file");
    chip.createSpan({ cls: "oc-tool-file-name", text: name });
    if (mime) chip.createSpan({ cls: "oc-tool-file-mime", text: mime });
    if (!uri || inlineData) return;
    const open = chip.createEl("button", {
      cls: "oc-tool-file-open",
      text: "Open",
      // data: payloads aside, uris are paths/URLs — short enough to be a
      // useful tooltip (truncated defensively for very long ones).
      attr: { title: uri.length > 200 ? `${uri.slice(0, 200)}…` : uri },
    });
    open.addEventListener("click", () => openToolFileRef(uri));
    if (mime.startsWith("image/")) {
      const src = toolFileImageSrc(uri, this.session?.location?.directory);
      if (src) {
        const img = container.createEl("img", {
          cls: "oc-tool-file-img",
          attr: { src, alt: name, loading: "lazy" },
        });
        img.addEventListener("click", () => openToolFileRef(uri));
        // Dead local reference (file moved/deleted, scheme mismatch) —
        // drop the frame, the chip remains as the fallback.
        img.addEventListener("error", () => img.remove());
      }
    }
  }

  // ----- MCP Apps (spec/019) -------------------------------------------------
  //
  // A tool call whose MCP server attached a view shows it under the call: a
  // box that loads the view's ui:// document once it scrolls near, in a
  // sandboxed frame (opaque origin, the declared CSP) that talks to an
  // McpAppBridge over postMessage.

  mcpAppTheme() {
    return document.body.hasClass("theme-dark") ? "dark" : "light";
  }

  // The host context a view initializes with, and receives again whenever
  // the vault theme changes.
  mcpAppHostContext() {
    const locale = (typeof navigator !== "undefined" && navigator.language) || "en";
    let timeZone = "";
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      // no time zone to offer
    }
    const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
    return {
      theme: this.mcpAppTheme(),
      locale,
      ...(timeZone ? { timeZone } : {}),
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      containerDimensions: { maxHeight: MCP_APP_MAX_HEIGHT },
      platform: "desktop",
      deviceCapabilities: { touch: Boolean(coarse), hover: !coarse },
      userAgent: `vibed/${this.plugin?.manifest?.version || ""}`,
      styles: { variables: mcpAppStyleVariables(this.contentEl) },
    };
  }

  mcpAppDirectory() {
    return this.session?.location?.directory || "";
  }

  // One observer for the view: a view box loads when it comes near the
  // chat's viewport, so a long transcript does not open every view at once.
  mcpAppLazyObserver() {
    // onOpen rebuilds the scroller: an observer rooted at the old one would
    // never see the new boxes.
    if (this.mcpAppObserver && this.mcpAppObserver.root !== this.chatEl) {
      this.mcpAppObserver.disconnect();
      this.mcpAppObserver = null;
    }
    if (!this.mcpAppObserver && typeof IntersectionObserver === "function") {
      this.mcpAppObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            this.mcpAppObserver.unobserve(entry.target);
            const frame = this.mcpAppFrames.get(entry.target);
            if (frame) this.loadMcpApp(frame);
          }
        },
        { root: this.chatEl, rootMargin: "400px 0px" },
      );
    }
    return this.mcpAppObserver;
  }

  mountMcpApp(container, app) {
    const el = container.createDiv({
      cls: "oc-mcp-app is-lazy",
      attr: { "data-server": app.server, title: `MCP App — ${app.server}` },
    });
    const frame = { el, app, state: "lazy", iframe: null, bridge: null, listener: null };
    this.mcpAppFrames.set(el, frame);
    const observer = this.mcpAppLazyObserver();
    if (observer) observer.observe(el);
    else this.loadMcpApp(frame);
  }

  async loadMcpApp(frame) {
    if (frame.state === "loading" || frame.state === "live") return;
    frame.state = "loading";
    this.drawMcpAppStatus(frame, "loading", `Loading ${frame.app.server}…`, false);
    try {
      const client = this.driver?.client;
      if (typeof client?.mcpAppResource !== "function") throw new Error("This connector cannot show MCP Apps");
      const response = await client.mcpAppResource(frame.app.server, frame.app.resourceUri, this.sessionId, this.mcpAppDirectory());
      if (!this.mcpAppFrames.has(frame.el)) return; // torn down meanwhile
      const doc = mcpAppDocument(response?.contents, frame.app.resourceUri);
      if (!doc) throw new Error(`MCP server "${frame.app.server}" sent no HTML for this view`);
      this.attachMcpApp(frame, doc);
    } catch (error) {
      if (!this.mcpAppFrames.has(frame.el)) return;
      this.drawMcpAppStatus(frame, "error", mcpAppErrorText(error), true);
    }
  }

  // The box's looks while no view is in it: a spinner while the view loads,
  // the reason — with a Retry button — when it failed.
  drawMcpAppStatus(frame, kind, text, retry) {
    frame.state = kind;
    frame.el.empty();
    frame.el.className = `oc-mcp-app is-${kind}`;
    const status = frame.el.createDiv({ cls: `oc-mcp-app-status${kind === "error" ? " is-error" : ""}` });
    if (kind === "loading") status.createSpan({ cls: "oc-mcp-app-spinner" });
    status.createSpan({ cls: "oc-mcp-app-status-text", text });
    if (retry) {
      status
        .createEl("button", { cls: "oc-mcp-app-retry", text: "Retry", attr: { type: "button" } })
        .addEventListener("click", () => this.loadMcpApp(frame));
    }
  }

  attachMcpApp(frame, doc) {
    frame.el.empty();
    frame.el.className = `oc-mcp-app is-live${doc.border ? "" : " has-no-border"}`;
    frame.el.style.height = `${MCP_APP_INITIAL_HEIGHT}px`;
    const iframe = frame.el.createEl("iframe", {
      cls: "oc-mcp-app-frame",
      attr: {
        sandbox: "allow-scripts allow-forms",
        referrerpolicy: "no-referrer",
        title: `MCP App — ${frame.app.server}`,
      },
    });
    // The view's `prefers-color-scheme` follows the embedding element.
    iframe.style.colorScheme = this.mcpAppTheme();
    iframe.srcdoc = mcpAppSourceDoc(doc);
    const directory = this.mcpAppDirectory();
    const client = this.driver.client;
    const bridge = new McpAppBridge({
      csp: doc.csp,
      toolInput: frame.app.input,
      toolResult: frame.app.result,
      host: { version: this.plugin?.manifest?.version || "", context: () => this.mcpAppHostContext() },
      call: (name, args) => client.mcpAppCall(frame.app.server, name, args, this.sessionId, directory),
      read: async (uri) => {
        const response = await client.mcpAppResource(frame.app.server, uri, this.sessionId, directory);
        return response?.contents || [];
      },
      openLink: (url) => openExternalUrl(url),
      // A view may not open a link on its own — only right after the user
      // interacted with it.
      userActive: () =>
        typeof navigator === "undefined" || !navigator.userActivation || navigator.userActivation.isActive,
      resize: (height) => {
        frame.el.style.height = `${height}px`;
        this.updateJumpButton();
      },
      post: (message) => {
        const target = frame.iframe?.contentWindow;
        if (target) target.postMessage(message, "*");
      },
    });
    const listener = (event) => {
      if (event.source !== iframe.contentWindow) return;
      // A box that left the view without its teardown (some other DOM
      // path cleared it) ends here, on the view's next message.
      if (!this.contentEl.contains(frame.el)) {
        this.teardownMcpApp(frame, "gone");
        return;
      }
      bridge.receive(event.data).catch((error) => console.error("OpenCode Sessions MCP App bridge failed:", error));
    };
    frame.iframe = iframe;
    frame.bridge = bridge;
    frame.listener = listener;
    frame.state = "live";
    window.addEventListener("message", listener);
  }

  teardownMcpApp(frame, reason) {
    if (!this.mcpAppFrames.delete(frame.el)) return;
    if (frame.bridge) frame.bridge.teardown(reason);
    if (frame.listener) window.removeEventListener("message", frame.listener);
    if (this.mcpAppObserver) this.mcpAppObserver.unobserve(frame.el);
    frame.listener = null;
    frame.bridge = null;
    frame.state = "gone";
  }

  // Ends every view under `root` before the DOM holding it goes away.
  teardownMcpApps(root, reason) {
    for (const frame of [...this.mcpAppFrames.values()]) {
      if (root && root.contains(frame.el)) this.teardownMcpApp(frame, reason);
    }
  }

  onMcpAppThemeChange() {
    for (const frame of this.mcpAppFrames.values()) {
      if (frame.state !== "live" || !frame.iframe) continue;
      frame.iframe.style.colorScheme = this.mcpAppTheme();
      frame.bridge.themeChanged();
    }
  }

  // ----- find in chat ---------------------------------------------------------

  // Cmd+F (macOS) / Ctrl+F (Win/Linux). Alt and Shift combinations belong
  // to other shortcuts (Obsidian's global search etc.) and stay untouched.
  isFindShortcut(event) {
    return (
      !event.altKey &&
      !event.shiftKey &&
      (event.metaKey || event.ctrlKey) &&
      !event.isComposing &&
      event.key.toLowerCase() === "f"
    );
  }

  onFindKeydown(event) {
    if (this.isFindShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      if (!this.findOpen) this.openFind();
      else {
        this.findInputEl.focus();
        this.findInputEl.select();
      }
      return;
    }
    if (!this.findOpen || event.isComposing) return;
    let direction = 0;
    if (event.key === "Enter") direction = event.shiftKey ? -1 : 1;
    else if (event.key === "F3") direction = event.shiftKey ? -1 : 1; // Win/Linux convention
    else if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "g") {
      direction = event.shiftKey ? -1 : 1; // Cmd+G / Ctrl+G — browser "find again"
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.closeFind();
      return;
    }
    if (direction) {
      event.preventDefault();
      event.stopPropagation();
      this.stepFind(direction);
    }
  }

  openFind() {
    if (!this.findBarEl) return;
    if (this.findOpen) {
      this.findInputEl.focus();
      this.findInputEl.select();
      return;
    }
    this.findOpen = true;
    const active = document.activeElement;
    this.findRestoreFocus = active && this.contentEl.contains(active) ? active : null;
    this.findBarEl.removeAttribute("hidden");
    // Live content (streaming deltas, load-older, reconcile re-renders)
    // must keep the result set honest — watch the transcript while open.
    this.findObserver = new MutationObserver(() => this.scheduleFindRefresh());
    this.findObserver.observe(this.chatEl, { childList: true, subtree: true, characterData: true });
    this.findInputEl.focus();
    this.findInputEl.select();
    this.runFind(true, true);
  }

  closeFind() {
    if (this.findObserver) {
      this.findObserver.disconnect();
      this.findObserver = null;
    }
    if (this.findRefreshTimer) {
      window.clearTimeout(this.findRefreshTimer);
      this.findRefreshTimer = null;
    }
    this.findOpen = false;
    this.findMatches = [];
    this.findIndex = -1;
    this.clearFindHighlights();
    this.updateFindCount();
    if (this.findBarEl) this.findBarEl.setAttribute("hidden", "");
    const restore = this.findRestoreFocus;
    this.findRestoreFocus = null;
    if (restore && restore.isConnected) restore.focus();
  }

  toggleFindCase() {
    this.findCaseSensitive = !this.findCaseSensitive;
    if (this.findCaseButton) {
      this.findCaseButton.classList.toggle("is-active", this.findCaseSensitive);
      this.findCaseButton.setAttribute("aria-pressed", String(this.findCaseSensitive));
    }
    this.runFind(true, true);
  }

  scheduleFindRefresh() {
    if (!this.findOpen) return;
    if (this.findRefreshTimer) window.clearTimeout(this.findRefreshTimer);
    this.findRefreshTimer = window.setTimeout(() => {
      this.findRefreshTimer = null;
      if (this.findOpen) this.runFind(true, false);
    }, 150);
  }

  // Walks the rendered transcript in visual order (oldest first — the chat
  // is column-reverse, so DOM order is newest-first). Only VISIBLE text is
  // searched: nodes inside a collapsed <details> (thinking bodies, tool
  // input/output) are skipped until expanded; their summaries stay in.
  collectFindMatches() {
    const query = this.findQuery;
    if (!query) return { matches: [], visual: new Map() };
    const messages = [...this.chatEl.querySelectorAll(".oc-msg")].reverse();
    const visual = new Map(messages.map((el, index) => [el, index]));
    const needle = this.findCaseSensitive ? query : query.toLowerCase();
    const accept = (node) => {
      const el = node.parentElement;
      if (!el || !el.closest(".oc-msg")) return NodeFilter.FILTER_REJECT;
      for (let p = el; p && p !== this.chatEl; p = p.parentElement) {
        if (p.tagName === "DETAILS" && !p.open) return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    };
    const matches = [];
    for (const message of messages) {
      const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT, { acceptNode: accept });
      let nodeIndex = -1;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodeIndex += 1;
        const value = this.findCaseSensitive ? node.nodeValue : node.nodeValue.toLowerCase();
        let at = value.indexOf(needle);
        while (at !== -1) {
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + needle.length);
          matches.push({ range, msgEl: message, visualIndex: visual.get(message), nodeIndex, startOffset: at });
          at = value.indexOf(needle, at + needle.length);
        }
      }
    }
    return { matches, visual };
  }

  // Recomputes matches and repaints highlights. `preservePosition` resumes
  // at the previous match's spot (query edits, live refreshes); `scroll`
  // jumps the viewport to the current match (user-driven runs only — a
  // streaming refresh must never yank the scroll position).
  runFind(preservePosition = false, scroll = true) {
    if (!this.findOpen) return;
    const previous = this.findMatches[this.findIndex];
    const anchor =
      preservePosition && previous
        ? { msgEl: previous.msgEl, nodeIndex: previous.nodeIndex, startOffset: previous.startOffset }
        : null;
    this.clearFindHighlights();
    const { matches, visual } = this.collectFindMatches();
    this.findMatches = matches;
    let index = 0;
    if (anchor && matches.length) {
      const anchorVisual =
        anchor.msgEl && anchor.msgEl.isConnected ? visual.get(anchor.msgEl) ?? -1 : -1;
      index = matches.findIndex(
        (m) =>
          m.visualIndex > anchorVisual ||
          (m.visualIndex === anchorVisual &&
            (m.nodeIndex > anchor.nodeIndex ||
              (m.nodeIndex === anchor.nodeIndex && m.startOffset >= anchor.startOffset))),
      );
      if (index === -1) index = 0; // previous spot no longer matches — wrap to the top
    }
    this.findIndex = matches.length ? index : -1;
    this.applyFindHighlights(scroll);
    this.updateFindCount();
  }

  applyFindHighlights(scroll = true) {
    const current = this.findMatches[this.findIndex];
    if (this.findMatches.length && typeof Highlight === "function" && typeof CSS !== "undefined" && CSS.highlights) {
      // CSS Custom Highlight API: paints without touching the DOM, so
      // markdown re-renders and streaming deltas stay untouched.
      CSS.highlights.set("vibed-find", new Highlight(...this.findMatches.map((m) => m.range)));
      CSS.highlights.set("vibed-find-current", current ? new Highlight(current.range) : new Highlight());
      if (scroll) this.scrollMatchIntoView(current);
      return;
    }
    // Fallback (no highlight API): counting and navigation still work; ring
    // the current match's block so it is findable on screen.
    if (current) {
      this.findTargetEl =
        current.range.startContainer.parentElement?.closest(
          ".oc-text, .oc-bubble, pre, .oc-reasoning-body, summary, .oc-msg-meta, .oc-note, .oc-tool-head, .oc-msg",
        ) || null;
      this.findTargetEl?.addClass("oc-find-target");
      if (scroll) this.scrollMatchIntoView(current);
    }
  }

  clearFindHighlights() {
    if (this.findTargetEl) {
      this.findTargetEl.removeClass("oc-find-target");
      this.findTargetEl = null;
    }
    if (typeof CSS !== "undefined" && CSS.highlights) {
      CSS.highlights.delete("vibed-find");
      CSS.highlights.delete("vibed-find-current");
    }
  }

  stepFind(direction) {
    if (!this.findMatches.length) return;
    this.findIndex = (this.findIndex + direction + this.findMatches.length) % this.findMatches.length;
    this.applyFindHighlights(true);
    this.updateFindCount();
  }

  updateFindCount() {
    if (!this.findCountEl) return;
    if (!this.findQuery) {
      this.findCountEl.setText("");
      this.findCountEl.removeClass("is-empty");
      return;
    }
    if (!this.findMatches.length) {
      // Older history may simply not be loaded yet — say so instead of a
      // bare zero (only the loaded transcript is searched).
      const unloaded = !!this.cursorOlder;
      this.findCountEl.setText(unloaded ? "0 in loaded" : "0 matches");
      this.findCountEl.title = unloaded
        ? "No matches among the loaded messages — older history pages in as you scroll to the top"
        : "";
      this.findCountEl.addClass("is-empty");
      return;
    }
    this.findCountEl.setText(`${this.findIndex + 1}/${this.findMatches.length}`);
    this.findCountEl.title = "";
    this.findCountEl.removeClass("is-empty");
  }

  scrollMatchIntoView(match) {
    if (!match || !this.chatEl) return;
    // Inner scrollables first (tool input/output <pre> are height-capped
    // and scroll on their own), then the transcript itself, centering the
    // match. column-reverse scrollTop is 0 at the bottom and negative
    // upward, but pixel deltas still map 1:1 to visual movement.
    const scrollers = [];
    for (let p = match.range.startContainer.parentElement; p && p !== this.chatEl; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight + 1) scrollers.push(p);
    }
    if (this.chatEl.scrollHeight > this.chatEl.clientHeight + 1) scrollers.push(this.chatEl);
    for (const scroller of scrollers) {
      const rect = match.range.getBoundingClientRect();
      const box = scroller.getBoundingClientRect();
      if (scroller === this.chatEl) {
        scroller.scrollTop += rect.top + rect.height / 2 - (box.top + box.height / 2);
      } else if (rect.top < box.top + 8) {
        scroller.scrollTop -= box.top + 8 - rect.top;
      } else if (rect.bottom > box.bottom - 8) {
        scroller.scrollTop += rect.bottom - (box.bottom - 8);
      }
    }
  }

  // ----- live streaming ----------------------------------------------------

  onServerEvent(event) {
    if (this.unsubscribed) return;
    const type = String(event.type || "");
    const data = event.data || {};
    switch (type) {
      case "session.execution.started":
        // Foreign sessionID = a descendant's lifecycle event re-delivered
        // via the ancestor fan-out (spec/014): an async subagent started.
        // It must not flip this (parent) view's own busy state — re-probe
        // the running-subagent strip instead.
        if (data.sessionID && data.sessionID !== this.sessionId) {
          this.refreshPendingDescendants().catch(() => {});
          break;
        }
        this.markSessionTime("busy", event.created);
        this.setBusy(true);
        break;
      case "session.execution.succeeded":
        if (data.sessionID && data.sessionID !== this.sessionId) {
          this.refreshPendingDescendants().catch(() => {});
          break;
        }
        this.markSessionTime("idle", event.created);
        this.setBusy(false, "succeeded");
        this.scheduleReconcile();
        break;
      case "session.execution.interrupted":
        if (data.sessionID && data.sessionID !== this.sessionId) {
          this.refreshPendingDescendants().catch(() => {});
          break;
        }
        this.markSessionTime("idle", event.created);
        this.setBusy(false, "interrupted");
        this.scheduleReconcile();
        break;
      case "session.execution.failed":
        if (data.sessionID && data.sessionID !== this.sessionId) {
          this.refreshPendingDescendants().catch(() => {});
          break;
        }
        this.markSessionTime("idle", event.created);
        this.setBusy(false, "failed");
        this.scheduleReconcile();
        break;
      case "session.renamed":
        if (this.session) {
          this.session.title = data.title;
          this.renderHeader();
        }
        this.setPaneTitle(data.title || this.titleEl.getText());
        break;
      case "session.archived":
      case "session.unarchived":
        // Archive flips made anywhere (this menu, the TUI, elsewhere).
        if (this.session) {
          this.session.time = { ...(this.session.time || {}) };
          if (type === "session.archived") this.session.time.archived = event.created || Date.now();
          else delete this.session.time.archived;
          this.renderHeader();
          this.renderBadge();
        }
        break;
      case "session.usage.updated":
        if (this.session) {
          this.session.cost = data.cost ?? this.session.cost;
          this.session.tokens = data.tokens || this.session.tokens;
          this.renderHeader();
        }
        break;
      case "session.inbox.enqueued": {
        // Any client's send (TUI, another tab) surfaces here; user prompts
        // become pending bubbles, control items pending notes (spec/010).
        // The wire item carries no id/time of its own — both come from the
        // envelope (inboxID is the future message id).
        const item = normalizeInboxItem({
          ...(data.item || {}),
          id: data.inboxID,
          time: { created: event.created },
        });
        if (item) this.trackInboxItem(item);
        break;
      }
      case "session.inbox.delivered": {
        // The inbox row became a real message with the same id: strip the
        // pending chrome, keep the bubble in place.
        if (!this.inbox.has(data.inboxID)) break;
        this.inbox.delete(data.inboxID);
        const record = this.messages.get(data.inboxID);
        if (record) this.renderMessageBody(record);
        this.updateComposer();
        break;
      }
      case "session.inbox.cancelled": {
        // Cancelled anywhere (this view, the TUI): the id never became a
        // message, so the pending bubble goes away entirely.
        if (!this.inbox.delete(data.inboxID)) break;
        this.removeMessage(data.inboxID);
        this.updateComposer();
        break;
      }
      case "session.inbox.delivery.changed": {
        const item = this.inbox.get(data.inboxID);
        if (!item) break;
        item.delivery = data.delivery === "queue" ? "queue" : "steer";
        const record = this.messages.get(data.inboxID);
        if (record) this.renderMessageBody(record);
        this.updateComposer();
        break;
      }
      case "session.step.started":
        this.ensureAssistantMessage(data.assistantMessageID, data.agent, data.model);
        this.setBusy(true);
        break;
      case "session.reasoning.started":
        this.beginStreamPart(data.assistantMessageID, "reasoning", data.ordinal);
        break;
      case "session.reasoning.delta":
        this.appendStreamDelta(data.assistantMessageID, "reasoning", data.delta);
        break;
      case "session.reasoning.ended":
        this.endStreamPart(data.assistantMessageID, "reasoning", data.text);
        break;
      case "session.text.started":
        this.beginStreamPart(data.assistantMessageID, "text", data.ordinal);
        break;
      case "session.text.delta":
        this.appendStreamDelta(data.assistantMessageID, "text", data.delta);
        break;
      case "session.text.ended":
        this.endStreamPart(data.assistantMessageID, "text", data.text);
        break;
      case "session.tool.input.started":
        this.beginToolPart(data.assistantMessageID, data.id, data.name);
        break;
      case "session.tool.input.ended":
        this.updateToolPart(data.assistantMessageID, data.id, (part) => {
          part.setInput(data.text);
          // A view draws the call's input: keep the parsed arguments for it.
          try {
            const parsed = JSON.parse(data.text);
            if (isPlainObject(parsed)) part.input = parsed;
          } catch {
            // not JSON — the raw text stays what the Input section shows
          }
        });
        break;
      case "session.tool.called":
        this.updateToolPart(data.assistantMessageID, data.id, (part) => {
          if (data.input !== undefined) {
            part.setInput(data.input);
            if (isPlainObject(data.input)) part.input = data.input;
          }
          part.setStatus("running…", "is-running");
        });
        break;
      case "session.tool.progress":
        this.updateToolPart(data.assistantMessageID, data.id, (part) => {
          part.setStatus("running…", "is-running");
        });
        break;
      case "session.tool.success":
        this.finishToolPart(data.assistantMessageID, data.id, data, false);
        break;
      case "session.tool.failed":
        this.finishToolPart(data.assistantMessageID, data.id, data, true);
        break;
      case "session.step.ended":
        this.finalizeStep(data);
        break;
      case "permission.asked":
        // Foreign sessionID = an ask parked on a subagent, re-delivered here
        // via the ancestor fan-out (spec/011): surface it on the parent.
        if (data.sessionID && data.sessionID !== this.sessionId) {
          this.addDescendantPermission(data);
        } else {
          this.setPendingPermission(data);
        }
        break;
      case "permission.replied":
        // Covers replies made anywhere (this banner, the TUI, elsewhere) —
        // own asks and subagent asks alike.
        this.clearDescendantPermission(data?.requestID);
        this.clearPendingPermission(data?.requestID);
        break;
      case "form.created":
        // Released v2 servers surface the question tool as a form
        // (metadata.kind === "question"). "global" forms are Location-owned
        // MCP elicitations (spec/012 §2) — they apply to this session's
        // location, so re-poll instead of rendering a subagent banner.
        if (data.form?.sessionID === "global") {
          this.refreshPendingQuestion().catch(() => {});
        } else if (data.form?.sessionID && data.form.sessionID !== this.sessionId) {
          this.addDescendantQuestion(data.form.sessionID);
        } else {
          this.setPendingQuestion(this.driver?.client?.normalizeForms({ data: [data.form] })[0] || null);
        }
        break;
      case "form.replied":
      case "form.cancelled":
        if (data.sessionID === "global") {
          // Answered anywhere (TUI, desktop, another tab) — clear it here.
          if (this.pendingQuestion?.sessionID === "global") this.clearPendingQuestion(data.id);
        } else if (data.sessionID && data.sessionID !== this.sessionId) {
          this.removeDescendantQuestion(data.sessionID);
        } else {
          this.clearPendingQuestion(data?.id);
        }
        break;
      default:
        break;
    }
  }

  // ----- permission handling --------------------------------------------------

  setPendingPermission(request) {
    if (!request?.id || !this.sessionId) return;
    // Live asks append: a parallel tool batch fires one event per tool, and
    // re-rendering the head would clobber its own buttons mid-batch.
    if (this.pendingPermissions.some((item) => item.id === request.id)) return;
    this.pendingPermissions.push(permissionView(request));
    this.pendingPermission = this.pendingPermissions[0];
    this.renderPermissionBanner();
    this.renderBadge();
    this.updateComposer();
  }

  clearPendingPermission(requestId) {
    const next = requestId
      ? this.pendingPermissions.filter((item) => item.id !== requestId)
      : [];
    if (next.length === this.pendingPermissions.length && requestId) return;
    this.pendingPermissions = next;
    this.pendingPermission = next[0] || null;
    this.renderPermissionBanner();
    this.renderBadge();
    this.updateComposer();
    // A reply can unlock the agent loop into asks this view never saw (the
    // event stream does not replay requests asked during a disconnect) —
    // re-sync the pending set from the server.
    this.refreshPendingPermission().catch(() => {});
  }

  // Recovers a pending approval on view open / refresh (e.g. a session that
  // was already waiting, or a reply made while this tab was reconnecting).
  async refreshPendingPermission() {
    if (!this.sessionId || !this.driver || this.offline) return;
    if (!this.driverCapabilities().permissions) return;
    try {
      const response = await this.driver.client.sessionPermissions(this.sessionId);
      if (this.unsubscribed) return;
      // Server truth replaces the tracked batch wholesale: replies made
      // elsewhere while the event stream was down resolve here, as do asks
      // missed during a disconnect gap (the stream does not replay them).
      const next = (Array.isArray(response?.data) ? response.data : []).map(permissionView);
      const changed =
        next.length !== this.pendingPermissions.length ||
        next.some((item, index) => item.id !== this.pendingPermissions[index]?.id);
      if (!changed) return;
      this.pendingPermissions = next;
      this.pendingPermission = next[0] || null;
      this.renderPermissionBanner();
      this.renderBadge();
      this.updateComposer();
    } catch {
      // server hiccup — the event stream keeps us informed anyway
    }
  }

  renderPermissionBanner() {
    const banner = this.permissionEl;
    if (!banner) return;
    banner.empty();
    if (!this.pendingPermission) {
      banner.style.display = "none";
      return;
    }
    const { action, resources, save } = this.pendingPermission;
    banner.style.display = "";
    const head = banner.createDiv({ cls: "oc-permission-head" });
    setIcon(head.createSpan({ cls: "oc-permission-icon" }), "shield-alert");
    const total = this.pendingPermissions.length;
    head.createSpan({
      cls: "oc-permission-title",
      text: `Needs approval — ${String(action).replaceAll("_", " ")}${total > 1 ? ` (1 of ${total})` : ""}`,
    });
    if (resources.length) {
      const list = banner.createDiv({ cls: "oc-permission-resources" });
      for (const resource of resources) {
        list.createEl("span", { cls: "oc-permission-resource", text: resource });
      }
    }
    if (save.length) {
      banner.createDiv({
        cls: "oc-permission-save",
        text: `"Always" saves a rule for ${save.join(", ")}`,
      });
    }
    const actions = banner.createDiv({ cls: "oc-permission-actions" });
    const reject = actions.createEl("button", { cls: "oc-permission-reject", text: "Reject" });
    reject.addEventListener("click", () => this.replyToPermission("reject"));
    if (save.length) {
      const always = actions.createEl("button", { cls: "oc-permission-always", text: "Always allow" });
      always.addEventListener("click", () => this.replyToPermission("always"));
    }
    const allow = actions.createEl("button", { cls: "oc-permission-allow", text: "Allow" });
    allow.addEventListener("click", () => this.replyToPermission("once"));
  }

  async replyToPermission(reply) {
    const pending = this.pendingPermission;
    if (!pending || this.replyingPermission) return;
    this.replyingPermission = true;
    try {
      await this.driver.client.replyPermission(this.sessionId, pending.id, reply);
      this.clearPendingPermission(pending.id);
      new Notice(`Permission ${reply === "reject" ? "rejected" : reply === "always" ? "saved as always-allow" : "approved"}`);
    } catch (error) {
      // Already answered elsewhere (TUI, another tab): 404 — just clear it.
      if (String(error.message).startsWith("404")) {
        this.clearPendingPermission(pending.id);
      } else {
        new Notice(`Permission reply failed: ${error.message}`);
      }
    } finally {
      this.replyingPermission = false;
    }
  }

  // ----- subagent blockers (spec/011) -----------------------------------------

  addDescendantPermission(request) {
    if (!request?.id || !request.sessionID) return;
    if (this.descendantAsks.some((item) => item.id === request.id)) return;
    this.descendantAsks.push(permissionView(request));
    this.renderDescendantBanner();
    this.renderBadge();
    this.updateComposer();
  }

  clearDescendantPermission(requestId) {
    if (!requestId || !this.descendantAsks.some((item) => item.id === requestId)) return;
    this.descendantAsks = this.descendantAsks.filter((item) => item.id !== requestId);
    this.renderDescendantBanner();
    this.renderBadge();
    this.updateComposer();
  }

  addDescendantQuestion(sessionId) {
    if (!sessionId || this.descendantQuestionIds.has(sessionId)) return;
    this.descendantQuestionIds.add(sessionId);
    this.renderDescendantBanner();
    this.renderBadge();
    this.updateComposer();
  }

  removeDescendantQuestion(sessionId) {
    if (!sessionId || !this.descendantQuestionIds.delete(sessionId)) return;
    this.renderDescendantBanner();
    this.renderBadge();
    this.updateComposer();
  }

  // Rehydrates subagent blockers and running subagents from the server (the
  // stream does not replay asks missed while disconnected — same gap the
  // own-ask refresh heals — and async subagents may have started before
  // this view opened, spec/011/spec/014).
  async refreshPendingDescendants() {
    if (!this.sessionId || !this.driver || this.offline) return;
    if (
      typeof this.driver.descendantBlockers !== "function" &&
      typeof this.driver.activeDescendants !== "function"
    ) {
      return;
    }
    // Independent probes: one failing must not discard the other's result.
    const blockers = await this.driver
      .descendantBlockers(this.sessionId)
      .catch(() => null);
    const active = await this.driver
      .activeDescendants(this.sessionId)
      .catch(() => null);
    if (this.unsubscribed) return;
    if (blockers) {
      this.descendantAsks = blockers.asks || [];
      this.descendantQuestionIds = new Set(blockers.questionSessions || []);
    }
    if (active) this.descendantActive = active;
    this.renderDescendantBanner();
    this.renderBadge();
    this.updateComposer();
  }

  renderDescendantBanner() {
    const banner = this.descendantEl;
    if (!banner) return;
    banner.empty();
    if (
      !this.descendantAsks.length &&
      !this.descendantQuestionIds.size &&
      !this.descendantActive.length
    ) {
      banner.style.display = "none";
      return;
    }
    banner.style.display = "";
    if (this.descendantAsks.length) {
      const ask = this.descendantAsks[0];
      const total = this.descendantAsks.length;
      const head = banner.createDiv({ cls: "oc-permission-head" });
      setIcon(head.createSpan({ cls: "oc-permission-icon" }), "shield-alert");
      head.createSpan({
        cls: "oc-permission-title",
        text: `Subagent needs approval — ${String(ask.action).replaceAll("_", " ")}${total > 1 ? ` (1 of ${total})` : ""}`,
      });
      if (ask.resources.length) {
        const list = banner.createDiv({ cls: "oc-permission-resources" });
        for (const resource of ask.resources) {
          list.createEl("span", { cls: "oc-permission-resource", text: resource });
        }
      }
      const actions = banner.createDiv({ cls: "oc-permission-actions" });
      const reject = actions.createEl("button", { cls: "oc-permission-reject", text: "Reject" });
      reject.addEventListener("click", () => this.replyToDescendantPermission(ask, "reject"));
      if (ask.save.length) {
        const always = actions.createEl("button", { cls: "oc-permission-always", text: "Always allow" });
        always.addEventListener("click", () => this.replyToDescendantPermission(ask, "always"));
      }
      const allow = actions.createEl("button", { cls: "oc-permission-allow", text: "Allow" });
      allow.addEventListener("click", () => this.replyToDescendantPermission(ask, "once"));
      const open = actions.createEl("button", { cls: "oc-permission-open", text: "Open subsession" });
      open.addEventListener("click", () =>
        this.openRelated({ connectorId: this.connectorId, sessionId: ask.sessionID }),
      );
    }
    for (const sessionId of this.descendantQuestionIds) {
      const row = banner.createDiv({ cls: "oc-permission-head" });
      setIcon(row.createSpan({ cls: "oc-permission-icon" }), "help-circle");
      row.createSpan({
        cls: "oc-permission-title",
        text: "Subagent needs answer — answer in its session",
      });
      const open = row.createEl("button", { cls: "oc-permission-open", text: "Open subsession" });
      open.addEventListener("click", () =>
        this.openRelated({ connectorId: this.connectorId, sessionId }),
      );
    }
    // Async subagents in flight (spec/014): the parent's turn is done, so
    // nothing else on this page says work is still running — list each
    // child with a jump, TUI terminal-tasks parity.
    if (this.descendantActive.length) {
      const head = banner.createDiv({ cls: "oc-permission-head" });
      setIcon(head.createSpan({ cls: "oc-permission-icon" }), "bot");
      head.createSpan({
        cls: "oc-permission-title",
        text:
          this.descendantActive.length === 1
            ? "Subagent running in the background"
            : `${this.descendantActive.length} subagents running in the background`,
      });
      for (const child of this.descendantActive) {
        const row = banner.createDiv({ cls: "oc-permission-head oc-permission-sub-row" });
        setIcon(row.createSpan({ cls: "oc-permission-icon" }), "git-branch");
        row.createSpan({
          cls: "oc-permission-title",
          text: child.title || `${child.id.slice(0, 12)}…`,
        });
        if (child.agent) {
          row.createSpan({ cls: "oc-permission-sub-meta", text: child.agent });
        }
        const open = row.createEl("button", { cls: "oc-permission-open", text: "Open" });
        open.addEventListener("click", () =>
          this.openRelated({ connectorId: this.connectorId, sessionId: child.id }),
        );
      }
    }
  }

  async replyToDescendantPermission(ask, reply) {
    if (!ask?.id || !ask.sessionID || this.replyingDescendant) return;
    this.replyingDescendant = true;
    try {
      await this.driver.client.replyPermission(ask.sessionID, ask.id, reply);
      this.clearDescendantPermission(ask.id);
      new Notice(`Subagent permission ${reply === "reject" ? "rejected" : reply === "always" ? "saved as always-allow" : "approved"}`);
    } catch (error) {
      if (String(error.message).startsWith("404")) {
        this.clearDescendantPermission(ask.id);
      } else {
        new Notice(`Subagent permission reply failed: ${error.message}`);
      }
    } finally {
      this.replyingDescendant = false;
    }
  }

  // ----- question handling ----------------------------------------------------

  setPendingQuestion(pending) {
    if (!pending?.id || !this.sessionId) return;
    // "global" forms are Location-owned MCP elicitations (spec/012 §2) —
    // they belong to every session of that location, including this one.
    if (pending.sessionID && pending.sessionID !== this.sessionId && pending.sessionID !== "global") return;
    // Same batch already rendered: re-rendering would steal focus from the
    // custom-answer inputs and wipe typed-but-unapplied multi-select text.
    if (this.pendingQuestion?.id === pending.id) return;
    this.pendingQuestion = pending;
    this.renderQuestionBanner();
    this.renderBadge();
    this.updateComposer();
  }

  clearPendingQuestion(questionId) {
    if (!this.pendingQuestion) return;
    if (questionId && this.pendingQuestion.id !== questionId) return;
    const wasGlobal = this.pendingQuestion.sessionID === "global";
    this.pendingQuestion = null;
    this.questionAnswers.clear();
    this.questionOptionButtons = null;
    this.questionCustomEls = null;
    this.questionSubmitButton = null;
    // The batch is gone — a stale driver-side "question" state (answer made
    // elsewhere while the event stream was down) must not outlive it. A
    // global elicitation says nothing about THIS session's live state.
    if (!wasGlobal) this.driver?.clearLiveStatus?.(this.sessionId, "question");
    this.renderQuestionBanner();
    this.renderBadge();
    this.updateComposer();
  }

  // Recovers a pending question batch on view open / refresh (a session
  // that was already waiting, or an answer made while reconnecting), and
  // polls the location's MCP elicitations ("global" forms) — those never
  // arrive through this session's event stream, so polling is their only
  // delivery path besides the plugin's global fan-out (spec/012 §2).
  async refreshPendingQuestion() {
    if (!this.sessionId || this.offline || !this.driver) return;
    if (!this.driverCapabilities().questions) return;
    let pending = null;
    try {
      pending = (await this.driver.client.pendingQuestions(this.sessionId))[0] || null;
    } catch {
      // server hiccup — the event stream keeps us informed anyway
    }
    if (this.unsubscribed) return;
    if (!pending) {
      const directory = this.session?.location?.directory || "";
      const client = this.driver.client;
      if (directory && !client.globalFormsUnsupported && typeof client.sessionForms === "function") {
        try {
          const forms = await client.pendingQuestions("global", directory);
          if (this.unsubscribed) return;
          // Stamp the reserved owner so submit/dismiss route back to
          // "global", and pin the location captured at poll time.
          pending = (forms || [])[0] || null;
          if (pending) {
            pending.sessionID = "global";
            pending.directory = directory;
          }
        } catch (error) {
          // Older servers without the undocumented global route — latch so
          // the guaranteed 404 stops repeating on every refresh.
          if (/^40[45]/.test(String(error.message))) client.globalFormsUnsupported = true;
        }
      }
    }
    if (pending) {
      // A question that arrived while the global poll was in flight wins —
      // it blocks this session; the elicitation doesn't.
      if (pending.sessionID === "global" && this.pendingQuestion) return;
      this.setPendingQuestion(pending);
    } else if (this.pendingQuestion) {
      this.clearPendingQuestion();
    }
  }

  renderQuestionBanner() {
    const banner = this.questionEl;
    if (!banner) return;
    banner.empty();
    if (!this.pendingQuestion) {
      banner.style.display = "none";
      return;
    }
    const { title, questions } = this.pendingQuestion;
    const elicitation = this.pendingQuestion.sessionID === "global";
    banner.style.display = "";
    const head = banner.createDiv({ cls: "oc-question-head" });
    setIcon(head.createSpan({ cls: "oc-question-icon" }), elicitation ? "plug" : "help-circle");
    head.createSpan({
      cls: "oc-question-title",
      text: elicitation
        ? title && title !== "Questions"
          ? `MCP server asks — ${title}`
          : "MCP server asks — answer to continue"
        : title && title !== "Questions"
          ? `Agent asks — ${title}`
          : "Agent asks — answer to continue",
    });
    this.questionOptionButtons = new Map();
    this.questionCustomEls = new Map();
    for (const question of questions) {
      this.renderQuestionField(banner, question);
    }
    const actions = banner.createDiv({ cls: "oc-question-actions" });
    const dismiss = actions.createEl("button", { cls: "oc-question-dismiss", text: "Dismiss" });
    dismiss.title = "Reject the questions — the tool call fails and the session continues";
    dismiss.addEventListener("click", () => this.dismissQuestion());
    this.questionSubmitButton = actions.createEl("button", {
      cls: "oc-question-submit",
      text: questions.length > 1 ? `Submit ${questions.length} answers` : "Submit answer",
    });
    this.questionSubmitButton.addEventListener("click", () => this.submitQuestion());
    this.refreshQuestionSelections();
    this.updateQuestionSubmitState();
  }

  renderQuestionField(banner, question) {
    const field = banner.createDiv({ cls: "oc-question-field" });
    field.createDiv({ cls: "oc-question-header", text: question.header });
    if (question.question) {
      field.createDiv({ cls: "oc-question-text", text: question.question });
    }
    if (question.external) {
      // External fields carry a URL to open in the system browser (MCP
      // elicitation/OAuth-style requests); Submit acknowledges, Dismiss
      // cancels (spec/012 §2).
      if (question.url) {
        const link = field.createEl("a", {
          cls: "oc-question-url",
          text: question.url,
          attr: { href: question.url, target: "_blank", rel: "noopener noreferrer" },
        });
        link.addEventListener("click", (event) => {
          event.preventDefault();
          if (typeof window !== "undefined" && window.open) window.open(question.url, "_blank");
        });
      }
      field.createDiv({
        cls: "oc-question-external",
        text: "This input is answered from another surface; Submit acknowledges it here, Dismiss cancels.",
      });
      return;
    }
    const answered = () => this.questionAnswers.get(question.key);
    const setAnswer = (value) => {
      this.questionAnswers.set(question.key, value);
      this.refreshQuestionSelections();
      this.updateQuestionSubmitState();
    };
    if (question.boolean) {
      const row = field.createDiv({ cls: "oc-question-options" });
      for (const value of [true, false]) {
        const option = row.createEl("button", {
          cls: "oc-question-option",
          text: value ? "Yes" : "No",
        });
        this.trackQuestionOption(question.key, option, value);
        option.addEventListener("click", () => setAnswer(value));
      }
      return;
    }
    const choices = Array.isArray(question.options) ? question.options : [];
    if (choices.length) {
      const row = field.createDiv({ cls: "oc-question-options" });
      for (const choice of choices) {
        const option = row.createEl("button", { cls: "oc-question-option" });
        option.createSpan({ cls: "oc-question-option-label", text: choice.label });
        if (choice.description) {
          option.createSpan({ cls: "oc-question-option-desc", text: choice.description });
        }
        const value = choice.value ?? choice.label;
        this.trackQuestionOption(question.key, option, value);
        option.addEventListener("click", () => {
          if (question.multiple) {
            const current = new Set(Array.isArray(answered()) ? answered() : []);
            if (current.has(value)) current.delete(value);
            else current.add(value);
            this.questionAnswers.set(question.key, [...current]);
          } else {
            this.questionAnswers.set(question.key, value);
          }
          const custom = this.questionCustomEls?.get(question.key);
          if (custom) custom.value = "";
          this.refreshQuestionSelections();
          this.updateQuestionSubmitState();
        });
      }
    }
    if (!choices.length || question.custom !== false) {
      const custom = field.createEl("input", {
        type: "text",
        cls: "oc-question-custom",
        attr: {
          placeholder:
            question.placeholder ||
            (question.multiple
              ? "Add your own answer (Enter to add)…"
              : "Or type your own answer…"),
          spellcheck: "false",
        },
      });
      const current = answered();
      custom.value = Array.isArray(current) ? "" : typeof current === "string" ? current : "";
      this.questionCustomEls.set(question.key, custom);
      const applyCustom = () => {
        const text = custom.value.trim();
        if (!text) return;
        if (question.multiple) {
          const currentSet = new Set(Array.isArray(answered()) ? answered() : []);
          currentSet.add(text);
          this.questionAnswers.set(question.key, [...currentSet]);
          custom.value = "";
        } else {
          this.setCustomAnswer(question, text);
        }
        this.refreshQuestionSelections();
        this.updateQuestionSubmitState();
      };
      custom.addEventListener("input", () => {
        // Typing overrides a picked option for single-choice fields.
        const text = custom.value.trim();
        if (text && !question.multiple) {
          this.setCustomAnswer(question, text);
          this.refreshQuestionSelections();
          this.updateQuestionSubmitState();
        }
      });
      custom.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          applyCustom();
        }
      });
    }
  }

  trackQuestionOption(key, el, value) {
    if (!this.questionOptionButtons) return;
    let entries = this.questionOptionButtons.get(key);
    if (!entries) {
      entries = [];
      this.questionOptionButtons.set(key, entries);
    }
    entries.push({ el, value });
  }

  // Free-text answers: numeric fields only accept finite numbers — anything
  // else leaves the field unanswered (Submit stays disabled) instead of
  // serializing NaN → null into the reply.
  setCustomAnswer(question, text) {
    if (!question.numeric) {
      this.questionAnswers.set(question.key, text);
      return;
    }
    const numeric = Number(text);
    this.questionAnswers.set(question.key, Number.isFinite(numeric) ? numeric : undefined);
  }

  // Toggles .is-selected in place — selection changes must not re-render
  // the banner (that would steal focus from the custom-answer inputs).
  refreshQuestionSelections() {
    if (!this.questionOptionButtons) return;
    for (const [key, entries] of this.questionOptionButtons) {
      const value = this.questionAnswers.get(key);
      const selected = Array.isArray(value) ? value : [value];
      for (const entry of entries) {
        entry.el.classList.toggle("is-selected", selected.includes(entry.value));
      }
    }
  }

  questionFieldAnswered(question) {
    const value = this.questionAnswers.get(question.key);
    if (question.boolean) return value === true || value === false;
    if (Array.isArray(value)) return value.length > 0;
    return value !== undefined && String(value).trim() !== "";
  }

  updateQuestionSubmitState() {
    if (!this.questionSubmitButton || !this.pendingQuestion) return;
    const complete = this.pendingQuestion.questions
      .filter((question) => !question.external)
      .every((question) => this.questionFieldAnswered(question));
    this.questionSubmitButton.disabled = !complete;
  }

  // Reply target for the pending batch: the session's own form, or the
  // reserved "global" id for Location-owned MCP elicitations, which also
  // needs the directory as a location query. The directory is pinned at
  // poll time — this.session may be stale by submit (spec/012 §2).
  questionTarget() {
    if (this.pendingQuestion?.sessionID === "global") {
      return { sessionId: "global", directory: this.pendingQuestion.directory || "" };
    }
    return { sessionId: this.sessionId, directory: "" };
  }

  async submitQuestion() {
    const pending = this.pendingQuestion;
    if (!pending || this.replyingQuestion) return;
    this.replyingQuestion = true;
    if (this.questionSubmitButton) this.questionSubmitButton.disabled = true;
    const target = this.questionTarget();
    try {
      await this.driver.client.replyPendingQuestions(
        target.sessionId,
        pending,
        this.questionAnswers,
        target.directory || undefined,
      );
      this.clearPendingQuestion(pending.id);
      new Notice("Answer sent — the session continues");
      // A location may hold several queued elicitations; the next one only
      // surfaces through this re-poll (their events are unreliable).
      if (pending.sessionID === "global") this.refreshPendingQuestion().catch(() => {});
    } catch (error) {
      // Answered or dismissed elsewhere (TUI, another tab): 404/409 — clear.
      if (/^40[49]/.test(String(error.message))) {
        this.clearPendingQuestion(pending.id);
      } else {
        new Notice(`Answer failed: ${error.message}`);
      }
    } finally {
      this.replyingQuestion = false;
      // Re-enable Submit for a retry — a transient failure must not leave
      // the banner permanently unanswerable while the session is paused.
      this.updateQuestionSubmitState();
    }
  }

  async dismissQuestion() {
    const pending = this.pendingQuestion;
    if (!pending || this.replyingQuestion) return;
    this.replyingQuestion = true;
    const target = this.questionTarget();
    try {
      await this.driver.client.dismissPendingQuestions(target.sessionId, pending, target.directory || undefined);
      this.clearPendingQuestion(pending.id);
      new Notice("Questions dismissed — the tool call was rejected");
    } catch (error) {
      if (/^40[49]/.test(String(error.message))) {
        this.clearPendingQuestion(pending.id);
      } else {
        new Notice(`Dismiss failed: ${error.message}`);
      }
    } finally {
      this.replyingQuestion = false;
    }
  }

  ensureAssistantMessage(messageId, agent, model) {
    if (!messageId) return null;
    // A step of the running turn: its response is still being written.
    this.liveStepIds.add(messageId);
    const existing = this.messages.get(messageId);
    if (existing) return existing;
    return this.upsertMessage({
      id: messageId,
      type: "assistant",
      time: { created: Date.now() },
      agent: agent || "",
      model: model || null,
      content: [],
    });
  }

  recordFor(messageId) {
    return this.messages.get(messageId) || null;
  }

  beginStreamPart(messageId, kind, ordinal) {
    const record = this.recordFor(messageId);
    if (!record) return;
    if (record.emptyEl) {
      record.emptyEl.remove();
      record.emptyEl = null;
    }
    const body = record.el.querySelector(".oc-msg-body");
    if (!body) return;
    if (kind === "reasoning") {
      const details = body.createEl("details", { cls: "oc-reasoning is-streaming" });
      details.open = true;
      details.createEl("summary", { text: "Thinking…" });
      const el = details.createDiv({ cls: "oc-reasoning-body" });
      record.parts.set(`live:${kind}`, { el, details, kind, buffer: "" });
    } else {
      const el = body.createDiv({ cls: "oc-text is-streaming" });
      el.dataset.rendered = "streaming";
      record.parts.set(`live:${kind}`, { el, kind, buffer: "" });
    }
  }

  appendStreamDelta(messageId, kind, delta) {
    if (delta === undefined || delta === null) return;
    const record = this.recordFor(messageId);
    const part = record?.parts.get(`live:${kind}`);
    if (!part) return;
    part.buffer = (part.buffer || "") + delta;
    textPartSource.set(part.el, part.buffer);
    this.throttledPartUpdate(part, () => {
      part.el.setText(part.buffer);
    });
  }

  endStreamPart(messageId, kind, text) {
    const record = this.recordFor(messageId);
    const part = record?.parts.get(`live:${kind}`);
    if (!part) return;
    const finalText = typeof text === "string" ? text : part.buffer || "";
    record.parts.delete(`live:${kind}`);
    if (part.details) {
      part.details.removeClass("is-streaming");
      part.details.open = false;
      part.details.querySelector("summary")?.setText("Thinking");
      part.el.setText(finalText);
    } else if (part.kind === "text") {
      part.el.removeClass("is-streaming");
      delete part.el.dataset.rendered;
      this.renderTextPart(part.el, finalText, true);
    }
  }

  beginToolPart(messageId, callId, name) {
    const record = this.recordFor(messageId);
    if (!record || !callId) return;
    if (record.emptyEl) {
      record.emptyEl.remove();
      record.emptyEl = null;
    }
    const key = `tool:${callId}`;
    if (record.parts.has(key)) return;
    const body = record.el.querySelector(".oc-msg-body");
    if (!body) return;
    const part = this.renderToolPart(body, { name, state: { status: "streaming", input: "" } });
    record.parts.set(key, part);
  }

  updateToolPart(messageId, callId, update) {
    const record = this.recordFor(messageId);
    const part = record?.parts.get(`tool:${callId}`);
    if (!part || typeof update !== "function") return;
    update(part);
  }

  finishToolPart(messageId, callId, data, failed) {
    this.updateToolPart(messageId, callId, (part) => {
      if (failed) {
        part.setStatus("failed", "is-error");
        if (data.error) {
          part.outputWrap.createDiv({
            cls: "oc-msg-error",
            text: `Error: ${data.error.message || data.error.type || "tool failed"}`,
          });
        }
      } else {
        part.setStatus("done", "is-done");
        // Live completion at the streaming tail — expand so the fresh
        // output (e.g. a generated image) is visible immediately.
        if (Array.isArray(data.content)) this.renderToolOutput(part.outputWrap, data.content, { autoExpand: true });
        // Views the call's MCP server attached draw under it right away
        // (spec/019); the after-turn reconcile keeps them (§E).
        this.renderToolApps(part, mcpAppsFromTool(part.name, data.metadata, part.input));
      }
    });
  }

  finalizeStep(data) {
    const record = this.recordFor(data.assistantMessageID);
    if (!record) return;
    const tokens = formatTokens(data.tokens);
    if (tokens) {
      const meta = record.el.querySelector(".oc-msg-meta");
      if (meta) {
        if (!record.stepTokensEl || !record.stepTokensEl.isConnected) {
          record.stepTokensEl = meta.createSpan({ cls: "oc-msg-step-tokens" });
        }
        record.stepTokensEl.setText(` · ${tokens} tok`);
      }
      // The finished step's usage IS the context footprint — adopt it for
      // the header (TUI parity) without waiting for the next reconcile.
      this.contextTokens = data.tokens;
      this.contextModel = record.msg?.model || this.contextModel;
      this.renderHeader();
    }
  }

  // Newest-first scan of loaded records: the last assistant step with usage
  // is the session's context footprint. Runs after listing ingestion; live
  // steps cover the gaps via finalizeStep.
  recomputeContextUsage() {
    for (let i = this.order.length - 1; i >= 0; i--) {
      const record = this.messages.get(this.order[i]);
      const tokens = record?.msg?.tokens;
      if (record?.msg?.type === "assistant" && tokens && sumTokens(tokens) > 0) {
        this.contextTokens = tokens;
        this.contextModel = record.msg.model || this.contextModel;
        return;
      }
    }
  }

  throttledPartUpdate(part, apply) {
    apply();
    // Deltas arrive in bursts; DOM writes above are cheap textContent sets,
    // so a per-part throttle is enough without a scheduler.
  }

  scheduleReconcile() {
    if (this.reconcileTimer) window.clearTimeout(this.reconcileTimer);
    this.reconcileTimer = window.setTimeout(() => {
      this.reconcileTimer = null;
      this.reconcileNow();
    }, 700);
  }

  // Non-destructive reconcile: upserts latest messages + session header
  // without resetting the DOM (safe mid-stream, after reconnect, on focus).
  async reconcileNow() {
    if (this.unsubscribed || !this.sessionId || !this.driver || this.isDraft()) return;
    // v2 skips reconciling while the server is known-down (events will
    // recover it); file drivers keep retrying — reads are local and cheap.
    if (this.driver instanceof OpenCode2Driver && this.offline) return;
    try {
      // Cap the reconcile window: catching new tail messages does not
      // require re-fetching unbounded history every few seconds.
      const limit = Math.min(Math.max(DEFAULT_MESSAGE_PAGE, this.messages.size), 300);
      const response = await this.driver.listMessages(this.sessionId, { limit, order: "desc" });
      if (this.unsubscribed) return;
      const listed = [...(response?.data || [])];
      for (const message of [...listed].reverse()) {
        this.upsertMessage(message);
      }
      this.recomputeContextUsage();
      // Keep pending-inbox state honest (missed delivered/cancelled events
      // during an SSE gap resolve here); the listing disambiguates.
      await this.refreshInbox(new Set(listed.map((message) => message.id))).catch(() => {});
      const session = await this.driver.getSession(this.sessionId).catch(() => null);
      if (!this.unsubscribed && session) {
        this.session = session;
        this.renderHeader();
        this.renderBadge(); // the server's stamps for "how long" (spec/022)
      }
      this.lastLoadedAt = Date.now();
      if (this.offline) this.setOffline(false);
      if (this.driverCapabilities().permissions) {
        this.refreshPendingPermission().catch(() => {});
        this.refreshPendingQuestion().catch(() => {});
        this.refreshPendingDescendants().catch(() => {});
      }
    } catch {
      // ignore — the next event or manual refresh will retry
    }
  }

  async loadOlder() {
    if (this.loadingOlder || !this.cursorOlder || this.offline || !this.driver) return;
    this.loadingOlder = true;
    this.olderButton.setText("Loading…");
    const chat = this.chatEl;
    const beforeHeight = chat.scrollHeight;
    const beforeTop = chat.scrollTop;
    try {
      // Cursor-only request (cursors must not combine with order); pages
      // continue toward older messages in newest→oldest order. File
      // connectors use synthetic offset cursors over the parsed transcript.
      const response = await this.driver.listMessages(this.sessionId, {
        limit: DEFAULT_MESSAGE_PAGE,
        cursor: this.cursorOlder,
      });
      const list = response?.data || [];
      this.cursorOlder = response?.cursor?.next || null;
      // Older messages belong at the visual top = END of the DOM (the chat
      // is column-reverse). Batches arrive newest→oldest, so inserting each
      // before the "Load older" button keeps the DOM chronologically
      // newest-first.
      for (const message of list) {
        if (this.messages.has(message.id)) continue;
        const el = this.renderOlderMessageEl(message);
        chat.insertBefore(el, this.olderButton);
      }
      // Place the response buttons now (spec/021): they add height, and
      // the viewport anchor below has to see it.
      this.syncCopyControls();
      // Keep the viewport on the same content: content was added above
      // (column-reverse scrollTop is 0 at the bottom, negative upward).
      chat.scrollTop = beforeTop - (chat.scrollHeight - beforeHeight);
    } catch (error) {
      new Notice(`Could not load older messages: ${error.message}`);
    } finally {
      this.loadingOlder = false;
      this.olderButton.setText("Load older messages");
      this.olderButton.style.display = this.cursorOlder ? "" : "none";
    }
  }

  renderOlderMessageEl(message) {
    const record = { el: null, msg: message, json: "", parts: new Map() };
    const el = createDiv({ cls: "oc-msg" });
    record.el = el;
    this.renderMessageBody(record);
    this.messages.set(message.id, record);
    this.order.unshift(message.id);
    return el;
  }

  async send(delivery = "steer") {
    if (this.offline || !this.driver) return;
    const text = this.inputEl.value.trim();
    if (!text) return;
    // History records the attempt, not the success (spec/015) — a failed
    // send must stay recallable.
    this.rememberPrompt(text);
    if (this.isDraft()) {
      await this.sendDraft(text, delivery);
      return;
    }
    this.closeCommandMenu();
    this.inputEl.value = "";
    this.autoGrow();
    this.updateComposer();
    // The composer is fixed to the viewport bottom — a sent message must be
    // visible immediately, wherever the transcript was scrolled (spec/009).
    this.jumpToBottom(true);
    try {
      await this.deliverText(this.sessionId, text, delivery);
    } catch (error) {
      const restored = this.restoreComposerPrompt(text);
      new Notice(
        `Send failed: ${error.message}${restored ? " — prompt restored to the composer" : " — prompt kept in history (↑ or the clock button)"}`,
      );
    }
    this.updateComposer();
  }

  // Sends already-validated text to an existing session. Routes a leading
  // "/command" through the command endpoint when the name matches a loaded
  // server command (the TUI's rule — unknown /names stay plain prompts);
  // everything else goes through the prompt API. `delivery` ("steer"|
  // "queue", spec/010) applies to prompts only — the command endpoint
  // takes none.
  async deliverText(sessionId, text, delivery = "steer") {
    const parsed = parseComposerCommand(text);
    const known = parsed ? this.commands.some((command) => command?.name === parsed.name) : false;
    const response = known
      ? await this.driver.client.runCommand(sessionId, parsed.name, parsed.args)
      : await this.driver.client.prompt(sessionId, text, delivery);
    const user = response?.data;
    if (user?.id) {
      // Newer v2 answers with the inbox item (a `delivery` field marks it);
      // track it as pending so the chrome renders even if the enqueued
      // event races the response (spec/010).
      if (typeof user.delivery === "string") {
        const item = normalizeInboxItem(user);
        if (item) this.inbox.set(item.id, item);
      }
      const record = this.upsertMessage({
        id: user.id,
        type: "user",
        time: { created: user.time?.created || Date.now() },
        text: user.payload?.text || text,
      });
      if (record && this.pendingInbox(user.id)) this.renderMessageBody(record);
    } else if (known) {
      // Released v2 answers the command endpoint 204/no-body: no synthetic
      // bubble — the real message arrives via session.inbox.enqueued (or
      // this reconcile, if the event was missed).
      this.scheduleReconcile();
    } else {
      this.upsertMessage({
        id: `local-${Date.now()}`,
        type: "user",
        time: { created: Date.now() },
        text,
      });
    }
    this.setBusy(true);
  }

  // Drafts create the server session lazily with the first message, so no
  // empty sessions pile up when a draft is abandoned. Two failure phases,
  // each leaving the prompt recoverable (spec/015): a failed create never
  // cleared the composer; a failed first delivery restores it.
  async sendDraft(text, delivery = "steer") {
    let session = null;
    try {
      // Snippet config gate (spec/007): read-only diff of the snippet's
      // desired state against the live directory; a diff opens the
      // consent dialogue (install / proceed as-is). Cancel keeps the
      // message in the composer and writes nothing.
      if (this.snippetConfig) {
        const proceed = await runSnippetConfigGate(this.plugin, this.driver.client, this.draftDirectory, this.snippetConfig);
        if (!proceed) return;
      }
      // Missing-dir preflight (spec/015): local connectors can check the
      // draft directory before the round-trip — the server would reject
      // it anyway, and the failed create would eat the prompt.
      let localDirs = true;
      try {
        const capabilities = this.driver.directoryCapabilities?.() || { home: true, localDirs: true };
        localDirs = capabilities.localDirs !== undefined ? capabilities.localDirs : capabilities.home;
      } catch {
        /* defaults hold */
      }
      if (localDirs && !directoryExistsLocally(this.draftDirectory)) {
        new Notice(
          `Directory not found on this machine: ${this.draftDirectory} — create it or fix the configured dirs and send again; the prompt stays in the composer and history.`,
        );
        return;
      }
      const snippet = this.snippetConfig?.ephemeral || {};
      const created = await this.driver.client.request("/api/session", {
        method: "POST",
        body: {
          location: { directory: this.draftDirectory },
          model: this.selectedModelRef() || normalizeModelRef(snippet.model) || undefined,
          agent: this.selectedAgentId() || (snippet.agent ? String(snippet.agent) : undefined),
          permissions: Array.isArray(snippet.permissions) ? snippet.permissions : undefined,
        },
      });
      session = created?.data;
      if (!session?.id) throw new Error("server returned no session id");
      if (snippet.environment && isPlainObject(snippet.environment)) {
        try {
          await this.driver.client.setSessionEnvironment(session.id, snippet.environment);
        } catch (error) {
          new Notice(`Session environment not applied: ${error.message}`);
        }
      }
      this.draftDirectory = null;
      this.snippetConfig = null;
      this.session = session;
      this.bindSession(session.id);
      this.renderHeader();
      this.renderBadge();
      // The server resolved the default agent at creation — show it.
      this.selectAgentId(session.agent || "");
    } catch (error) {
      // Create failed before the composer was cleared — the prompt is
      // still in it (and in history via rememberPrompt).
      new Notice(`Could not create session: ${error.message} — prompt kept in the composer`);
      this.updateComposer();
      return;
    }
    this.closeCommandMenu();
    this.inputEl.value = "";
    this.autoGrow();
    this.jumpToBottom(true);
    try {
      await this.deliverText(session.id, text, delivery);
    } catch (error) {
      const restored = this.restoreComposerPrompt(text);
      new Notice(
        `Send failed: ${error.message}${restored ? " — prompt restored to the composer" : " — prompt kept in history (↑ or the clock button)"}`,
      );
    }
    this.updateComposer();
  }

  async stop() {
    if (this.offline || !this.sessionId || !this.driver) return;
    try {
      const response = await this.driver.client.interrupt(this.sessionId);
      if (response && response.interrupted) {
        new Notice("Session interrupted");
      }
    } catch (error) {
      new Notice(`Stop failed: ${error.message}`);
    }
  }
}

// Composer stash key (spec/020): a bound session by connector + id, a draft
// by its directory; null with neither (nothing to stash under).
function composerStashKey(connectorId, sessionId, draftDirectory) {
  if (sessionId) return `session:${connectorId || ""}:${sessionId}`;
  if (draftDirectory) return `draft:${connectorId || ""}:${draftDirectory}`;
  return null;
}

// ---------------------------------------------------------------------------
// Session chat tab (workspace leaf): a thin shell around SessionChatPane.
// The pane is bound to the view's content element, the leaf persists the
// pane's getState() shape, and the tab title follows the session.
// ---------------------------------------------------------------------------

class SessionChatView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    // ItemView creates its content element in the constructor, so the pane
    // can bind to it here; its fields stay writable before mount() —
    // Obsidian calls setState() before onOpen() on restore.
    this.pane = new SessionChatPane(this.contentEl, plugin, {
      sessionId: plugin.pendingSessionRef?.sessionId || null,
      connectorId: plugin.pendingSessionRef?.connectorId || null,
      draftDirectory: plugin.pendingDraftDirectory || null,
      snippetConfig: plugin.pendingSnippetConfig || null,
      prefill: plugin.pendingPrefill || null,
    });
    plugin.pendingSessionRef = null;
    plugin.pendingDraftDirectory = null;
    plugin.pendingSnippetConfig = null;
    plugin.pendingPrefill = null;
  }

  getViewType() {
    return VIEW_TYPE_SESSION;
  }

  getDisplayText() {
    const title = this.pane?.session?.title;
    return title ? `Chat: ${title}` : "OpenCode session";
  }

  getIcon() {
    return "message-square";
  }

  getState() {
    return this.pane.getState();
  }

  async setState(state, result) {
    this.pane.applyState(state);
    return super.setState ? super.setState(state, result) : undefined;
  }

  async onOpen() {
    // addChild: the pane's registered events/dom listeners unload with the
    // leaf (its onunload repeats the teardown).
    this.addChild(this.pane);
    await this.pane.mount();
  }

  async onClose() {
    this.pane?.teardown();
  }

  // Host-facing pass-through for the dialogue's handoff (spec/020).
  receivePrefill(prefill) {
    this.pane?.receivePrefill(prefill);
  }
}

// ---------------------------------------------------------------------------
// New-session directory picker body (shared by the tab view and the session
// dialogue's picker phase, spec/020): card list of the configured working
// directories; picking one calls onPick(directory). `heading: false` drops
// the in-content heading — the dialogue titles itself.
// ---------------------------------------------------------------------------

function renderDirectoryPicker(container, plugin, { directories, connectorId, snippetConfig, onPick, heading = true }) {
  container.empty();
  if (heading) {
    const header = container.createDiv({ cls: "oc-picker-header" });
    header.createEl("h2", { text: "New OpenCode session" });
    header.createDiv({
      cls: "oc-picker-sub",
      text: "Pick a working directory — the session is created when you send the first message.",
    });
  }
  const cards = container.createDiv({ cls: "opencode-sessions-cards" });
  for (const directory of directories) {
    const card = cards.createDiv({ cls: "opencode-sessions-card" });
    card.addEventListener("click", () => onPick(directory));
    const head = card.createDiv({ cls: "opencode-sessions-card-head" });
    const titleWrap = head.createSpan({ cls: "oc-picker-title" });
    setIcon(titleWrap.createSpan({ cls: "oc-picker-icon" }), "folder");
    titleWrap.createSpan({
      cls: "opencode-sessions-card-title",
      text: directory === plugin.vaultRoot ? "This vault" : path.basename(directory) || directory,
    });
    // Per-card ⋮: the same working-directory section as the chat header —
    // copy/open/terminal a candidate directory before picking it. The card
    // itself is the click target, so the button stops propagation.
    const headRight = head.createSpan({ cls: "opencode-sessions-card-head-right" });
    const menuButton = headRight.createEl("button", {
      cls: "opencode-sessions-card-menu",
      attr: { "aria-label": "Directory actions", title: "Directory actions" },
    });
    setIcon(menuButton, "more-vertical");
    menuButton.addEventListener("click", (event) => {
      event.stopPropagation();
      const menu = new Menu();
      appendDirectoryMenuItems(menu, directory, false);
      menu.showAtMouseEvent(event);
    });
    card.createDiv({
      cls: "opencode-sessions-card-meta",
      text: displayDirectory(directory, plugin.vaultRoot),
    });
    card.createDiv({
      cls: "opencode-sessions-card-sub",
      text: directory,
    });
  }
}

// ---------------------------------------------------------------------------
// Session dialogue (spec/020): the full chat inside a wide modal — opened
// from a dashboard card's picture-in-picture button, or by the "+ New
// session" flow (a directory picker first when several directories are
// configured; the draft chat then replaces it in place). One pane at a
// time. Session links inside the chat (subsession → main session, subagent
// cards) navigate in place through a history of visited panes — the header's
// back arrow walks it and closes the dialogue at its end. "Open in separate
// page" hands the pane to a workspace tab. Closing with unsent composer text
// stashes it for the next composer of that session.
// ---------------------------------------------------------------------------

class SessionChatModal extends Modal {
  // options: { picker: { directories, connectorId, snippetConfig } } for the
  // picker phase, or { pane: <SessionChatPane options> } for the chat phase.
  constructor(app, plugin, options = {}) {
    super(app);
    this.plugin = plugin;
    this.picker = options.picker || null;
    this.paneOptions = options.pane || null;
    this.pane = null;
    this.history = []; // getState() snapshots (+ unsent text) of panes left behind
    this.closed = false;
    this.handingOff = false;
  }

  async onOpen() {
    this.modalEl.addClass("vibed-chat-modal");
    this.plugin.dialogueModals.add(this);
    if (this.picker) {
      this.renderPicker();
      return;
    }
    await this.showPane(this.paneOptions || {}, { push: false });
  }

  onClose() {
    this.closed = true;
    this.plugin.dialogueModals.delete(this);
    // stash: true — a plain close keeps unsent text for the next composer of
    // this session (a handoff/navigation already carried it elsewhere).
    this.disposePane(this.pane, { stash: true });
    this.pane = null;
    this.history = [];
  }

  disposePane(pane, { stash }) {
    if (!pane) return;
    pane.teardown({ stash });
    try {
      pane.unload();
    } catch {
      // never loaded — nothing to release
    }
  }

  // Swaps the current pane for a new one. `push` snapshots the pane left
  // behind (its state + unsent composer text) so back() remounts it as it
  // was; the text is carried into the snapshot, never stashed twice.
  async showPane(options, { push = true } = {}) {
    const previous = this.pane;
    if (previous) {
      if (push) {
        this.history.push({ ...previous.getState(), prefill: { text: previous.inputEl?.value || "" } });
      }
      this.disposePane(previous, { stash: false });
      this.pane = null;
    }
    this.modalEl.removeClass("vibed-chat-picker");
    this.contentEl.empty();
    // Title before the session's own arrives (renderHeader mirrors it):
    // an empty Obsidian modal title hides the whole title bar, so it must
    // never collapse and re-open mid-load.
    this.setTitle(options.draftDirectory ? "New session" : "OpenCode session");
    const container = this.contentEl.createDiv({ cls: "vibed-chat-pane" });
    const pane = new SessionChatPane(container, this.plugin, {
      ...options,
      dialogue: {
        navigate: (ref) => this.navigate(ref),
        back: () => this.back(),
        openInTab: () => this.openInTab(),
        setTitle: (text) => this.setTitle(text),
      },
    });
    this.pane = pane;
    pane.load();
    try {
      await pane.mount();
    } catch (error) {
      new Notice(`Could not open session: ${error.message}`);
    }
    if (this.closed || this.pane !== pane) return;
    pane.focusComposer();
  }

  // Picker phase: the directory cards; picking one replaces them with the
  // draft chat in place.
  renderPicker() {
    this.setTitle("New session");
    this.modalEl.addClass("vibed-chat-picker");
    renderDirectoryPicker(this.contentEl, this.plugin, {
      directories: this.picker.directories,
      connectorId: this.picker.connectorId,
      snippetConfig: this.picker.snippetConfig,
      heading: false,
      onPick: (directory) =>
        this.showPane(
          {
            draftDirectory: directory,
            connectorId: this.picker.connectorId,
            snippetConfig: this.picker.snippetConfig,
          },
          { push: false },
        ),
    });
  }

  // In-place navigation (subsession → main session, subagent cards).
  async navigate(ref) {
    const { connectorId, sessionId, unknownConnector } = this.plugin.resolveSessionRef(ref);
    if (unknownConnector) {
      new Notice(`Unknown connector: ${unknownConnector}`);
      return;
    }
    // Links stay inside the current pane's connector.
    const owner = connectorId || this.pane?.connectorId || null;
    // Already there (or a double click mid-swap): nothing to do.
    if (!sessionId || !this.pane || this.pane.sessionId === sessionId) return;
    await this.showPane({ sessionId, connectorId: owner }, { push: true });
  }

  // Header back arrow: the previous session of this dialogue, or close.
  back() {
    const previous = this.history.pop();
    if (!previous) {
      this.close();
      return;
    }
    this.showPane(previous, { push: false });
  }

  // "Open in separate page": the pane's session — draft or running —
  // continues in a workspace tab with the composer state carried along.
  openInTab() {
    const pane = this.pane;
    if (!pane || this.handingOff) return;
    this.handingOff = true;
    const handoff = pane.handoff();
    this.disposePane(pane, { stash: false }); // the text is carried, not stashed
    this.pane = null;
    this.close();
    this.plugin.continueInTab(handoff);
  }
}

// ---------------------------------------------------------------------------
// New-session directory picker tab. Since spec/020 the "+ New session" flow
// runs inside the session dialogue instead; the view stays registered so a
// saved layout that still references it restores cleanly.
// ---------------------------------------------------------------------------

class NewSessionView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.directories = plugin.pendingPickerDirectories || null;
    this.connectorId = plugin.pendingPickerConnectorId || null;
    this.snippetConfig = plugin.pendingPickerSnippetConfig || null;
    plugin.pendingPickerDirectories = null;
    plugin.pendingPickerConnectorId = null;
    plugin.pendingPickerSnippetConfig = null;
  }

  getViewType() {
    return VIEW_TYPE_NEW_SESSION;
  }

  getDisplayText() {
    return "New OpenCode session";
  }

  getIcon() {
    return "plus";
  }

  setDirectories(directories, connectorId = null, snippetConfig = null) {
    this.directories = directories;
    this.connectorId = connectorId;
    this.snippetConfig = snippetConfig;
    if (this.contentEl) this.render();
  }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("opencode-new-session-view");
    this.render();
  }

  render() {
    if (!this.directories) return;
    renderDirectoryPicker(this.contentEl, this.plugin, {
      directories: this.directories,
      connectorId: this.connectorId,
      snippetConfig: this.snippetConfig,
      onPick: (directory) => this.plugin.openSessionDraft(directory, this.connectorId, this.snippetConfig),
    });
  }
}

// ---------------------------------------------------------------------------
// Snippet config dialogue + install. The gate is read-only up to the
// moment the user clicks Install; from there vibed owns exactly two files
// in the session root (.opencode/opencode.json merge, .opencode/vibed.json
// manifest) and runs the snippet's skill-installer commands. Existing
// config values are never rendered — GET /api/config responses can carry
// credentials, so the diff shows paths, kinds, and the snippet's own
// declared values only.
// ---------------------------------------------------------------------------

// Runs one skill installer in the session root, streaming output lines to
// onLine. Installer strings are shell commands by design (npx skills add
// owner/repo, …). The child is detached: closing the dialogue never kills
// a half-run installer — the next session start re-checks the result.
function runInstallCommand(command, directory, onLine) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, { shell: true, cwd: directory, detached: true });
    } catch (error) {
      onLine(`spawn failed: ${error.message}`);
      resolve(-1);
      return;
    }
    try {
      child.unref();
    } catch {
      // already reaped — output listeners below still fire what they can
    }
    const emit = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const text = line.trimEnd();
        if (text) onLine(text);
      }
    };
    child.stdout?.on("data", emit);
    child.stderr?.on("data", emit);
    child.on("error", (error) => {
      onLine(`spawn failed: ${error.message}`);
      resolve(-1);
    });
    child.on("close", (code) => resolve(code ?? -1));
  });
}

// All leaf dot-paths of a desired root state (skills excluded — sources
// use union semantics). This is the full desired set, NOT the unsatisfied
// subset: retraction decisions must compare against everything the
// snippet still wants.
function rootStateLeafPaths(rootState) {
  const paths = [];
  const walk = (want, prefix) => {
    for (const [key, value] of Object.entries(want || {})) {
      const at = prefix ? `${prefix}.${key}` : key;
      if (isPlainObject(value)) walk(value, at);
      else paths.push(at);
    }
  };
  const { skills, ...rest } = rootState || {};
  walk(rest, "");
  return paths;
}

// Merges the snippet's unsatisfied root-state paths into <root>/.opencode/
// opencode.json — the highest-precedence slot, so the write wins without
// touching any other discovered file. The x-vibed marker records the
// dot-paths vibed placed; paths the snippet later drops are retracted only
// when the marker owns them. User-authored keys are never deleted. The
// skills array merges as a union so the local file cannot shadow sources
// provided by an ancestor config.
function applyRootStateToConfig(directory, rootState, changes, missingSources, effective) {
  const local = readLocalOpenCodeConfig(directory);
  if (local.existed && local.parseError) {
    throw new Error(
      `cannot merge into ${localOpenCodeConfigPath(directory)} — ${local.parseError} (JSONC files must be merged manually)`,
    );
  }
  const config = local.config || {};
  const previousMarker = isPlainObject(config[VIBED_MARKER_KEY]) ? config[VIBED_MARKER_KEY] : {};
  const previousPaths = Array.isArray(previousMarker.keys) ? previousMarker.keys.map(String) : [];
  // The full desired set governs retraction and the marker; `changes`
  // (the unsatisfied subset) only builds the overlay. Recording a path
  // the snippet wants but an ancestor already satisfies would be wrong —
  // hence the present-in-file filter on the marker below.
  const desiredPaths = rootStateLeafPaths(rootState);

  const overlay = {};
  for (const change of changes) setPath(overlay, change.path, getPath(rootState, change.path));
  if (missingSources.length) {
    const existing = Array.isArray(config.skills)
      ? config.skills.map(String)
      : Array.isArray(isPlainObject(effective) ? effective.skills : null)
        ? effective.skills.map(String)
        : [];
    overlay.skills = [...new Set([...existing, ...missingSources.map(String)])];
  }

  let next = deepMerge(config, overlay);
  const retracted = [];
  for (const previous of previousPaths) {
    if (desiredPaths.includes(previous)) continue;
    deletePath(next, previous); // marker-owned path the snippet retracted
    retracted.push(previous);
  }
  // A retract can leave empty object husks ("mcp.servers.x.url" retracts
  // → "mcp.servers.x" → maybe "mcp.servers"). Drop those, and only those,
  // bottom-up so unrelated user keys are untouched.
  for (const dotted of retracted) {
    const parts = dotted.split(".");
    for (let leafIndex = parts.length - 1; leafIndex >= 1; leafIndex -= 1) {
      const container = getPath(next, parts.slice(0, leafIndex).join("."));
      if (!isPlainObject(container) || Object.keys(container).length) break;
      if (leafIndex === 1) {
        delete next[parts[0]];
      } else {
        const parent = getPath(next, parts.slice(0, leafIndex - 1).join("."));
        if (!isPlainObject(parent)) break;
        delete parent[parts[leafIndex - 1]];
      }
    }
  }
  next[VIBED_MARKER_KEY] = {
    managed: true,
    keys: desiredPaths.filter((dotted) => getPath(next, dotted) !== undefined),
  };
  writeLocalOpenCodeConfig(directory, next);
}

function clientIsLocal(client) {
  try {
    const url = new URL(client.endpoint?.baseUrl || "");
    return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

// Truncates a snippet-declared value for the diff view. Only snippet
// values ever pass through here — live config values stay unread.
function previewSnippetValue(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = "…";
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

// Sync tool (spec/018): the block's `opencode:` config against each
// directory's .opencode/opencode.json — per-key status, the file as it is
// and as it would be after applying, and Apply. This is the only place
// the generator writes.
class OpenCodeSyncModal extends Modal {
  constructor(app, context) {
    super(app);
    this.context = context; // { directories, desired, client, onChange }
    this.applying = false;
  }

  onOpen() {
    this.titleEl.setText("Sync OpenCode config");
    this.modalEl.addClass("oc-sync-modal");
    this.bodyEl = this.contentEl.createDiv({ cls: "oc-sync-body" });
    this.refresh();
  }

  refresh() {
    this.statuses = this.context.directories.map((directory) => openCodeSyncStatus(directory, this.context.desired));
    this.renderBody();
  }

  renderBody() {
    this.bodyEl.empty();
    this.bodyEl.createDiv({
      cls: "oc-sync-intro",
      text: "Each key below replaces that key in the directory's .opencode/opencode.json; every other key of the file is kept.",
    });
    if (this.context.overlap?.length) {
      this.bodyEl.createDiv({
        cls: "oc-sync-overlap",
        text: `${this.context.overlap.map((key) => `"${key}"`).join(", ")} also declared as a legacy key in this block — the session-start gate merges it, this tool replaces it. Keep one form.`,
      });
    }
    const pending = this.statuses.filter((status) => status.plan && !status.plan.inSync);
    if (pending.length > 1) {
      const actions = this.bodyEl.createDiv({ cls: "oc-sync-actions" });
      const button = actions.createEl("button", { cls: "oc-sync-apply mod-cta", text: `Apply all (${pending.length})` });
      button.disabled = this.applying;
      button.addEventListener("click", () => this.apply(pending));
    }
    for (const status of this.statuses) this.renderDirectory(status);
  }

  renderDirectory(status) {
    const section = this.bodyEl.createDiv({ cls: "oc-sync-dir" });
    const head = section.createDiv({ cls: "oc-sync-dir-head" });
    head.createEl("code", { cls: "oc-sync-dir-path", text: shortDirectory(status.directory) });
    if (status.error) {
      head.createSpan({ cls: "oc-sync-chip is-error", text: "Cannot read file" });
      section.createDiv({
        cls: "oc-sync-empty",
        text: `${shortDirectory(localOpenCodeConfigPath(status.directory))} — ${status.error}`,
      });
      return;
    }
    const { plan } = status;
    const changes = plan.keys.filter((entry) => entry.kind !== "same").length;
    head.createSpan({
      cls: `oc-sync-chip ${plan.inSync ? "is-synced" : "is-pending"}`,
      text: plan.inSync ? "In sync" : `${changes} to apply`,
    });

    // One row per declared key: its status and, when relevant, how it
    // relates to OpenCode's config (deprecated, global-only, unknown).
    const keys = section.createDiv({ cls: "oc-sync-keys" });
    for (const entry of plan.keys) {
      const row = keys.createDiv({ cls: "oc-sync-key" });
      row.createSpan({
        cls: `oc-sync-chip is-${entry.kind}`,
        text: { add: "add", replace: "replace", same: "unchanged" }[entry.kind],
      });
      row.createEl("code", { cls: "oc-sync-key-name", text: entry.key });
      if (entry.note) row.createSpan({ cls: "oc-sync-key-note", text: entry.note });
    }
    if (plan.inSync) return;

    // Side by side: the file as it is and as it would be, with the blocks
    // of keys that change highlighted on both sides.
    const changed = new Set(plan.keys.filter((entry) => entry.kind !== "same").map((entry) => entry.key));
    const columns = section.createDiv({ cls: "oc-sync-diff" });
    this.renderColumn(columns, "Current", status.current || {}, changed);
    this.renderColumn(columns, "After apply", plan.after, changed);
    const actions = section.createDiv({ cls: "oc-sync-actions" });
    const button = actions.createEl("button", { cls: "oc-sync-apply mod-cta", text: "Apply" });
    button.disabled = this.applying;
    button.addEventListener("click", () => this.apply([status]));
  }

  renderColumn(parent, title, value, changed) {
    const column = parent.createDiv({ cls: "oc-sync-col" });
    column.createDiv({ cls: "oc-sync-col-title", text: title });
    const pre = column.createEl("pre", { cls: "oc-sync-pre" });
    for (const block of topLevelJsonBlocks(value)) {
      pre.createDiv({
        cls: block.key !== null && changed.has(block.key) ? "oc-sync-block is-changed" : "oc-sync-block",
        text: block.lines.join("\n"),
      });
    }
  }

  // Writes the given directories' files, asks the server to reload its
  // config (best effort — the files are written regardless) and re-reads.
  async apply(statuses) {
    const list = statuses.filter((status) => status.plan && !status.error && !status.plan.inSync);
    if (!list.length || this.applying) return;
    this.applying = true;
    const written = [];
    for (const status of list) {
      try {
        writeLocalOpenCodeConfig(status.directory, status.plan.after);
        written.push(shortDirectory(status.directory));
      } catch (error) {
        new Notice(`OpenCode config not written for ${shortDirectory(status.directory)}: ${error.message}`);
      }
    }
    if (written.length) {
      try {
        await this.context.client?.reloadConfig?.();
      } catch {
        /* the files are written regardless */
      }
      new Notice(
        written.length === 1
          ? `OpenCode config written to ${written[0]}`
          : `OpenCode config written to ${written.length} directories`,
      );
      this.context.onChange?.();
    }
    this.applying = false;
    this.refresh();
  }
}

class SnippetConfigModal extends Modal {
  constructor(app, client, snippet, details, done) {
    super(app);
    this.client = client;
    this.snippet = snippet;
    this.details = details;
    this.done = done;
    this.settled = false;
    this.logEl = null;
  }

  finish(choice) {
    if (this.settled) return;
    this.settled = true;
    this.close();
    this.done(choice);
  }

  onClose() {
    // ESC / backdrop during the choice phase means abort; after install it
    // means "start as-is" — either way the promise must not dangle.
    this.finish(this.installed ? "install" : "cancel");
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("oc-configdiff");
    this.titleEl.setText("Session config differs");

    const header = contentEl.createDiv({ cls: "oc-configdiff-sub" });
    header.createSpan({ text: "The snippet wants config that " });
    header.createEl("code", { text: displayDirectory(this.details.directory, null) });
    header.createSpan({ text: " does not provide yet. Install writes .opencode/opencode.json in that directory." });

    this.renderDiff(contentEl);
    this.renderInstalls(contentEl);
    this.logEl = contentEl.createDiv({ cls: "oc-configdiff-log", attr: { style: "display:none" } });
    this.renderButtons(contentEl);
  }

  renderDiff(container) {
    const changes = this.details.changes;
    const missingSources = this.details.missingSources;
    const rootState = this.snippet.rootState;
    if (!changes.length && !missingSources.length) return;
    const section = container.createDiv({ cls: "oc-configdiff-group" });
    section.createDiv({ cls: "oc-configdiff-title", text: "Config changes" });
    for (const change of changes) {
      this.renderRow(section, change.kind, change.path, getPath(rootState, change.path));
    }
    for (const source of missingSources) {
      this.renderRow(section, "add", `skills: ${source}`, null);
    }
  }

  renderInstalls(container) {
    if (!this.details.installs.length) return;
    const section = container.createDiv({ cls: "oc-configdiff-group" });
    section.createDiv({ cls: "oc-configdiff-title", text: "Skills to install" });
    for (const entry of this.details.installs) {
      const row = section.createDiv({ cls: "oc-configdiff-row" });
      row.createSpan({ cls: "oc-configdiff-kind oc-configdiff-kind-add", text: "install" });
      row.createSpan({ cls: "oc-configdiff-path", text: entry.id || "new skill" });
      row.createSpan({ cls: "oc-configdiff-value", text: entry.install });
    }
    section.createDiv({
      cls: "oc-configdiff-note",
      text: "Install commands run in the session directory via your shell. Their output streams below while installing.",
    });
  }

  renderRow(section, kind, path, value) {
    const row = section.createDiv({ cls: "oc-configdiff-row" });
    row.createSpan({ cls: `oc-configdiff-kind oc-configdiff-kind-${kind}`, text: kind });
    row.createSpan({ cls: "oc-configdiff-path", text: path });
    if (value !== null && value !== undefined) {
      row.createSpan({ cls: "oc-configdiff-value", text: previewSnippetValue(value) });
    }
  }

  renderButtons(container) {
    this.buttonsEl = container.createDiv({ cls: "oc-configdiff-buttons" });
    if (this.installed) {
      this.renderPostInstallButtons();
      return;
    }
    const local = clientIsLocal(this.client);
    const install = this.buttonsEl.createEl("button", {
      text: local ? "Install & start" : "Install needs a local server",
      cls: "mod-cta",
    });
    install.disabled = !local;
    if (!local) {
      install.title = "This connector talks to a remote OpenCode server — vibed cannot write its filesystem.";
    }
    install.addEventListener("click", () => this.runInstall());
    const asIs = this.buttonsEl.createEl("button", { text: "Proceed as-is" });
    asIs.addEventListener("click", () => this.finish("as-is"));
  }

  renderPostInstallButtons() {
    this.buttonsEl.empty();
    const start = this.buttonsEl.createEl("button", { text: "Start session", cls: "mod-cta" });
    start.addEventListener("click", () => this.finish("install"));
    const cancel = this.buttonsEl.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.finish("cancel"));
  }

  log(text) {
    if (!this.logEl) return;
    if (this.logEl.style.display === "none") this.logEl.style.display = "";
    this.logEl.appendText(`${text}\n`);
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  async runInstall() {
    for (const button of this.buttonsEl.querySelectorAll("button")) button.disabled = true;
    const { directory } = this.details;
    const problems = [];

    if (this.details.changes.length || this.details.missingSources.length) {
      try {
        applyRootStateToConfig(directory, this.snippet.rootState, this.details.changes, this.details.missingSources, this.details.effective);
        this.log("config merged into .opencode/opencode.json");
      } catch (error) {
        problems.push(error.message);
        this.log(`config: ${error.message}`);
      }
    }

    const manifest = readSkillManifest(directory);
    for (const entry of this.details.installs) {
      this.log(`$ ${entry.install}`);
      const code = await runInstallCommand(entry.install, directory, (line) => this.log(line));
      let learnedIds = [];
      try {
        const response = await this.client.skillList(directory);
        const ids = new Set((Array.isArray(response?.data) ? response.data : []).map((skill) => skill?.id).filter(Boolean));
        learnedIds = [...ids].filter((id) => !this.details.skillIds.has(id));
        if (entry.id && ids.has(entry.id)) learnedIds = [...new Set([...learnedIds, entry.id])];
        this.details.skillIds = ids; // later commands diff against the updated list
      } catch (error) {
        this.log(`could not re-check skills: ${error.message}`);
      }
      const key = normalizeInstallCommand(entry.install);
      manifest.installs = manifest.installs.filter(
        (item) => normalizeInstallCommand(item.command) !== key,
      );
      manifest.installs.push({ command: entry.install, ids: learnedIds });
      writeSkillManifest(directory, manifest);
      if (code !== 0) problems.push(`"${entry.install}" exited with code ${code}`);
      this.log(`exit ${code}${learnedIds.length ? ` — new skills: ${learnedIds.join(", ")}` : ""}`);
    }

    try {
      await this.client.reloadConfig();
      this.log("server config reloaded");
    } catch (error) {
      this.log(`reload failed: ${error.message}`);
    }

    // Verify: re-run the read-only diff. Whatever remains is reported, not
    // hidden — a no-op installer shows up here as "still missing".
    let remaining = null;
    try {
      const [chain, skills] = await Promise.all([
        this.client.configChain(directory),
        this.client.skillList(directory),
      ]);
      const effective = mergeConfigChain(chain);
      const changes = diffRootState(this.snippet.rootState, effective);
      const missingSources = missingSkillSources(this.snippet.rootState.skills, effective);
      const ids = new Set((Array.isArray(skills?.data) ? skills.data : []).map((skill) => skill?.id).filter(Boolean));
      const pending = checkSkillInstalls(this.snippet.installs, ids, readSkillManifest(directory)).filter(
        (entry) => !entry.satisfied,
      );
      remaining = { changes, missingSources, pending };
    } catch (error) {
      this.log(`verify failed: ${error.message}`);
    }

    this.installed = true;
    const summary = this.logEl.createDiv({ cls: "oc-configdiff-summary" });
    if (problems.length) {
      summary.addClass("oc-configdiff-problems");
      summary.setText(`Finished with problems — the session will start with whatever is in place. ${problems.join("; ")}`);
    } else if (remaining && (remaining.changes.length || remaining.missingSources.length || remaining.pending.length)) {
      summary.setText("Applied, but some items are still not satisfied — the session starts with the current state.");
    } else {
      summary.setText("Applied — config now matches the snippet.");
    }
    this.renderPostInstallButtons();
  }
}

// Session environment popup (spec/009): what the server exposes for the
// session's directory — MCP servers with statuses (+ connect/disconnect),
// slash commands, and skills. Sections degrade independently; every action
// re-fetches the picture. While open, `mcp.status.changed` events for this
// driver/location re-fetch the MCP list live (spec/017).
class SessionEnvironmentModal extends Modal {
  constructor(app, client, directory, driver = null) {
    super(app);
    this.client = client;
    this.directory = directory || null;
    this.driver = driver;
    this.mcp = [];
    this.commands = [];
    this.skills = [];
    this.loadFailed = false;
    this.liveRefreshTimer = null;
    this.unsubscribeMcp = null;
    this.actionInFlight = false;
  }

  onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("oc-env");
    this.titleEl.setText("Session environment");
    const sub = this.contentEl.createDiv({ cls: "oc-env-sub" });
    const subText = sub.createDiv({ cls: "oc-env-sub-text" });
    subText.setText(
      this.directory
        ? `What the server provides for ${displayDirectory(this.directory, null)} — MCP servers, slash commands, skills.`
        : "What the server provides — MCP servers, slash commands, skills.",
    );
    const refresh = sub.createEl("button", {
      cls: "oc-env-refresh",
      text: "Refresh",
      attr: { "aria-label": "Refresh", title: "Re-fetch MCP servers, commands, skills" },
    });
    refresh.addEventListener("click", () => this.load());
    this.bodyEl = this.contentEl.createDiv({ cls: "oc-env-body" });
    this.bodyEl.createDiv({ cls: "oc-env-loading", text: "Loading…" });
    // Live statuses (spec/017): the shared event stream reports every flip;
    // the popup listens only while it is open, and only for its own server.
    const hub = this.driver?.plugin?.mcpStatusHub;
    if (hub) {
      this.unsubscribeMcp = hub.subscribe({
        driver: this.driver,
        directory: this.directory,
        refresh: () => this.scheduleLiveRefresh(),
      });
    }
    this.load();
  }

  onClose() {
    if (this.liveRefreshTimer) window.clearTimeout(this.liveRefreshTimer);
    this.liveRefreshTimer = null;
    if (this.unsubscribeMcp) this.unsubscribeMcp();
    this.unsubscribeMcp = null;
    this.bodyEl = null; // in-flight fetches must not render into a closed modal
  }

  // Statuses flip in bursts (a server connecting emits several events), so
  // one re-fetch serves a burst — and never while a connect/disconnect is in
  // flight: that action re-fetches the whole picture when it ends.
  scheduleLiveRefresh() {
    if (this.actionInFlight || this.liveRefreshTimer || !this.bodyEl) return;
    this.liveRefreshTimer = window.setTimeout(() => {
      this.liveRefreshTimer = null;
      this.loadMcp();
    }, 300);
  }

  async loadMcp() {
    const mcp = await this.client.mcpList(this.directory).catch(() => null);
    if (!this.bodyEl) return; // closed while fetching
    if (mcp) this.mcp = normalizeMcpList(mcp); // a failed poll keeps the last picture
    this.renderBody();
  }

  async load() {
    const [mcp, commands, skills] = await Promise.all([
      this.client.mcpList(this.directory).catch(() => null),
      this.client.commands(this.directory).catch(() => null),
      this.client.skillList(this.directory).catch(() => null),
    ]);
    // Distinguish "nothing configured" from "nothing fetched": sections
    // degrade independently, but a total failure is a server problem.
    this.loadFailed = mcp === null && commands === null && skills === null;
    this.mcp = mcp ? normalizeMcpList(mcp) : [];
    this.commands = commands ? normalizeCommandList(commands) : [];
    this.skills = skills ? normalizeSkillList(skills) : [];
    if (!this.bodyEl) return; // closed while fetching
    this.renderBody();
  }

  renderBody() {
    this.bodyEl.empty();
    if (this.loadFailed) {
      this.bodyEl.createDiv({ cls: "oc-env-empty", text: "Server unreachable — could not fetch anything. Try Refresh." });
      return;
    }
    this.renderMcpSection();
    this.renderListSection("Slash commands", this.commands, "Type /name in the composer to run one.");
    this.renderListSection("Skills", this.skills, "");
    if (!this.mcp.length && !this.commands.length && !this.skills.length) {
      this.bodyEl.createDiv({ cls: "oc-env-empty", text: "Nothing configured for this directory." });
    }
  }

  renderMcpSection() {
    const section = this.bodyEl.createDiv({ cls: "oc-env-group" });
    const head = section.createDiv({ cls: "oc-env-group-head" });
    head.createSpan({ cls: "oc-env-group-title", text: "MCP servers" });
    const connected = this.mcp.filter((server) => server.status === "connected").length;
    head.createSpan({ cls: "oc-env-group-count", text: `${connected} connected · ${this.mcp.length} total` });
    if (!this.mcp.length) {
      section.createDiv({ cls: "oc-env-empty", text: "No MCP servers configured for this directory." });
      return;
    }
    for (const server of this.mcp) {
      const row = section.createDiv({ cls: "oc-env-row" });
      const main = row.createDiv({ cls: "oc-env-row-main" });
      // v2.4+ servers carry a display title ("Context7" for `context7`);
      // the config name stays visible beside it — it is what config files
      // and the connect/disconnect actions use.
      const titled = server.title && server.title !== server.name;
      main.createSpan({ cls: "oc-env-name", text: titled ? server.title : server.name });
      if (titled) main.createSpan({ cls: "oc-env-item-desc", text: server.name });
      const meta = mcpStatusMeta(server.status);
      main.createSpan({ cls: `oc-env-status oc-env-status-${meta.cls}`, text: meta.label });
      if (server.error) row.createDiv({ cls: "oc-env-error", text: server.error });
      const action = row.createEl("button", {
        cls: "oc-env-action",
        text: server.status === "connected" ? "Disconnect" : "Connect",
      });
      action.addEventListener("click", () => this.runMcpAction(server, action));
    }
  }

  renderListSection(title, items, hint) {
    const section = this.bodyEl.createDiv({ cls: "oc-env-group" });
    const head = section.createDiv({ cls: "oc-env-group-head" });
    head.createSpan({ cls: "oc-env-group-title", text: title });
    head.createSpan({ cls: "oc-env-group-count", text: String(items.length) });
    if (hint) section.createDiv({ cls: "oc-env-hint", text: hint });
    if (!items.length) {
      section.createDiv({ cls: "oc-env-empty", text: "None." });
      return;
    }
    for (const item of items.slice(0, 50)) {
      const row = section.createDiv({ cls: "oc-env-row oc-env-row-plain" });
      row.createSpan({ cls: "oc-env-name", text: item.name });
      if (item.description) row.createSpan({ cls: "oc-env-item-desc", text: item.description });
    }
    if (items.length > 50) {
      section.createDiv({ cls: "oc-env-empty", text: `… and ${items.length - 50} more` });
    }
  }

  // The row's button: connect (also for a server the config disabled — at
  // runtime, until the server restarts) or disconnect, in the session's
  // directory — the one the list above it shows.
  async runMcpAction(server, button) {
    const action = server.status === "connected" ? "disconnect" : "connect";
    this.actionInFlight = true;
    button.disabled = true;
    button.setText("…");
    try {
      const response = await this.client.mcpServerAction(server.name, action, this.directory);
      const result = isPlainObject(response?.data) ? response.data : isPlainObject(response) ? response : {};
      if (result.authorizationUrl) {
        new Notice(`${server.name}: authorization required — opening the authorization page`);
        if (typeof window !== "undefined" && window.open) window.open(String(result.authorizationUrl), "_blank");
      } else {
        new Notice(`${server.name}: ${action === "connect" ? "connect requested" : "disconnected"}`);
      }
    } catch (error) {
      new Notice(`${server.name}: ${error.message}`);
    }
    this.actionInFlight = false;
    // Re-fetch: statuses changed (and the row rebuild re-enables buttons).
    await this.load();
  }
}

// Session-start gate. Read-only until the user consents: fetches the
// location's config chain and skill list, diffs the snippet against them,
// and opens the dialogue only when something is actually missing. Resolves
// true unless the user cancels; server-unreachable degrades to as-is (the
// session create surfaces the real error).
async function runSnippetConfigGate(plugin, client, directory, snippet) {
  if (!snippet) return true;
  // The `opencode:` generator (spec/018) opens no dialogue: an unapplied
  // config is announced here and applied through the dashboard's sync tool.
  if (isPlainObject(snippet.opencode)) {
    const status = openCodeSyncStatus(directory, snippet.opencode);
    if (status.error) {
      new Notice(`OpenCode config from this block cannot be checked — ${shortDirectory(directory)}: ${status.error}`, 8000);
    } else if (!status.plan.inSync) {
      new Notice(
        `OpenCode config from this block is not applied to ${shortDirectory(directory)} — apply it from the dashboard's Tools → Sync OpenCode config.`,
        8000,
      );
    }
  }
  // Nothing left to gate: root state and installs are the legacy keys.
  if (!Object.keys(snippet.rootState || {}).length && !(snippet.installs || []).length) return true;
  let chain = [];
  let skills = { data: [] };
  try {
    const [chainResponse, skillsResponse] = await Promise.all([
      client.configChain(directory),
      client.skillList(directory),
    ]);
    chain = Array.isArray(chainResponse) ? chainResponse : [];
    skills = skillsResponse && Array.isArray(skillsResponse.data) ? skillsResponse : { data: [] };
  } catch (error) {
    new Notice(`Snippet config check skipped — server unreachable (${error.message})`);
    return true;
  }
  const effective = mergeConfigChain(chain);
  const skillIds = new Set((skills.data || []).map((skill) => skill?.id).filter(Boolean));
  const manifest = readSkillManifest(directory);
  const changes = diffRootState(snippet.rootState, effective);
  const missingSources = missingSkillSources(snippet.rootState.skills, effective);
  const pendingInstalls = checkSkillInstalls(snippet.installs, skillIds, manifest).filter((entry) => !entry.satisfied);
  if (!changes.length && !missingSources.length && !pendingInstalls.length) return true;

  const details = { directory, changes, missingSources, installs: pendingInstalls, effective, skillIds };
  return new Promise((resolve) => {
    new SnippetConfigModal(plugin.app, client, snippet, details, (choice) => resolve(choice !== "cancel")).open();
  });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

class OpenCodeSessionsSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.connectorTimers = new Map();
  }

  clearConnectorTimers() {
    for (const timer of this.connectorTimers.values()) window.clearInterval(timer);
    this.connectorTimers.clear();
  }

  hide() {
    this.clearConnectorTimers();
    if (super.hide) super.hide();
  }

  display() {
    const { containerEl } = this;
    this.clearConnectorTimers();
    containerEl.empty();

    this.renderGlobalSection(containerEl);
    new Setting(containerEl).setName("Connectors").setHeading();
    for (const connector of this.plugin.settings.connectors) {
      this.renderConnectorCard(containerEl, connector);
    }
    this.renderAddConnector(containerEl);
  }

  renderGlobalSection(containerEl) {
    const registry = this.plugin.registry;
    const entries = registry.all();
    const defaultEntry = registry.defaultConnector();
    new Setting(containerEl)
      .setName("Default connector")
      .setDesc(
        "Used by dashboards and chats that do not name a connector. Falls back to the first enabled connector.",
      )
      .addDropdown((dropdown) => {
        for (const { connector } of entries) {
          dropdown.addOption(connector.id, `${connector.name} — ${CONNECTOR_KINDS[connector.kind]?.label || connector.kind}`);
        }
        if (!entries.length) dropdown.addOption("", "No connectors");
        dropdown.setValue(defaultEntry?.connector.id || "");
        dropdown.onChange(async (value) => {
          this.plugin.settings.defaultConnectorId = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Items per page")
      .setDesc("Sessions shown per dashboard page by default. Code blocks can override this with pageSize.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.pageSize))
          .onChange(async (value) => {
            const items = Math.max(1, Number.parseInt(value, 10) || DEFAULT_PAGE_SIZE);
            this.plugin.settings.pageSize = items;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Refresh interval")
      .setDesc("Seconds between automatic SQLite refreshes (the event stream refreshes instantly when connected). Use 0 to disable.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.refreshSeconds))
          .onChange(async (value) => {
            const seconds = Math.max(0, Number.parseInt(value, 10) || 0);
            this.plugin.settings.refreshSeconds = seconds;
            await this.plugin.saveSettings();
            this.plugin.configureRefreshTimer();
          }),
      );

    new Setting(containerEl)
      .setName("Session notes folder")
      .setDesc(
        "Vault folder for per-session notes (toggled from a chat's header). Notes are ordinary markdown files attached by a session: frontmatter id — rename or move them freely. Empty restores vibed-notes.",
      )
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_NOTES_DIR)
          .setValue(this.plugin.settings.notesDir)
          .onChange(async (value) => {
            this.plugin.settings.notesDir = normalizeNotesDir(value);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Open dashboard")
      .setDesc("Open the sessions table in a new Obsidian tab.")
      .addButton((button) => button.setButtonText("Open").onClick(() => this.plugin.activateView()));
  }

  renderConnectorCard(containerEl, connector) {
    const plugin = this.plugin;
    const card = containerEl.createDiv({ cls: "opencode-connector-card" });
    const head = card.createDiv({ cls: "opencode-connector-card-head" });
    head.createSpan({
      cls: "opencode-connector-kind",
      text: `${CONNECTOR_KINDS[connector.kind]?.label || connector.kind}${connector.id === plugin.settings.defaultConnectorId ? " · default" : ""}`,
    });

    const nameInput = head.createEl("input", {
      type: "text",
      cls: "opencode-connector-name",
      attr: { spellcheck: "false" },
    });
    nameInput.value = connector.name;
    nameInput.addEventListener("change", async () => {
      const value = nameInput.value.trim();
      const taken = plugin.settings.connectors.some((c) => c.id !== connector.id && c.name === value);
      if (!isValidConnectorName(value) || taken) {
        new Notice(
          taken ? `Name "${value}" is already used by another connector.` : "Connector names must be non-empty and cannot contain ':'.",
        );
        nameInput.value = connector.name;
        return;
      }
      connector.name = value;
      await plugin.saveSettings();
    });

    const entry = plugin.registry.get(connector.id);
    const driver = entry?.driver || null;

    let caps = {};
    try {
      caps = driver?.capabilities() || {};
    } catch {
      caps = {};
    }
    if (caps.chat) {
      head.createSpan({ cls: "opencode-connector-badge", text: "interactive · live" });
    } else {
      head.createSpan({
        cls: "opencode-connector-badge opencode-connector-badge-readonly",
        text: caps.live === "none" ? "read-only · historical" : "read-only",
      });
    }

    const toggleWrap = head.createDiv({ cls: "opencode-connector-toggle" });
    const toggleLabel = toggleWrap.createSpan({ text: "Enabled", cls: "opencode-connector-toggle-label" });
    const toggle = toggleWrap.createEl("input", { type: "checkbox" });
    toggle.checked = connector.enabled;
    toggle.addEventListener("change", async () => {
      connector.enabled = toggle.checked;
      // Start/stop the live connection so disabled connectors go quiet.
      plugin.registry.get(connector.id)?.driver.setActive(toggle.checked);
      await plugin.saveSettings();
    });
    toggleLabel.addEventListener("click", () => {
      toggle.checked = !toggle.checked;
      toggle.dispatchEvent(new Event("change"));
    });

    head.createEl("button", { text: "Duplicate" }).addEventListener("click", async () => {
      await plugin.duplicateConnector(connector.id);
      this.display();
    });
    head.createEl("button", { text: "Delete" }).addEventListener("click", async () => {
      await plugin.removeConnector(connector.id);
      this.display();
    });

    const statusEl = card.createDiv({ cls: "opencode-sessions-status", text: "Checking…" });
    const refreshStatus = async () => {
      const currentDriver = plugin.registry.get(connector.id)?.driver;
      if (!currentDriver) {
        statusEl.setText("Connector not running.");
        return;
      }
      try {
        const health = await currentDriver.health();
        if (health && health.ok === false) {
          statusEl.setText(`Problem — ${health.detail || "connector is not usable"}.`);
        } else {
          const detail = health?.detail || "";
          let endpointLine = "";
          if (currentDriver instanceof OpenCode2Driver) {
            const endpoint = currentDriver.client.endpoint;
            const overrideMark = endpoint?.override ? " (override)" : "";
            const dbUsable = typeof currentDriver.databaseUsable === "function" && currentDriver.databaseUsable();
            endpointLine = `${endpoint ? ` to ${endpoint.baseUrl}` : ""}${overrideMark} — ${detail}. Event stream: ${currentDriver.streamConnected() ? "live" : "connecting…"}. Listing: ${dbUsable ? "SQLite" : "API"}.`;
          } else {
            endpointLine = ` — ${detail}. Read-only; refreshed on interval.`;
          }
          statusEl.setText(`Connected${endpointLine}`);
        }
      } catch {
        statusEl.setText(
          typeof currentDriver.databaseUsable === "function" && currentDriver.databaseUsable()
            ? "Server unreachable — dashboards fall back to SQLite polling; chat and input are disabled until it returns."
            : "Server unreachable — this connector has no local database; listing and chat are unavailable until it returns.",
        );
      }
    };
    refreshStatus();
    this.connectorTimers.set(
      connector.id,
      window.setInterval(() => {
        if (statusEl.isConnected) refreshStatus();
      }, 15000),
    );

    const body = card.createDiv({ cls: "opencode-connector-card-body" });
    if (connector.kind === "opencode2") {
      this.renderOpenCode2Fields(body, connector, driver);
    } else if (connector.kind === "opencode1") {
      this.renderOpenCode1Fields(body, connector);
    } else if (connector.kind === "codex") {
      this.renderFileFields(body, connector, {
        rootKey: "sessionsRoot",
        rootName: "Sessions root",
        rootDesc: "Codex rollout directory (default ~/.codex/sessions).",
        zstd: true,
      });
    } else {
      this.renderFileFields(body, connector, {
        rootKey: "projectsRoot",
        rootName: "Projects root",
        rootDesc:
          connector.kind === "claude-code"
            ? "Claude Code projects directory (default ~/.claude/projects)."
            : "Cursor projects directory (default ~/.cursor/projects).",
        zstd: false,
      });
    }
  }

  renderOpenCode1Fields(containerEl, connector) {
    const plugin = this.plugin;
    const config = connector.config;
    new Setting(containerEl)
      .setName("OpenCode v1 database")
      .setDesc("Read-only SQLite database with the legacy v1 tables (session/message/part). Often the same opencode.db as v2 — both connectors can point at it.")
      .addText((text) =>
        text
          .setValue(config.databasePath)
          .onChange(async (value) => {
            config.databasePath = value.trim();
            await plugin.saveSettings();
          }),
      );
    new Setting(containerEl)
      .setName("sqlite3 executable")
      .setDesc("Usually just sqlite3, or an absolute path to the executable.")
      .addText((text) =>
        text
          .setValue(config.sqlitePath)
          .onChange(async (value) => {
            config.sqlitePath = value.trim() || defaultSqlitePath();
            await plugin.saveSettings();
          }),
      );
    new Setting(containerEl)
      .setName("Directories")
      .setDesc("One OpenCode working directory per line (historical sessions).")
      .addTextArea((text) => {
        text
          .setValue((config.directories || []).join("\n"))
          .onChange(async (value) => {
            config.directories = value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await plugin.saveSettings();
          });
        text.inputEl.rows = 4;
        text.inputEl.style.width = "100%";
      });
    new Setting(containerEl)
      .setName("Custom SQL")
      .setDesc("Optional SQL WHERE fragment appended after directory IN (...).")
      .addTextArea((text) => {
        text
          .setPlaceholder("title LIKE '%pipeline%'")
          .setValue(config.customSql || "")
          .onChange(async (value) => {
            config.customSql = value.trim();
            await plugin.saveSettings();
          });
        text.inputEl.rows = 3;
        text.inputEl.style.width = "100%";
      });
  }

  renderFileFields(containerEl, connector, opts) {
    const plugin = this.plugin;
    const config = connector.config;
    new Setting(containerEl)
      .setName(opts.rootName)
      .setDesc(opts.rootDesc)
      .addText((text) =>
        text
          .setValue(config[opts.rootKey] || "")
          .onChange(async (value) => {
            config[opts.rootKey] = value.trim();
            await plugin.saveSettings();
          }),
      );
    if (opts.zstd) {
      new Setting(containerEl)
        .setName("zstd executable")
        .setDesc("Used to read compressed (.jsonl.zst) rollouts. Compressed sessions list normally and decompress when opened; without zstd they fail to open with a clear error.")
        .addText((text) =>
          text
            .setValue(config.zstdPath || "zstd")
            .onChange(async (value) => {
              config.zstdPath = value.trim() || "zstd";
              await plugin.saveSettings();
            }),
        );
    }
    new Setting(containerEl)
      .setName("Directories")
      .setDesc(
        "Optional filter — one project directory per line; empty lists everything. Entries also disambiguate Claude/Cursor's lossy encoded project names. End an entry with /* to include everything beneath it; ~/ expands to your home folder.",
      )
      .addTextArea((text) => {
        text
          .setValue((config.directories || []).join("\n"))
          .onChange(async (value) => {
            config.directories = value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await plugin.saveSettings();
          });
        text.inputEl.rows = 4;
        text.inputEl.style.width = "100%";
      });
  }

  renderOpenCode2Fields(containerEl, connector, driver) {
    const plugin = this.plugin;
    const config = connector.config;

    new Setting(containerEl)
      .setName("Server URL override")
      .setDesc(
        "Leave empty to auto-discover the local server via ~/.local/state/opencode/service.json (recommended). Set a URL (e.g. http://host:49374) for a remote OpenCode v2 server — listing then comes from its API unless the database below is also enabled and reachable. Without the database, directory entries must be absolute (~ can't be resolved against a remote server); /* subtrees work.",
      )
      .addText((text) =>
        text
          .setPlaceholder("http://127.0.0.1:49374")
          .setValue(config.apiBaseUrl)
          .onChange(async (value) => {
            config.apiBaseUrl = value.trim();
            await plugin.saveSettings();
            driver?.restartConnection();
          }),
      );

    new Setting(containerEl)
      .setName("Server password override")
      .setDesc("Basic-auth password. Leave empty to use the discovered service credentials.")
      .addText((text) =>
        text
          .setValue(config.apiPassword)
          .onChange(async (value) => {
            config.apiPassword = value.trim();
            await plugin.saveSettings();
            driver?.restartConnection();
          }),
      );

    new Setting(containerEl)
      .setName("Use local database (SQLite)")
      .setDesc(
        "List sessions from opencode.db — works even when the server is unreachable. Disable for remote servers whose database is not on this machine; listing then uses the API.",
      )
      .addToggle((toggle) =>
        toggle.setValue(!!config.useDatabase).onChange(async (value) => {
          config.useDatabase = value;
          await plugin.saveSettings();
          this.display();
        }),
      );

    new Setting(containerEl)
      .setName("Directories")
      .setDesc(
        'One OpenCode working directory per line. Entries match the session\'s working directory exactly; end an entry with /* to include everything beneath it, and use ~/ for your home folder. Add historical aliases if needed.',
      )
      .addTextArea((text) => {
        text
          .setValue(config.directories.join("\n"))
          .onChange(async (value) => {
            config.directories = value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await plugin.saveSettings();
          });
        text.inputEl.rows = 5;
        text.inputEl.style.width = "100%";
      });

    if (!config.useDatabase) {
      const note = containerEl.createDiv({
        cls: "opencode-sessions-status",
        text: "API listing mode: sessions come from the server's /api/session endpoint (custom SQL does not apply). Directory entries must be absolute — ~ can't be resolved against a remote server; /* subtrees are matched client-side over the full paginated listing.",
      });
      note.style.marginBottom = "0.5rem";
      return;
    }

    new Setting(containerEl)
      .setName("OpenCode database")
      .setDesc("Read-only SQLite database used by OpenCode v2 (session_v2).")
      .addText((text) =>
        text
          .setValue(config.databasePath)
          .onChange(async (value) => {
            config.databasePath = value.trim();
            await plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("sqlite3 executable")
      .setDesc("Usually just sqlite3, or an absolute path to the executable.")
      .addText((text) =>
        text
          .setValue(config.sqlitePath)
          .onChange(async (value) => {
            config.sqlitePath = value.trim() || defaultSqlitePath();
            await plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Custom SQL")
      .setDesc("Optional SQL WHERE fragment appended after directory IN (...). Example: title LIKE '%pipeline%'.")
      .addTextArea((text) => {
        text
          .setPlaceholder("title LIKE '%pipeline%'")
          .setValue(config.customSql)
          .onChange(async (value) => {
            config.customSql = value.trim();
            await plugin.saveSettings();
          });
        text.inputEl.rows = 4;
        text.inputEl.style.width = "100%";
      });
  }

  renderAddConnector(containerEl) {
    const kindSetting = new Setting(containerEl)
      .setName("Add connector")
      .setDesc("Each connector is a named backend. OpenCode v2 connectors are interactive (chat, models, approvals); OpenCode v1, Claude Code, Codex and Cursor connectors are read-only.");
    let selectedKind = "opencode2";
    kindSetting.addDropdown((dropdown) => {
      for (const kind of Object.values(CONNECTOR_KINDS)) {
        dropdown.addOption(kind.id, kind.label);
      }
      dropdown.setValue(selectedKind);
      dropdown.onChange((value) => {
        selectedKind = value;
      });
    });
    kindSetting.addButton((button) =>
      button.setButtonText("Add").onClick(async () => {
        await this.plugin.addConnector(selectedKind);
        this.display();
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// Block authoring UI (spec/008): editor autocomplete inside vibed fences,
// the insert modal, and the agent-reference folder picker.
// ---------------------------------------------------------------------------

// Autocomplete inside ```vibed fences: key names with inline docs, and live
// values where they exist — connector names from settings, layout values,
// and the connector's configured directories under `dirs:` list items.
class VibedBlockSuggest extends EditorSuggest {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  // Fires on every cursor/keystroke; returning null keeps the popup closed.
  // The cursor must sit inside a ```vibed fence (nearest fence line above
  // the cursor is its opener, and not the fence line itself).
  onTrigger(cursor, editor, file) {
    let fenceLine = null;
    for (let i = cursor.line; i >= 0; i -= 1) {
      const line = editor.getLine(i).trim();
      if (!line.startsWith("```")) continue;
      if (/^```\s*vibed\b/i.test(line)) fenceLine = i;
      break; // the nearest fence line decides — opener means inside
    }
    if (fenceLine === null || fenceLine === cursor.line) return null;
    const analysis = analyzeVibedLine(editor.getLine(cursor.line), cursor.ch);
    if (!analysis) return null;
    // Fence body lines: connector name + the list-owner key for items.
    const blockLines = [];
    for (let i = fenceLine + 1; i < editor.lineCount(); i += 1) {
      const line = editor.getLine(i);
      if (line.trim().startsWith("```")) break;
      blockLines.push(line);
    }
    let connectorName = null;
    for (const line of blockLines) {
      const match = /^\s*connector:\s*(\S+)/.exec(line);
      if (match) {
        connectorName = match[1];
        break;
      }
    }
    if (analysis.kind === "list") {
      for (let i = cursor.line - 1; i > fenceLine; i -= 1) {
        const owner = /^([\w-]+):\s*$/.exec(editor.getLine(i).trim());
        if (owner) {
          analysis.key = owner[1];
          break;
        }
      }
    }
    if (analysis.kind === "key" && inOpenCodeSection(blockLines, cursor.line - fenceLine - 1)) {
      analysis.kind = "opencode";
    }
    return {
      editor,
      file,
      start: { line: cursor.line, ch: analysis.start },
      end: { line: cursor.line, ch: analysis.end },
      query: analysis.query,
      kind: analysis.kind,
      key: analysis.key,
      connectorName,
    };
  }

  getSuggestions(context) {
    const query = String(context.query || "").toLowerCase();
    const items = [];
    const push = (label, detail, insert) => {
      if (!query || label.toLowerCase().includes(query)) items.push({ label, detail, insert });
    };
    if (context.kind === "key") {
      for (const entry of VIBED_BLOCK_KEYS) {
        if (!query || entry.key.toLowerCase().startsWith(query)) {
          items.push({ label: `${entry.key}:`, detail: entry.detail, insert: `${entry.key}: ` });
        }
      }
      return items;
    }
    // Inside the `opencode:` section: OpenCode's own config keys, current
    // ones first; deprecated V1 names follow with their replacement.
    if (context.kind === "opencode") {
      // `$schema` is left out: the sync tool adds it to new files, and the
      // `$` breaks the word-range the popup replaces.
      const current = OPENCODE_CONFIG_KEYS.filter(
        (entry) => entry.key !== "$schema" && (!query || entry.key.toLowerCase().startsWith(query)),
      );
      for (const entry of current) {
        items.push({ label: `${entry.key}:`, detail: entry.detail, insert: `${entry.key}: ` });
      }
      for (const [key, hint] of Object.entries(OPENCODE_DEPRECATED_KEYS)) {
        if (!query || key.toLowerCase().startsWith(query)) {
          items.push({ label: `${key}:`, detail: `deprecated in OpenCode${hint ? ` — use "${hint}"` : ""}`, insert: `${key}: ` });
        }
      }
      return items;
    }
    if (context.kind === "value" && context.key === "connector") {
      for (const { connector } of this.plugin.registry.enabled()) {
        push(connector.name, `${connector.kind} connector`, connector.name);
      }
      return items;
    }
    if (context.kind === "value" && context.key === "layout") {
      push("cards", "one card per session (default)", "cards");
      push("table", "compact table rows", "table");
      return items;
    }
    if (context.kind === "value" && context.key === "archived") {
      push("true", "include archived sessions", "true");
      return items;
    }
    if (context.kind === "list" && (context.key === "dirs" || context.key === "dir")) {
      const entry = context.connectorName
        ? this.plugin.registry.byName(context.connectorName)
        : this.plugin.registry.defaultConnector();
      for (const directory of entry?.connector?.config?.directories || []) {
        push(String(directory), "configured directory", String(directory));
      }
      return items;
    }
    return items;
  }

  renderSuggestion(item, el) {
    el.createDiv({ text: item.label });
    if (item.detail) el.createDiv({ cls: "vibed-suggest-detail", text: item.detail });
  }

  selectSuggestion(item) {
    const context = this.context;
    if (!context || !item) return;
    context.editor.replaceRange(item.insert, context.start, context.end);
  }
}

// "Insert session dashboard block": a form that composes the block and
// inserts it at the cursor. A live preview shows the exact block text as
// fields change — the fastest way to learn the syntax is to watch it.
class VibedInsertModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.state = {
      connector: "",
      layout: "cards",
      basedir: "",
      dirs: "",
      tags: "",
      archived: false,
      sessions: "",
      pageSize: "",
      title: "",
      model: "",
      agent: "",
      extra: "",
    };
  }

  onOpen() {
    this.titleEl.setText("Insert session dashboard block");
    const { contentEl } = this;
    contentEl.addClass("vibed-insert-modal");

    const connectors = this.plugin.registry.enabled();
    const defaultName = this.plugin.registry.defaultConnector()?.connector.name || "";
    const lineList = (text) => String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    this.renderPreview = () => {
      const body = composeVibedBlock({
        connector: this.state.connector === defaultName ? "" : this.state.connector,
        basedir: this.state.basedir,
        dirs: lineList(this.state.dirs),
        tags: this.state.tags,
        archived: this.state.archived,
        sessions: lineList(this.state.sessions),
        layout: this.state.layout,
        pageSize: this.state.pageSize,
        title: this.state.title,
        model: this.state.model,
        agent: this.state.agent,
        extraLines: lineList(this.state.extra),
      });
      this.blockText = `\`\`\`vibed\n${body}\n\`\`\``;
      this.previewEl.setText(this.blockText);
    };

    const field = (name, label, placeholder) => {
      new Setting(contentEl).setName(label).addText((text) => {
        text.setPlaceholder(placeholder || "");
        text.setValue(this.state[name]);
        text.onChange((value) => {
          this.state[name] = value;
          this.renderPreview();
        });
      });
    };

    new Setting(contentEl).setName("Connector").addDropdown((dropdown) => {
      dropdown.addOption("", `(default${defaultName ? `: ${defaultName}` : ""})`);
      for (const { connector } of connectors) {
        if (connector.name !== defaultName) dropdown.addOption(connector.name, connector.name);
      }
      dropdown.setValue(this.state.connector);
      dropdown.onChange((value) => {
        this.state.connector = value;
        this.renderPreview();
      });
    });
    new Setting(contentEl).setName("Layout").addDropdown((dropdown) => {
      dropdown.addOption("cards", "cards (default)");
      dropdown.addOption("table", "table");
      dropdown.setValue(this.state.layout);
      dropdown.onChange((value) => {
        this.state.layout = value;
        this.renderPreview();
      });
    });
    field("basedir", "Base directory", "~/spaces");
    this.textArea("dirs", "Directories", "one per line (relative to basedir, ~/…, or absolute; trailing /* for subtrees)");
    this.textArea("tags", "Tags", "comma-separated — only sessions carrying all of them");
    new Setting(contentEl)
      .setName("Include archived")
      .setDesc("Show archived sessions (hidden by default, like the TUI session list)")
      .addToggle((toggle) => {
        toggle.setValue(blockFlag(this.state.archived));
        toggle.onChange((value) => {
          this.state.archived = value;
          this.renderPreview();
        });
      });
    this.textArea("sessions", "Session IDs", "one per line — fills only `sessions:` for a clean pinned widget");
    field("pageSize", "Page size", "");
    field("title", "Title", "");

    const advanced = contentEl.createEl("details", { cls: "vibed-insert-advanced" });
    advanced.createEl("summary", { text: "Session config (advanced)" });
    const advancedBody = advanced.createDiv();
    const advancedField = (name, label, placeholder) => {
      new Setting(advancedBody).setName(label).addText((text) => {
        text.setPlaceholder(placeholder || "");
        text.setValue(this.state[name]);
        text.onChange((value) => {
          this.state[name] = value;
          this.renderPreview();
        });
      });
    };
    advancedField("model", "Model", "provider/model[#variant]");
    advancedField("agent", "Agent", "build");
    new Setting(advancedBody)
      .setName("Extra config lines")
      .setDesc("Raw `key: value` lines appended verbatim — permissions, environment, mcp, skills, …")
      .addTextArea((area) => {
        area.setValue(this.state.extra);
        area.onChange((value) => {
          this.state.extra = value;
          this.renderPreview();
        });
      });

    this.previewEl = contentEl.createEl("pre", { cls: "vibed-insert-preview" });
    new Setting(contentEl).addButton((button) => {
      button.setButtonText("Insert");
      button.setCta();
      button.onClick(() => this.insert());
    });
    this.renderPreview();
  }

  textArea(name, label, placeholder) {
    new Setting(this.contentEl).setName(label).addTextArea((area) => {
      area.setPlaceholder(placeholder || "");
      area.setValue(this.state[name]);
      area.onChange((value) => {
        this.state[name] = value;
        this.renderPreview();
      });
    });
  }

  insert() {
    const editor = this.app.workspace.activeEditor?.editor;
    if (!editor) {
      new Notice("Open a markdown note first");
      return;
    }
    const body = this.blockText || "";
    const cursor = editor.getCursor();
    const prefix = editor.getLine(cursor.line).slice(0, cursor.ch);
    const text = `${prefix.trim() ? "\n" : ""}${body}\n`;
    editor.replaceRange(text, cursor);
    editor.setCursor({ line: cursor.line + text.split("\n").length - 1, ch: 0 });
    this.close();
  }
}

// Folder picker for the agent reference: vault root by default, any folder
// on demand. "/" represents the root.
class AgentReferenceFolderModal extends FuzzySuggestModal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.setPlaceholder("Save AGENTS.md where? (vault root by default)");
  }

  getItems() {
    const folders = this.app.vault
      .getAllLoadedFiles()
      .filter((file) => file instanceof TFolder && file.path !== "/")
      .sort((a, b) => a.path.localeCompare(b.path));
    return ["/", ...folders];
  }

  getItemText(item) {
    return item === "/" ? "/ (vault root)" : item.path;
  }

  onChooseItem(item) {
    this.plugin.saveAgentReference(item === "/" ? "" : item.path);
  }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

module.exports = class OpenCodeSessionsPlugin extends Plugin {
  async onload() {
    this.vaultRoot = this.app.vault.adapter?.basePath || "";
    const saved = (await this.loadData()) || {};
    this.settings = normalizeSettings(saved, this.vaultRoot);

    this.listeners = new Set();
    // Minute listeners (spec/022): dashboards and chat panes re-label their
    // state badges. Kept apart from `listeners` — those reload on change.
    this.clockListeners = new Set();
    this.clockTimer = null;
    // `${connectorId}:${sessionID}` -> Set<listener(event)> for open chat views.
    this.sessionListeners = new Map();
    // Open environment popups awaiting `mcp.status.changed` (spec/017).
    this.mcpStatusHub = new McpStatusHub();
    this.listRefreshTimer = null;
    this.pendingSessionRef = null;
    this.pendingDraftDirectory = null;
    this.pendingSnippetConfig = null;
    this.pendingPrefill = null;
    this.pendingPickerDirectories = null;
    this.pendingPickerSnippetConfig = null;
    // Composer stash (spec/020): stash key -> unsent text a dialogue left
    // behind, in memory for the lifetime of the app session.
    this.composerStash = new Map();
    // Open session dialogues (spec/020) — reached by the open-chat broadcasts.
    this.dialogueModals = new Set();

    this.registry = new ConnectorRegistry(this);
    this.registry.init();

    // Session notes: index frontmatter `session:` ids over Obsidian's
    // metadata cache. "changed" fires on every cache update (create, edit,
    // frontmatter change) — the index never needs a disk pass after startup.
    // Real attachment changes refresh dashboards (note button appears);
    // plain body edits don't (indexFile reports what actually changed).
    this.notes = new SessionNotes(this);
    this.registerEvent(
      this.app.metadataCache.on("changed", (file) => {
        if (this.notes.indexFile(file)) this.scheduleListRefresh();
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (this.notes.unindexFile(file)) this.scheduleListRefresh();
      }),
    );
    this.registerEvent(
      this.app.metadataCache.on("resolved", () => {
        this.notes.buildIndex();
        this.refreshNoteBindings();
      }),
    );
    this.app.workspace.onLayoutReady(() => {
      this.notes.buildIndex();
      this.refreshNoteBindings();
    });

    this.api = {
      apiVersion: 4,
      // Per-connector namespace: api.connector("claude").list({}) …
      connectors: () =>
        this.registry.all().map(({ connector, driver }) => ({
          id: connector.id,
          name: connector.name,
          kind: connector.kind,
          enabled: connector.enabled,
          capabilities: safeCapabilities(driver),
        })),
      defaultConnector: () => this.registry.defaultConnector()?.connector.name || null,
      connector: (name) => {
        const entry = this.registry.byName(name);
        if (!entry) throw new Error(`Unknown connector: ${name}`);
        const driver = entry.driver;
        const requireV2 = () => {
          if (!(driver instanceof OpenCode2Driver)) {
            throw new Error(`Connector "${name}" is read-only (${entry.connector.kind})`);
          }
          return driver;
        };
        return {
          info: () => ({ id: entry.connector.id, name: entry.connector.name, kind: entry.connector.kind, enabled: entry.connector.enabled, capabilities: safeCapabilities(driver) }),
          health: () => driver.health(),
          list: (query = {}) => driver.listSessions({ ...query, connector: name }),
          session: (sessionId) => driver.getSession(sessionId),
          messages: (sessionId, options) => driver.listMessages(sessionId, options),
          prompt: (sessionId, text) => requireV2().client.prompt(sessionId, text),
          stop: (sessionId) => requireV2().client.interrupt(sessionId),
        };
      },
      refresh: async () => {
        const rows = await this.loadSessions();
        this.emitChange();
        return rows;
      },
      subscribe: (listener) => this.subscribe(listener),
      config: () => ({
        databasePath: this.defaultConnectorConfig()?.databasePath,
        directories: [...(this.defaultConnectorConfig()?.directories || [])],
        customSql: this.defaultConnectorConfig()?.customSql || "",
        refreshSeconds: this.settings.refreshSeconds,
        pageSize: this.settings.pageSize,
        server: this.client?.endpoint || null,
        eventsConnected: this.serverEvents?.connected || false,
        connectors: this.registry.all().map(({ connector, driver }) => ({
          id: connector.id,
          name: connector.name,
          kind: connector.kind,
          enabled: connector.enabled,
          capabilities: safeCapabilities(driver),
        })),
        defaultConnector: this.registry.defaultConnector()?.connector.name || null,
      }),
      open: (ref) => this.openSession(ref),
      // Vault-side session notes: find(sessionId) -> { path } | null;
      // tags(sessionId) -> [{tag, frontmatter, inline}] (Obsidian semantics).
      notes: {
        find: (sessionId) => {
          const file = this.notes?.find(sessionId);
          return file ? { path: file.path, basename: file.basename } : null;
        },
        folder: () => this.settings.notesDir,
        tags: (sessionId) => {
          const tags = this.notes?.tags(sessionId) || new Map();
          return [...tags.values()].map((info) => ({
            tag: info.display,
            frontmatter: info.frontmatter,
            inline: info.inline,
          }));
        },
      },
      server: {
        connected: () => this.serverEvents?.connected || false,
        health: () => {
          if (!this.client) throw new Error("No OpenCode v2 connector configured");
          return this.client.health();
        },
        session: (sessionId) => {
          if (!this.client) throw new Error("No OpenCode v2 connector configured");
          return this.client.session(sessionId);
        },
        messages: (sessionId, options) => {
          if (!this.client) throw new Error("No OpenCode v2 connector configured");
          return this.client.messages(sessionId, options);
        },
        prompt: (sessionId, text) => {
          if (!this.client) throw new Error("No OpenCode v2 connector configured");
          return this.client.prompt(sessionId, text);
        },
        stop: (sessionId) => {
          if (!this.client) throw new Error("No OpenCode v2 connector configured");
          return this.client.interrupt(sessionId);
        },
      },
    };
    globalThis.vibed = this.api;

    this.registerView(VIEW_TYPE_SESSIONS, (leaf) => new OpenCodeSessionsView(leaf, this));
    this.registerView(VIEW_TYPE_SESSION, (leaf) => new SessionChatView(leaf, this));
    this.registerView(VIEW_TYPE_NEW_SESSION, (leaf) => new NewSessionView(leaf, this));
    // Note-embeddable dashboards: ```vibed blocks render the same
    // dashboard as the view, configured by the block body. A `connector:`
    // option selects a named connector; without it the default is used.
    const blockProcessor = (source, el, ctx) => {
      let options;
      try {
        options = parseBlockConfig(source);
      } catch (error) {
        el.createEl("pre").setText(`vibed error: ${error.message}`);
        return;
      }
      ctx.addChild(new SessionsDashboardChild(el, this, options));
    };
    this.registerMarkdownCodeBlockProcessor(BLOCK_LANGUAGE, blockProcessor);
    this.addCommand({
      id: "open-sessions",
      name: "Open OpenCode sessions",
      callback: () => this.activateView(),
    });
    this.addCommand({
      id: "open-help",
      name: "Open vibed help",
      callback: () => new VibedHelpModal(this.app, this).open(),
    });
    this.addCommand({
      id: "new-session",
      name: "New OpenCode session",
      callback: () => this.newSession(),
    });
    this.addCommand({
      id: "open-session-by-id",
      name: "Open session by ID",
      callback: () => this.promptForSessionId(),
    });
    // Block authoring (spec/008): autocomplete inside vibed fences, a form
    // that inserts a new block, and the embedded agent reference.
    this.registerEditorSuggest(new VibedBlockSuggest(this));
    this.addCommand({
      id: "insert-dashboard",
      name: "Insert session dashboard block",
      callback: () => new VibedInsertModal(this.app, this).open(),
    });
    this.addCommand({
      id: "save-agent-reference",
      name: "Save AI agent reference (AGENTS.md)",
      callback: () => new AgentReferenceFolderModal(this.app, this).open(),
    });
    // Links from notes: [label](obsidian://vibed?sessionId=ses_…)
    // A `connector` parameter names the connector for non-default backends:
    // [label](obsidian://vibed?connector=claude&sessionId=<uuid>)
    const protocolHandler = (params) => {
      const id = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      if (!id) return;
      const connectorName = typeof params.connector === "string" ? params.connector.trim() : "";
      this.openSession(connectorName ? `${connectorName}:${id}` : id);
    };
    this.registerObsidianProtocolHandler(BLOCK_LANGUAGE, protocolHandler);
    this.addRibbonIcon("messages-square", "Open OpenCode sessions", () => this.activateView());
    this.addSettingTab(new OpenCodeSessionsSettingTab(this.app, this));
    this.configureRefreshTimer();
    // One clock for every mounted dashboard and open chat pane (spec/022).
    this.clockTimer = window.setInterval(() => this.tickClock(), CLOCK_TICK_MS);
    // (1) Refresh on page load / tab focus: Obsidian restores custom views
    // without calling onOpen again, so an old tab would sit stale forever.
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf && leaf.view instanceof SessionChatView) {
          leaf.view.pane?.onBecameActive().catch(() => {});
        } else if (leaf && leaf.view instanceof OpenCodeSessionsView) {
          leaf.view.refresh().catch(() => {});
        }
      }),
    );
    this.app.workspace.onLayoutReady(() => {
      this.refreshOpenSessions("layout-ready").catch(() => {});
    });
    this.addCommand({
      id: "refresh-open-sessions",
      name: "Refresh open sessions",
      callback: () => this.refreshOpenSessions("manual"),
    });
  }

  onunload() {
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    if (this.clockTimer) window.clearInterval(this.clockTimer);
    if (this.listRefreshTimer) window.clearTimeout(this.listRefreshTimer);
    // Open dialogues are plugin UI, not leaves — close them (stashes unsent text).
    for (const modal of [...(this.dialogueModals || [])]) {
      try {
        modal.close();
      } catch {
        // already closing
      }
    }
    this.registry?.dispose();
    this.listeners.clear();
    this.clockListeners.clear();
    this.sessionListeners.clear();
    this.mcpStatusHub?.clear();
    if (globalThis.vibed === this.api) delete globalThis.vibed;
  }

  // Default-connector accessors: the default connector's v2 client / event
  // stream. Views must use their own connector's driver instead of these.
  get client() {
    const driver = this.registry?.defaultConnector()?.driver;
    return driver instanceof OpenCode2Driver ? driver.client : null;
  }

  get serverEvents() {
    const driver = this.registry?.defaultConnector()?.driver;
    return driver instanceof OpenCode2Driver ? driver.stream : null;
  }

  defaultConnectorConfig() {
    return this.registry?.defaultConnector()?.connector.config || null;
  }

  // Push-based change notification: consumers (e.g. Datacore JSX views)
  // subscribe instead of running their own polling timers.
  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Minute listeners (spec/022): dashboards re-label their state badges
  // against a fresh "now". Deliberately separate from `subscribe()` — those
  // listeners reload from the connector, these must only touch badge text,
  // so a tick never costs a query.
  subscribeClock(listener) {
    if (typeof listener !== "function") return () => {};
    this.clockListeners.add(listener);
    return () => this.clockListeners.delete(listener);
  }

  // The minute tick: badge durations advance ("1m" → "2m"), nothing else
  // moves. Skipped while the window is hidden — nothing is on screen, and
  // the first tick after it returns catches up. It runs for as long as the
  // app is open, so one broken listener or pane is logged and skipped, not
  // allowed to end the round.
  tickClock() {
    if (typeof document !== "undefined" && document.hidden) return;
    const guard = (what) => {
      try {
        what();
      } catch (error) {
        console.error("OpenCode Sessions clock tick failed:", error);
      }
    };
    for (const listener of [...(this.clockListeners || [])]) guard(() => listener());
    for (const pane of this.openChatPanes()) guard(() => pane.renderBadge());
  }

  // Composer stash (spec/020): unsent text a dialogue left behind, keyed by
  // composerStashKey(). Empty text clears; take restores once.
  stashComposerText(key, text) {
    if (!key) return;
    if (text) this.composerStash.set(key, text);
    else this.composerStash.delete(key);
  }

  takeComposerStash(key) {
    if (!key || !this.composerStash.has(key)) return "";
    const text = this.composerStash.get(key);
    this.composerStash.delete(key);
    return text;
  }

  subscribeSession(sessionId, listener) {
    if (typeof listener !== "function") return () => {};
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.sessionListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (!current.size) this.sessionListeners.delete(sessionId);
    };
  }

  emitChange() {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("OpenCode Sessions listener failed:", error);
      }
    }
  }

  // After the notes index is (re)built, open chat panels that rendered
  // against an empty index re-resolve their note binding (tabs and
  // dialogues alike, spec/020).
  refreshNoteBindings() {
    for (const pane of this.openChatPanes()) {
      pane.refreshNoteBinding();
    }
  }

  // ----- v2 event stream handling -------------------------------------------

  // Entry point for every driver's SSE events; `driver` identifies the
  // connector so multiple OpenCode servers never collide.
  handleServerEvent(event, driver) {
    if (!driver) return;
    const type = String(event.type || "");
    const data = event.data || {};
    if (type === "global.disposed") {
      driver.onServerDisposed();
      return;
    }
    // MCP server status flips are location-scoped, not session-scoped: open
    // environment popups of the same server refresh their MCP list (spec/017).
    if (type === "mcp.status.changed") {
      this.mcpStatusHub.notify(driver, event);
      return;
    }
    const sessionId = data.sessionID || (type === "form.created" ? data.form?.sessionID : undefined);
    // "global" is the reserved owner of Location-scoped MCP elicitation
    // forms (spec/012 §2): not a real session, so it never gets live state
    // or session listeners — instead every open chat pane of this driver
    // re-polls its location's forms.
    if (sessionId === "global") {
      if (type.startsWith("form.")) {
        for (const pane of this.openChatPanes()) {
          if (pane.driver === driver && typeof pane.refreshPendingQuestion === "function") {
            pane.refreshPendingQuestion().catch(() => {});
          }
        }
      }
      return;
    }
    driver.applyLiveEvent(type, sessionId);
    if (!sessionId) return;
    const listeners = this.sessionListeners.get(`${driver.connector.id}:${sessionId}`);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(event);
        } catch (error) {
          console.error("OpenCode Sessions session listener failed:", error);
        }
      }
    }
    // Subagent asks belong to the child session, but the human often watches
    // the parent (the TUI shows them on the parent thread). Re-deliver ask/
    // form events to every ancestor's listeners so parent banners can react
    // (spec/011). Fire-and-forget: ancestor resolution needs a session fetch.
    if (DESCENDANT_EVENT_TYPES.has(type) && typeof driver.ancestorChain === "function") {
      driver
        .ancestorChain(sessionId)
        .then((ancestors) => {
          for (const ancestorId of ancestors) {
            const ancestorListeners = this.sessionListeners.get(`${driver.connector.id}:${ancestorId}`);
            if (!ancestorListeners) continue;
            for (const listener of [...ancestorListeners]) {
              try {
                listener(event);
              } catch (error) {
                console.error("OpenCode Sessions session listener failed:", error);
              }
            }
          }
        })
        .catch(() => {});
    }
    if (LIST_REFRESH_EVENTS.has(type)) this.scheduleListRefresh();
  }

  // (2) Stream lost then recovered: SSE deltas in the gap are unrecoverable,
  // so reconcile every open session against the server + refresh the lists.
  async onStreamReconnected(driver) {
    await driver.syncActiveSessions();
    await this.refreshOpenSessions("reconnect");
  }

  openSessionViews() {
    try {
      return this.app.workspace
        .getLeavesOfType(VIEW_TYPE_SESSION)
        .map((leaf) => leaf.view)
        .filter((view) => view instanceof SessionChatView);
    } catch {
      return [];
    }
  }

  // Every live chat pane (spec/020): the tabs' panes plus the dialogues'.
  // The unit the open-chat broadcasts work on — a pane carries the methods
  // the view used to (refreshIfStale, refreshAfterReconnect,
  // refreshPendingQuestion, driver).
  openChatPanes() {
    const panes = this.openSessionViews()
      .map((view) => view.pane)
      .filter((pane) => pane?.mounted);
    for (const modal of this.dialogueModals || []) {
      if (modal.pane?.mounted) panes.push(modal.pane);
    }
    return panes;
  }

  async refreshOpenSessions(reason = "") {
    const panes = this.openChatPanes();
    if (!panes.length) {
      this.emitChange();
      return;
    }
    const force = reason === "reconnect" || reason === "layout-ready" || reason === "manual";
    await Promise.all(
      panes.map((pane) => {
        if (reason === "reconnect") return pane.refreshAfterReconnect().catch(() => {});
        return pane.refreshIfStale({ force }).catch(() => {});
      }),
    );
    this.emitChange();
  }

  // Called when the page becomes visible while still connected: refresh
  // tabs that went stale in the background (laptop sleep, throttled tab).
  refreshStaleSessions() {
    for (const pane of this.openChatPanes()) {
      pane.refreshIfStale().catch(() => {});
    }
  }

  scheduleListRefresh() {
    if (this.listRefreshTimer) return;
    this.listRefreshTimer = window.setTimeout(() => {
      this.listRefreshTimer = null;
      this.emitChange();
    }, 400);
  }

  // The OpenCode TUI keeps its model selection client-side in
  // ~/.local/state/opencode/model.json: `recent` (last-used models, newest
  // first) and `variant` (the variant last picked per provider/model). Null
  // when the file is missing or unreadable.
  readModelSelectionState() {
    const parsed = readJsonFile(path.join(xdgPath("XDG_STATE_HOME", ".local/state"), "model.json"));
    if (!isPlainObject(parsed)) return null;
    return {
      recent: Array.isArray(parsed.recent) ? parsed.recent : [],
      variants: isPlainObject(parsed.variant) ? parsed.variant : {},
    };
  }

  // Default model for a directory, in the OpenCode TUI's own order (v2.5):
  // config `model` → last-used model (TUI state) → the server's default for
  // that location — see resolveDefaultModelRef. `models` is the location's
  // model list, or a promise of it: candidates missing from it are skipped.
  async resolveDefaultModel(directory, driver = null, models = null) {
    const client =
      (driver instanceof OpenCode2Driver ? driver.client : null) ||
      (this.registry.defaultConnector()?.driver instanceof OpenCode2Driver
        ? this.registry.defaultConnector().driver.client
        : null);
    if (!client) return null;
    const [chain, response, list] = await Promise.all([
      client.configChain(directory).catch(() => null),
      client.defaultModel(directory).catch(() => null),
      Promise.resolve(models).catch(() => null),
    ]);
    return resolveDefaultModelRef({ chain, serverDefault: response?.data, models: list, state: this.readModelSelectionState() });
  }


  async saveSettings() {
    await this.saveData(this.settings);
    this.emitChange();
  }

  // ----- connector management (settings tab) ---------------------------------

  async addConnector(kindId) {
    const kind = CONNECTOR_KINDS[kindId] || CONNECTOR_KINDS.opencode2;
    const connector = normalizeConnector({
      id: newConnectorId(),
      kind: kind.id,
      name: generateConnectorName(kind.id, this.settings.connectors.map((c) => c.name)),
      enabled: true,
      config: kind.createConfig(),
    });
    // OpenCode v2 defaults its directories to the vault (listing needs a
    // scope); file backends list everything until directories are set.
    if (connector.kind === "opencode2" && !connector.config.directories.length && this.vaultRoot) {
      connector.config.directories = [this.vaultRoot];
    }
    this.settings.connectors.push(connector);
    if (!this.settings.defaultConnectorId) this.settings.defaultConnectorId = connector.id;
    this.registry.create(connector);
    await this.saveSettings();
    return connector;
  }

  async duplicateConnector(id) {
    const source = this.registry.get(id)?.connector;
    if (!source) return null;
    const copy = normalizeConnector({
      id: newConnectorId(),
      kind: source.kind,
      name: generateConnectorName(source.kind, this.settings.connectors.map((c) => c.name)),
      enabled: source.enabled,
      config: JSON.parse(JSON.stringify(source.config)),
    });
    this.settings.connectors.push(copy);
    this.registry.create(copy);
    await this.saveSettings();
    return copy;
  }

  async removeConnector(id) {
    this.settings.connectors = this.settings.connectors.filter((c) => c.id !== id);
    if (this.settings.defaultConnectorId === id) {
      this.settings.defaultConnectorId = this.settings.connectors[0]?.id || "";
    }
    this.registry.remove(id);
    await this.saveSettings();
  }

  configureRefreshTimer() {
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    const seconds = Number(this.settings?.refreshSeconds || 0);
    if (seconds > 0) {
      this.refreshTimer = window.setInterval(() => this.refreshConsumers(), seconds * 1000);
    }
  }

  createDashboard(container, options = {}) {
    return new SessionsDashboard(this, container, options);
  }

  async refreshConsumers() {
    // Every mounted dashboard (view + note embeds) listens via subscribe().
    this.emitChange();
  }

  async activateView() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_SESSIONS)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE_SESSIONS, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
  }

  // Opens a session chat in a tab. Accepts { connectorId, sessionId }, the
  // string "connectorName:sessionId", or a bare session id (default
  // connector). options.prefill ({text, model, agent}) seeds the composer —
  // a dialogue handoff (spec/020); it is ephemeral, never persisted state.
  async openSession(ref, options = {}) {
    const { connectorId, sessionId, unknownConnector } = this.resolveSessionRef(ref);
    if (unknownConnector) {
      new Notice(`Unknown connector: ${unknownConnector}`);
      return;
    }
    if (!sessionId) return;
    const entry = this.registry.get(connectorId) || this.registry.defaultConnector();
    if (!entry) {
      new Notice("OpenCode Sessions: no connector configured");
      return;
    }
    const resolvedConnectorId = entry.connector.id;
    const prefill = isPlainObject(options.prefill) ? options.prefill : null;
    const existing = this.app.workspace
      .getLeavesOfType(VIEW_TYPE_SESSION)
      .find(
        (leaf) =>
          leaf.view instanceof SessionChatView &&
          leaf.view.pane.connectorId === resolvedConnectorId &&
          leaf.view.pane.sessionId === sessionId,
      );
    if (existing) {
      this.app.workspace.revealLeaf(existing);
      // Previously this just revealed a potentially stale tab (missed SSE
      // while elsewhere). Refresh stale/offline content on pick.
      if (existing.view instanceof SessionChatView) {
        existing.view.pane.refreshIfStale().catch(() => {});
        // A dialogue handoff aimed at a session that is already open in a
        // tab: carry the composer state into that tab (spec/020).
        existing.view.receivePrefill(prefill);
      }
      return existing;
    }
    this.pendingSessionRef = { connectorId: resolvedConnectorId, sessionId };
    this.pendingPrefill = prefill;
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({
      type: VIEW_TYPE_SESSION,
      active: true,
      state: { sessionId, connectorId: resolvedConnectorId },
    });
    this.app.workspace.revealLeaf(leaf);
    return leaf;
  }

  // Opens a session in the dialogue (spec/020) — the dashboard card button.
  // The modal is centred on the app window, so it works from the narrow
  // sidebar view as well as from note embeds.
  openSessionDialogue(ref) {
    const { connectorId, sessionId, unknownConnector } = this.resolveSessionRef(ref);
    if (unknownConnector) {
      new Notice(`Unknown connector: ${unknownConnector}`);
      return null;
    }
    if (!sessionId) return null;
    const entry = this.registry.get(connectorId) || this.registry.defaultConnector();
    if (!entry) {
      new Notice("OpenCode Sessions: no connector configured");
      return null;
    }
    const modal = new SessionChatModal(this.app, this, {
      pane: { sessionId, connectorId: entry.connector.id },
    });
    modal.open();
    return modal;
  }

  // "Open in separate page" from the session dialogue (spec/020): continue
  // its pane in a workspace tab — a bound session (revealing an existing
  // tab) or a not-yet-sent draft (a new draft tab) — with the unsent
  // composer text and the agent/model picks carried along.
  async continueInTab(handoff) {
    if (!isPlainObject(handoff)) return null;
    if (!handoff.sessionId) {
      if (!handoff.draftDirectory) return null;
      return this.openSessionDraft(
        handoff.draftDirectory,
        handoff.connectorId,
        handoff.snippetConfig,
        handoff.prefill,
      );
    }
    return this.openSession(
      { connectorId: handoff.connectorId, sessionId: handoff.sessionId },
      { prefill: handoff.prefill },
    );
  }

  // Normalizes any accepted ref form. A bare string without ":" resolves to
  // the default connector; "name:id" resolves the name (errors surface via
  // the returned unknownConnector flag instead of a silent fallback).
  resolveSessionRef(ref) {
    if (ref && typeof ref === "object") {
      return { connectorId: ref.connectorId || null, sessionId: ref.sessionId || null };
    }
    const value = String(ref || "");
    const separator = value.indexOf(":");
    if (separator === -1) {
      return { connectorId: null, sessionId: value || null };
    }
    const name = value.slice(0, separator);
    const sessionId = value.slice(separator + 1) || null;
    const entry = this.registry.byName(name);
    if (!entry) return { connectorId: null, sessionId, unknownConnector: name };
    return { connectorId: entry.connector.id, sessionId };
  }

  // New-session flow (inside the session dialogue, spec/020): single
  // configured directory goes straight to a draft chat; several open the
  // directory picker first. The `connector` option is authoritative
  // end-to-end — directories come from ITS config and the draft is pinned to
  // IT, never silently to the default connector.
  async newSession(options = {}) {
    const entry = this.connectorForOptions(options);
    let draftsCapable = false;
    try {
      draftsCapable = !!entry?.driver?.capabilities().drafts;
    } catch {
      draftsCapable = false;
    }
    if (!draftsCapable || !entry) {
      new Notice("New sessions need an OpenCode v2 connector — set one as the default connector in settings.");
      return;
    }
    // `~` expands against the local home — meaningless for an API-only
    // connector whose server runs on another machine (its home differs).
    const capabilities = entry.driver.directoryCapabilities?.() || { home: true, subtree: true, localDirs: true };
    if (!capabilities.home) {
      const homeEntries = this.rawDirectoryEntries(options, entry.connector).filter((entry_) =>
        entry_.startsWith("~"),
      );
      if (homeEntries.length) {
        new Notice(
          `${homeEntries.join(", ")} — not supported for remote connectors; use absolute paths.`,
        );
        return;
      }
    }
    const { directories } = this.resolveDirectories(options, entry.connector, {
      expandHome: capabilities.home,
    });
    // Subtree globs are listing filters, not working directories — new
    // sessions start in exact directories only.
    const { exact, subtree } = splitDirGlobs(directories);
    if (!exact.size) {
      new Notice(
        subtree.size
          ? "Subtree dirs (ending in /*) can't start sessions — add an exact directory."
          : "No directories configured — add them in OpenCode Sessions settings.",
      );
      return;
    }
    // Missing-dir preflight (spec/015): warn early but don't block — for
    // local-dirs connectors the server would reject the directory anyway
    // (the draft's first send refuses up front), and remote servers own
    // their own filesystem.
    const localDirs = capabilities.localDirs !== undefined ? capabilities.localDirs : capabilities.home;
    if (localDirs) {
      const missing = [...exact].filter((directory) => !directoryExistsLocally(directory));
      if (missing.length) {
        new Notice(`Directory not found on this machine: ${missing.join(", ")}`);
      }
    }
    const exactDirs = [...exact];
    const snippet = options.snippet || null;
    // The session dialogue hosts the whole flow (spec/020): one configured
    // directory goes straight to the draft chat; several open the directory
    // picker inside the dialogue and the draft replaces it in place.
    new SessionChatModal(this.app, this, {
      picker: exactDirs.length > 1 ? { directories: exactDirs, connectorId: entry.connector.id, snippetConfig: snippet } : null,
      pane:
        exactDirs.length === 1
          ? { draftDirectory: exactDirs[0], connectorId: entry.connector.id, snippetConfig: snippet }
          : null,
    }).open();
  }

  // Opens a draft chat in a tab. `prefill` seeds the composer (a dialogue
  // handoff, spec/020) — ephemeral, rides on pendingPrefill, never on the
  // persisted view state.
  async openSessionDraft(directory, connectorId = null, snippetConfig = null, prefill = null) {
    const resolvedConnectorId = connectorId || this.registry.defaultConnector()?.connector.id || null;
    this.pendingDraftDirectory = directory;
    this.pendingSnippetConfig = snippetConfig;
    this.pendingPrefill = isPlainObject(prefill) ? prefill : null;
    this.pendingSessionRef = { connectorId: resolvedConnectorId, sessionId: null };
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({
      type: VIEW_TYPE_SESSION,
      active: true,
      state: { draftDirectory: directory, connectorId: resolvedConnectorId, snippetConfig },
    });
    this.app.workspace.revealLeaf(leaf);
    return leaf;
  }

  openSettings() {
    this.app.setting.open();
    this.app.setting.openTabById(this.manifest.id);
  }

  // Writes/updates the embedded agent reference as an AGENTS.md section in
  // the chosen folder. Markers make re-runs idempotent — everything outside
  // them is the user's (or another tool's) content, untouched.
  async saveAgentReference(folder = "") {
    const referencePath = `${folder ? `${folder}/` : ""}AGENTS.md`;
    const section = [
      `${AGENT_REFERENCE_BEGIN} managed by the Vibed plugin — re-run "Save AI agent reference" to update (${this.manifest.version}) →`,
      AGENT_REFERENCE_MD.replaceAll(AGENT_REFERENCE_VERSION_TOKEN, this.manifest.version),
      AGENT_REFERENCE_END,
    ].join("\n");
    try {
      const existingFile = this.app.vault.getAbstractFileByPath(referencePath);
      if (existingFile instanceof TFile) {
        const existing = await this.app.vault.read(existingFile);
        await this.app.vault.modify(existingFile, applyAgentReference(existing, section));
      } else if (existingFile) {
        new Notice(`${referencePath} exists and is not a file`);
        return;
      } else {
        await this.app.vault.create(referencePath, applyAgentReference("", section));
      }
      new Notice(`Agent reference saved to ${referencePath}`);
    } catch (error) {
      new Notice(`Could not save agent reference: ${error.message}`);
    }
  }

  promptForSessionId() {
    const modal = new Modal(this.app);
    modal.titleEl.setText("Open session");
    const input = modal.contentEl.createEl("input", {
      type: "text",
      cls: "oc-id-input",
      attr: {
        placeholder: "ses_… or connector:session-id (e.g. claude:<uuid>)",
        spellcheck: "false",
      },
    });
    const submit = async () => {
      const value = input.value.trim();
      modal.close();
      if (!value) return;
      const { sessionId, unknownConnector } = this.resolveSessionRef(value);
      if (unknownConnector) {
        new Notice(`Unknown connector: ${unknownConnector}`);
        return;
      }
      if (!sessionId) return;
      if (!value.includes(":") && !sessionId.startsWith("ses_")) {
        new Notice("OpenCode v2 session IDs start with ses_ — prefix other backends' ids with a connector name");
        return;
      }
      await this.openSession(value);
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    modal.contentEl.createEl("button", { cls: "mod-cta", text: "Open" }).addEventListener("click", submit);
    modal.onOpen = () => input.focus();
    modal.open();
  }

  // ----- Listing / routing ----------------------------------------------------

  // Driver for options that may carry a `connector` name; the default
  // connector otherwise. Throws a descriptive error when nothing resolves.
  async loadSessions(options = {}) {
    const driver = this.driverForOptions(options);
    if (!driver) {
      throw new Error(
        typeof options.connector === "string" && options.connector
          ? `Unknown connector: ${options.connector}`
          : "No connector configured",
      );
    }
    return driver.listSessions(options);
  }

  driverForOptions(options = {}) {
    const name = options.connector;
    if (typeof name === "string" && name.trim()) {
      return this.registry.byName(name.trim())?.driver || null;
    }
    return this.registry.defaultConnector()?.driver || null;
  }

  // Registry entry for an options.connector name (or the default) — callers
  // that need the connector's config/id resolve it once and reuse it.
  connectorForOptions(options = {}) {
    const name = options.connector;
    if (typeof name === "string" && name.trim()) {
      return this.registry.byName(name.trim()) || null;
    }
    return this.registry.defaultConnector() || null;
  }

  // Normalizes directory options shared by listing and new-session picking.
  // Directory defaults come from the target connector's config.
  // `~` / `~/…` entries expand against the local home unless { expandHome:
  // false } — required for API-only listings of remote servers, where the
  // local home would point at the wrong machine. Entries keep a trailing
  // "/*" here; the listing gates (splitDirGlobs) decide what it means.
  resolveDirectories(options = {}, connector = null, resolveOptions = {}) {
    const expandHome = resolveOptions.expandHome !== false;
    const config = connector?.config || this.defaultConnectorConfig() || {};
    const requestedDirectories = options.dirs !== undefined
      ? options.dirs
      : options.directories !== undefined
        ? options.directories
        : config.directories;
    // Optional basedir: relative dir entries resolve against it (absolute
    // entries are left untouched) and card labels display relative to it.
    const rawBasedir = String(options.basedir || "").trim();
    // Normalize and drop trailing separators so prefix matching works.
    const basedir = rawBasedir
      ? path.normalize(expandHome ? expandHomePath(rawBasedir) : rawBasedir).replace(/[/\\]+$/, "") || path.sep
      : "";
    const directories = [...new Set((Array.isArray(requestedDirectories) ? requestedDirectories : [requestedDirectories])
      .map((directory) => String(directory || "").trim())
      .filter(Boolean)
      .map((directory) => (expandHome ? expandHomePath(directory) : directory))
      .map((directory) => (basedir && !path.isAbsolute(directory) ? path.join(basedir, directory) : directory))
      .map((directory) => path.normalize(directory)))];
    return { basedir, directories };
  }

  // Directory entries exactly as configured (strings, trimmed) — before
  // resolution, so `~` and "/*" markers stay visible for notices and
  // validation. Mirrors resolveDirectories' source selection.
  rawDirectoryEntries(options = {}, connector = null) {
    const config = connector?.config || this.defaultConnectorConfig() || {};
    const requestedDirectories = options.dirs !== undefined
      ? options.dirs
      : options.directories !== undefined
        ? options.directories
        : config.directories;
    return (Array.isArray(requestedDirectories) ? requestedDirectories : [requestedDirectories])
      .map((directory) => String(directory || "").trim())
      .filter(Boolean);
  }

  // Rows are decorated once here so every consumer (plugin view, Datacore JSX)
  // gets ready-to-render fields instead of re-implementing formatting.
  // With basedir set, directory labels are shown relative to it.
  // Drivers that compute their own state can preset `row.state`.
  // `stateSince` (spec/022) is when that state began — 0 when no backend
  // stamp tells.
  decorateRow(row, basedir = "") {
    const state = row.state || this.sessionState(row);
    const decorated = {
      ...row,
      titleLabel: row.title || "Untitled session",
      state,
      stateLabel: STATE_LABELS[state] || "",
      modelLabel: modelLabel(row.model),
      updatedLabel: formatDate(row.time_updated),
      directoryLabel: displayDirectory(row.directory, basedir || this.vaultRoot),
      tokensLabel: formatTokensFromRow(row),
    };
    decorated.stateSince = stateSinceMs(decorated);
    return decorated;
  }

  // Placeholder row for a pinned id that is not in the connector's data
  // (deleted or wrong id) — rendered as a dashed, muted card so typos show.
  missingSessionRow(id, entry = null) {
    const connector = entry?.connector || this.registry.defaultConnector()?.connector;
    return {
      id,
      title: null,
      titleLabel: id,
      state: "none",
      stateLabel: "",
      stateSince: 0,
      modelLabel: "",
      updatedLabel: "",
      directoryLabel: "",
      tokensLabel: "",
      agent: "",
      connectorId: connector?.id || null,
      connectorName: connector?.name || "",
      source: connector?.kind || "opencode2",
      missing: true,
    };
  }

  sessionState(row) {
    // Live first: the connector's own event stream knows the truth
    // (running, idle, interrupted, error, waiting for permission).
    const driver = this.registry.get(row.connectorId)?.driver;
    if (driver?.streamConnected()) {
      const live = driver.getLiveState(row.id);
      const status = live ? live.status : "idle";
      if (status === "idle") {
        if (row.time_archived) return "archived";
        if (row.time_suspended) return "suspended";
      }
      return status;
    }
    // Fallback: infer from the database.
    if (
      row.last_assistant_time &&
      row.last_assistant_completed == null &&
      Date.now() - Number(row.last_assistant_time) < RUNNING_STALE_MS
    ) {
      return "running";
    }
    if (
      row.last_message_type === "user" &&
      Date.now() - Number(row.time_updated) < RUNNING_STALE_MS
    ) {
      return "running";
    }
    if (row.time_archived) return "archived";
    if (row.time_suspended) return "suspended";
    return "idle";
  }
};

// Events re-delivered to the session's ancestors so parent views can react
// to subagent activity: blocked-on-human state (asks/forms, spec/011) and
// execution lifecycle (spec/014 — an async subagent starts and ends while
// the parent's own turn is already over).
const DESCENDANT_EVENT_TYPES = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
]);

// Events that should trigger a debounced refresh of the SQLite-backed lists.
const LIST_REFRESH_EVENTS = new Set([
  "session.created",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.updated",
  "session.status",
  "session.idle",
  "session.renamed",
  "session.archived",
  "session.unarchived",
  "session.usage.updated",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.step.started",
  "session.step.ended",
  "session.deleted",
]);
