// Extension: grill-with-ui-canvas
//
// Renders the grill-with-ui design interview as a Copilot CANVAS panel instead of a
// separate browser tab, and keeps the agent-aware monitor in the same process.
//
// What changed from the old `.github/extensions/grill-monitor`:
//   * it registers a canvas (`grill-interview`), so the interview is shared state in
//     a panel the user and the agent both act on;
//   * the loopback HTTP server that used to be `server.mjs serve` lives inside this
//     extension (a canvas open handler must return a URL, and the panel is that URL);
//   * the Send monitor is in-process: no child `server.mjs wait`, no monitor.json
//     lock, no server.json port memory.
//
// What did NOT change: the file-ownership invariant. state.json is still written
// ONLY by the agent through `server.mjs patch`; events.jsonl is appended ONLY by the
// server, and the exact line appended is the line delivered to the agent.
//
// This module is wiring only. Storage lives in store.mjs, the HTTP surface in
// http-server.mjs, the monitor in monitor.mjs, and the page in ui/page.html.
//
// Never console.log: stdout is the extension host's JSON-RPC channel.

import * as path from "node:path";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { CanvasError, createCanvas, joinSession } from "@github/copilot-sdk/extension";
import { createSessionServer } from "./http-server.mjs";
import { attachSession, createMonitorRegistry } from "./monitor.mjs";
import {
  lastSeq, listSessions, paths, readHandled, readState, readUi, resolveSession,
  stagedSummary, summarize,
} from "./store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, "ui", "page.html");
export const CANVAS_ID = "grill-interview";
export const VERSION = "0.14.0";

// server.mjs still owns `patch` (and `new`/`sessions`/`glossary`/`adr`). Locating it
// next to this extension keeps the merge/validate rules single-sourced: the canvas
// action runs the same code the agent runs, so they cannot disagree.
function locateServer(explicit) {
  const candidates = [
    explicit,
    process.env.GRILL_SERVER,
    path.join(HERE, "..", "..", "..", "skills", "grill-with-ui", "server.mjs"),
  ].filter((p) => typeof p === "string" && p);
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

let joined = null;
const servers = new Map(); // session dir -> { url, port, refs, close }
const instanceSessions = new Map(); // instanceId -> session dir (so actions and onClose find the session)

const log = (msg, opts) => { try { joined?.log?.(`grill-canvas: ${msg}`, opts); } catch { /* best-effort */ } };
const sendPrompt = async (prompt) => {
  if (!joined) return false;
  try {
    await joined.send({ prompt });
    return true;
  } catch (e) {
    log(`session.send failed: ${e && e.message}`, { level: "error" });
    return false;
  }
};

let monitor = null; // created after joinSession, in the top-level block below

// One attach path for the tool and for a canvas open, so the two can never differ:
// a transiently unreadable state.json cannot silently skip the attachment, and any
// Send stranded by a restart is replayed instead of left on disk.
function attachTo(session) {
  return attachSession(monitor, session);
}

function linkStatus(session) {
  const m = monitor?.status(session) || null;
  return m ? { attached: Boolean(m.attached), queued: m.queued, lastDelivered: m.lastDelivered, stranded: m.stranded, recovered: m.recovered } : { attached: false };
}

async function ensureServer(session) {
  const existing = servers.get(session);
  if (existing) { existing.refs++; return existing; }
  const pageFile = PAGE;
  if (!fs.existsSync(pageFile)) {
    throw new CanvasError("page-missing", `the interview page is missing at ${pageFile}`);
  }
  const handler = createSessionServer({
    session,
    pageFile,
    onSend: ({ seq, line }) => { monitor?.offer(session, seq, line); },
    onLink: () => linkStatus(session),
  });
  let info;
  try {
    info = await handler.listen(0);
  } catch (e) {
    throw new CanvasError("listen-failed", `could not start the session server: ${e.message}`);
  }
  const entry = { url: info.url, port: info.port, refs: 1, close: () => handler.close() };
  servers.set(session, entry);
  log(`serving ${session} at ${entry.url}`);
  return entry;
}

async function releaseServer(session) {
  const entry = servers.get(session);
  if (!entry) return false;
  entry.refs--;
  if (entry.refs > 0) return false;
  servers.delete(session);
  try { await entry.close(); } catch { /* already closed */ }
  return true;
}

// ---- action handlers -------------------------------------------------------

function sessionFrom(input, ctx) {
  const raw = (input && (input.session ?? input.sessionDir)) ?? instanceSessions.get(ctx?.instanceId);
  if (!raw) {
    throw Object.assign(new Error("`session` is required: pass it in the action input, or invoke on a canvas panel already opened for a session"), { code: "bad-session" });
  }
  return resolveSession(raw);
}

const actionHandlers = {
  async grill_state(ctx) {
    let session;
    try { session = sessionFrom(ctx?.input, ctx); } catch (e) { throw new CanvasError("bad-session", e.message); }
    const summary = summarize(session);
    if (!summary.ok) throw new CanvasError("no-state", summary.error);
    const ui = stagedSummary(session);
    const m = monitor?.status(session) || null;
    return {
      ...summary,
      staged: ui.ok ? ui.staged : 0,
      stagedByQuestion: ui.ok ? ui.byQuestion : {},
      pending: ui.ok ? ui.pending : 0,
      monitor: m,
      url: servers.get(session)?.url || null,
    };
  },

  async grill_read_staged(ctx) {
    let session;
    try { session = sessionFrom(ctx?.input, ctx); } catch (e) { throw new CanvasError("bad-session", e.message); }
    const ui = readUi(session);
    if (!ui.ok) throw new CanvasError("bad-ui", ui.error);
    return { session, ...ui.data, exists: ui.exists };
  },

  async grill_visual(ctx) {
    let session;
    try { session = sessionFrom(ctx?.input, ctx); } catch (e) { throw new CanvasError("bad-session", e.message); }
    const st = readState(session);
    if (!st) throw new CanvasError("no-state", `no readable state.json in ${session}`);
    const v = st.visual && typeof st.visual === "object" ? st.visual : null;
    const file = paths(session).visual;
    return {
      session,
      exists: fs.existsSync(file),
      kind: v?.kind ?? null,
      version: Number(v?.version) || 0,
      stale: Boolean(v?.stale),
      drawing: v?.drawing ?? null,
      url: servers.get(session) ? `${servers.get(session).url.replace(/\/$/, "")}/visual` : null,
    };
  },

  // Thin wrapper over `server.mjs patch`, so the canvas and the agent apply exactly
  // the same merge and validation. The patch is passed on stdin; nothing is parsed
  // or validated here, because server.mjs is the single authority for that.
  async grill_patch(ctx) {
    let session;
    try { session = sessionFrom(ctx?.input, ctx); } catch (e) { throw new CanvasError("bad-session", e.message); }
    const patch = ctx?.input?.patch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new CanvasError("bad-patch", "`patch` must be a JSON object shaped like state.json");
    }
    const server = locateServer(ctx?.input?.server);
    if (!server) throw new CanvasError("no-server", "could not locate server.mjs; pass `server` as an absolute path");
    const out = await new Promise((resolve) => {
      const child = execFile(process.execPath, [server, "patch", "--session", session], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
      });
      child.stdin.end(JSON.stringify(patch));
    });
    const line = out.stdout.trim().split("\n").filter(Boolean).pop() || "";
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { /* not a summary line */ }
    if (out.code !== 0) {
      const msg = out.stderr.trim().split("\n").filter(Boolean).pop() || line || `patch exited ${out.code}`;
      throw new CanvasError("patch-rejected", msg.replace(/^grill:\s*/, ""));
    }
    return parsed || { ok: true };
  },
};

// ---- tools -----------------------------------------------------------------

const attachTool = {
  name: "grill_attach",
  description:
    "Attach the grill-with-ui canvas monitor: starts the session's loopback server (if needed) and delivers every canvas Send to this chat as exactly one turn, so you never run `wait` or poll. Call at Start after the session exists, and again on Resume. Detach at Finish with grill_detach. The canvas itself is opened with the grill-interview canvas, not by this tool.",
  skipPermission: true,
  defer: "never",
  parameters: {
    type: "object",
    properties: {
      session: { type: "string", description: "Absolute path to the grill session folder (from `new` or `sessions`)." },
      server: { type: "string", description: "Optional absolute path to the skill's server.mjs; only needed when it is not beside this extension." },
    },
    required: ["session"],
  },
  handler: async (args) => {
    try {
      const session = resolveSession(args?.session);
      const link = attachTo(session);
      const entry = await ensureServer(session);
      return JSON.stringify({
        ok: true,
        version: VERSION,
        canvas: CANVAS_ID,
        session,
        url: entry.url,
        handled: link.handled,
        recovered: link.recovered,
        stateError: link.stateError,
        stranded: linkStatus(session).stranded,
        server: locateServer(args?.server),
      });
    } catch (e) {
      return JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) });
    }
  },
};

const detachTool = {
  name: "grill_detach",
  description:
    "Detach the grill-with-ui canvas monitor so no further Sends wake the chat. Call at Finish (after the docs are saved) or whenever the interview stops. The canvas panel keeps its state.",
  skipPermission: true,
  defer: "never",
  parameters: {
    type: "object",
    properties: { session: { type: "string", description: "Absolute path to the grill session folder." } },
    required: ["session"],
  },
  handler: async (args) => {
    try {
      const session = resolveSession(args?.session);
      const stopped = monitor.detach(session);
      await releaseServer(session);
      return JSON.stringify({ ok: true, stopped, version: VERSION, canvas: CANVAS_ID });
    } catch (e) {
      return JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) });
    }
  },
};

const statusTool = {
  name: "grill_status",
  description:
    "Report grill-with-ui canvas state for one attached session (or all): monitor alive, last delivered Send seq, agent.handled, server url, staged-answer count, and any failure. Read-only. Includes `canvas: \"grill-interview\"` and `version`, so a stale pre-canvas grill-monitor copy is detectable: if this tool responds without them, that install is the old extension.",
  skipPermission: true,
  defer: "never",
  parameters: {
    type: "object",
    properties: { session: { type: "string", description: "Absolute session folder; omit to list every attached session." } },
    required: [],
  },
  handler: async (args) => {
    const only = args && typeof args.session === "string" && args.session ? path.resolve(args.session) : null;
    const rows = [];
    const dirs = monitor ? monitor.dirs() : [];
    const targets = only ? dirs.filter((d) => d === only) : dirs;
    for (const dir of targets) {
      let handled = null;
      let stateError = null;
      try { handled = readHandled(dir); } catch (e) { stateError = e && e.message ? e.message : String(e); }
      const ui = stagedSummary(dir);
      rows.push({
        session: dir,
        ...(monitor.status(dir) || {}),
        handled,
        stateError,
        staged: ui.ok ? ui.staged : null,
        url: servers.get(dir)?.url || null,
      });
    }
    // A session the caller named explicitly is reported even when no monitor is
    // attached, so `grill_status --session` answers "is this session writable?".
    if (only && rows.length === 0) {
      let handled = null, stateError = null;
      try { handled = readHandled(only); } catch (e) { stateError = e && e.message ? e.message : String(e); }
      const ui = stagedSummary(only);
      let stranded = 0;
      try { stranded = Math.max(0, lastSeq(paths(only).events) - (Number.isInteger(handled) ? handled : 0)); } catch { /* unreadable log */ }
      rows.push({ session: only, attached: false, monitorAlive: false, handled, stateError, staged: ui.ok ? ui.staged : null, stranded, url: servers.get(only)?.url || null });
    }
    // The attachment is the one piece of state nothing in chat can see by itself: a
    // detached session with Sends past agent.handled is exactly the "I sent #3 and it
    // never woke you" symptom, so say so instead of leaving it to the raw fields.
    const warnings = rows
      .filter((r) => !r.attached && Number(r.stranded) > 0)
      .map((r) => `${r.session} is not attached and has ${r.stranded} undelivered Send(s): call grill_attach {session} to deliver them.`);
    return JSON.stringify({ ok: true, version: VERSION, canvas: CANVAS_ID, monitors: rows, warning: warnings.length ? warnings.join(" ") : null });
  },
};

const readStagedTool = {
  name: "grill_read_staged",
  description:
    "Read what the user has staged in the grill canvas but NOT yet Sent (staged answers, discussion drafts, view mode). This is the shared-state gain over the old browser tab: you can act on staged work without waiting for Send. Read-only.",
  skipPermission: true,
  defer: "never",
  parameters: {
    type: "object",
    properties: { session: { type: "string", description: "Absolute path to the grill session folder." } },
    required: ["session"],
  },
  handler: async (args) => {
    try {
      const session = resolveSession(args?.session);
      const ui = readUi(session);
      if (!ui.ok) return JSON.stringify({ ok: false, error: ui.error, session });
      return JSON.stringify({ ok: true, session, exists: ui.exists, ...ui.data });
    } catch (e) {
      return JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) });
    }
  },
};

const sessionsTool = {
  name: "grill_sessions",
  description:
    "List grill sessions for a project (newest first), so the canvas can be opened on the right one. Read-only. Pass `project` (absolute path) to scope it; omit to use this process's cwd.",
  skipPermission: true,
  defer: "never",
  parameters: {
    type: "object",
    properties: {
      project: { type: "string", description: "Absolute project root; omit to use the current working directory." },
      all: { type: "boolean", description: "Include finished sessions." },
    },
    required: [],
  },
  handler: async (args) => {
    try {
      const project = path.resolve(args?.project || process.cwd());
      const rows = listSessions(project).filter((r) => args?.all || !r.finished);
      return JSON.stringify({ ok: true, project, sessions: rows });
    } catch (e) {
      return JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) });
    }
  },
};

// ---- canvas declaration ----------------------------------------------------

const canvas = createCanvas({
  id: CANVAS_ID,
  displayName: "Grill Interview",
  description: "A grilling design interview for one session: answer questions, discuss, send, and see the design form.",
  inputSchema: {
    type: "object",
    properties: {
      session: { type: "string", description: "Absolute path to the grill session folder (from `grill_sessions` or `new`)." },
      project: { type: "string", description: "Optional absolute project root, used to pick the newest session when `session` is omitted." },
    },
  },
  actions: [
    {
      name: "grill_state",
      description: "Compact session summary: round, questions, open count, handled seq, staged count, visual status, server url.",
      inputSchema: { type: "object", properties: { session: { type: "string", description: "Absolute session folder; defaults to this canvas instance's session." } } },
      handler: async (ctx) => actionHandlers.grill_state(ctx),
    },
    {
      name: "grill_read_staged",
      description: "Read staged answers, drafts and view mode that the user has not Sent yet.",
      inputSchema: { type: "object", properties: { session: { type: "string", description: "Absolute session folder; defaults to this canvas instance's session." } } },
      handler: async (ctx) => actionHandlers.grill_read_staged(ctx),
    },
    {
      name: "grill_patch",
      description: "Apply a state.json patch through the same merge/validation the agent uses (server.mjs patch).",
      inputSchema: {
        type: "object",
        properties: {
          patch: { type: "object", description: "The JSON patch to merge into state.json." },
          session: { type: "string", description: "Absolute session folder; defaults to this canvas instance's session." },
        },
        required: ["patch"],
      },
      handler: async (ctx) => actionHandlers.grill_patch(ctx),
    },
    {
      name: "grill_visual",
      description: "Report the current visual: kind, version, stale flag, drawing status, and the /visual URL.",
      inputSchema: { type: "object", properties: { session: { type: "string", description: "Absolute session folder; defaults to this canvas instance's session." } } },
      handler: async (ctx) => actionHandlers.grill_visual(ctx),
    },
  ],
  // Idempotent: reopening the same instanceId reuses the live server and reloads
  // from the session folder, so state is preserved rather than restarted.
  open: async (ctx) => {
    const input = ctx?.input || {};
    let session;
    try {
      session = resolveSession(input.session || pickNewest(input.project));
    } catch (e) {
      throw new CanvasError("bad-session", e.message);
    }
    const st = readState(session);
    if (!st) throw new CanvasError("no-state", `no readable state.json in ${session}`);
    instanceSessions.set(ctx.instanceId, session);
    const entry = await ensureServer(session);
    // A panel opening IS an attach: the user can press Send the moment it renders,
    // and a Send with no listener would sit on disk until someone attached. The
    // attach also replays anything that was stranded (see attachTo).
    const link = attachTo(session);
    if (link.recovered) log(`recovered ${link.recovered} undelivered Send(s) for ${session}`);
    if (link.stateError) log(`attached with an unreadable state.json (${link.stateError}); delivery starts at the last Send on disk`, { level: "warn" });
    return {
      title: `Grill · ${st.topic || path.basename(session)}`,
      url: `${entry.url}?instance=${encodeURIComponent(ctx.instanceId)}`,
    };
  },
  onClose: async (ctx) => {
    const session = instanceSessions.get(ctx?.instanceId);
    if (!session) return;
    instanceSessions.delete(ctx.instanceId);
    // Do not detach the monitor here: hiding a panel must not stop Send delivery
    // for a chat that is still listening. Only the free the server reference.
    await releaseServer(session);
  },
});

function pickNewest(project) {
  const where = typeof project === "string" && project ? project : "this workspace";
  if (typeof project !== "string" || !project) {
    throw new Error("no grill session to open: run `node <skill>/server.mjs new --topic \"…\" --intent \"…\"` first (it prints the session path), then open the canvas with that `session`. Without a project, pass `project` to pick its newest session.");
  }
  const rows = listSessions(path.resolve(project)).filter((r) => !r.finished);
  if (rows.length === 0) {
    throw new Error(`no open grill session for ${where}: run \`node <skill>/server.mjs new --topic "…" --intent "…"\` there first (it prints the session path), then open the canvas with that \`session\`.`);
  }
  return rows[0].session;
}

// ---- registration ----------------------------------------------------------
//
// A stale pre-canvas `grill-monitor` can already hold the tool names. The old
// extension silently `process.exit(0)`d on that clash, so the failure looked like
// "the panel never appears". This one records why it lost and stays alive long
// enough to say so, which the migration note in SKILL.md tells the agent to check.
try {
  joined = await joinSession({
    canvases: [canvas],
    tools: [attachTool, detachTool, statusTool, readStagedTool, sessionsTool],
    hooks: {
      onSessionEnd: async () => {
        monitor?.detachAll();
        for (const [session, entry] of [...servers]) {
          servers.delete(session);
          try { await entry.close(); } catch { /* already closed */ }
        }
      },
    },
    extensionInfo: { name: CANVAS_ID, version: VERSION },
  });
  monitor = createMonitorRegistry({ sendPrompt, log });
  joined.on("session.idle", () => monitor?.onIdle());
  log(`ready (v${VERSION}) — canvas ${CANVAS_ID}`);
} catch (e) {
  const msg = String((e && e.message) || e);
  if (/already registered|name clash/i.test(msg)) {
    // Deliberately NOT a silent exit: this is the symptom of a leftover
    // grill-monitor install, and a silent exit is what made it undiagnosable.
    try {
      process.stderr.write(
        `grill-with-ui-canvas: could not register — a device ID or tool name is already held by another extension (${msg}).\n` +
        `This is usually a stale grill-monitor in ~/.copilot/extensions/grill-monitor — delete that folder, then reload extensions.\n`,
      );
    } catch { /* best-effort */ }
    process.exit(1);
  }
  throw e;
}

// Test seam: lets the unit tests drive the monitor and actions without an SDK.
export const __test = { monitor: () => monitor, setMonitor: (m) => { monitor = m; }, actionHandlers, ensureServer, releaseServer, servers, locateServer };
