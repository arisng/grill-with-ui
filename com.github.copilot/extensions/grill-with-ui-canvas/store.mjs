// Session-store access for the grill-with-ui canvas extension.
//
// The domain identity is the grill SESSION FOLDER under GRILL_HOME
// (default ~/.grill-with-ui/sessions/<project-key>/<timestamp>/). Every read and
// write here is keyed by that folder, never by an instanceId: a canvas panel is
// one view of a session, and reopening the same session must show the same data.
//
// File ownership (unchanged from the skill, plus one new file):
//   state.json    agent-only, written only through `server.mjs patch`
//   events.jsonl  appended only here, one JSON line per Send
//   visual.html   written only by the drawing subagent, served read-only
//   ui.json       page-only (staged answers, drafts, view mode); the agent never reads it
//   server.json   GONE — the loopback server lives in this process now
//   monitor.json  GONE — one extension process owns the monitor by construction
//
// This module never writes state.json and never appends to events.jsonl on behalf
// of the agent. Reads tolerate a mid-write file (last parse wins) and report a
// corrupt file instead of silently overwriting it.

import * as fs from "node:fs";
import * as path from "node:path";
import os from "node:os";

export const HOME = process.env.GRILL_HOME || path.join(os.homedir(), ".grill-with-ui");

export const paths = (dir) => ({
  dir,
  state: path.join(dir, "state.json"),
  events: path.join(dir, "events.jsonl"),
  visual: path.join(dir, "visual.html"),
  ui: path.join(dir, "ui.json"),
});

// A Windows sharing violation (the target is open in another process for a moment,
// which is exactly what an atomic swap looks like) is transient, so a swap retries it
// instead of failing the patch. Everything else is a real error and is thrown at once.
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY", "EMFILE"]);
const sleepSync = (ms) => {
  // Atomics.wait blocks the thread without a busy loop where the host allows it.
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch { const until = Date.now() + ms; while (Date.now() < until) { /* short backoff */ } }
};

// Atomic: a uniquely named temp file in the same folder, then rename over the
// target, so a concurrent reader never sees a half-written file. The rename retries
// a transient sharing violation with a short backoff: the patch is idempotent, and
// a reader (the page, the monitor, a second patch) can hold the file for a moment.
// `io` is a test seam: it proves the retry without waiting on a real lock.
export function writeJsonAtomic(file, obj, { attempts = 6, delayMs = 20, io = fs } = {}) {
  const text = JSON.stringify(obj, null, 2) + "\n";
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const tmp = `${file}.${process.pid}.${Date.now()}.${i}.tmp`;
    try {
      io.writeFileSync(tmp, text);
      io.renameSync(tmp, file);
      return Buffer.byteLength(text);
    } catch (e) {
      lastErr = e;
      try { io.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
      if (!TRANSIENT.has(e.code)) throw e;
      sleepSync(delayMs * (i + 1));
    }
  }
  throw lastErr;
}

// ---- sessions: discovery ----

export function listSessions(project) {
  const key = keyOf(project);
  const dir = path.join(HOME, "sessions", key);
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const id of fs.readdirSync(dir)) {
    const session = path.join(dir, id);
    const st = readState(session);
    if (!st || typeof st !== "object") continue;
    const qs = Array.isArray(st.questions) ? st.questions : [];
    rows.push({
      session,
      id,
      topic: st.topic || "",
      intent: st.intent || "",
      doc: st.doc || "",
      created: st.created || "",
      finished: st.finished || null,
      open: qs.filter(isOpen).length,
      answered: qs.filter((q) => q.status === "answered").length,
      handled: Number(st.agent && st.agent.handled) || 0,
      lastSeq: lastSeq(paths(session).events),
    });
  }
  rows.sort((a, b) => (b.created < a.created ? -1 : b.created > a.created ? 1 : b.id.localeCompare(a.id)));
  return rows;
}

const keyOf = (root) => String(root).replace(/^[\\/]+/, "").replace(/[\\/:]+/g, "-");

// A session folder is any directory holding a readable state.json. The agent
// passes an absolute path (from `new` or `sessions`); the canvas action can pass
// one too. Anything that is not an existing folder with a state.json is refused
// rather than guessed at.
export function resolveSession(dir) {
  if (typeof dir !== "string" || !dir || !path.isAbsolute(dir)) {
    throw Object.assign(new Error("`session` must be an absolute path to a grill session folder"), { code: "bad-session" });
  }
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw Object.assign(new Error(`no such session folder: ${abs}`), { code: "bad-session" });
  }
  if (!fs.existsSync(paths(abs).state)) {
    throw Object.assign(new Error(`no state.json in ${abs} — is that a grill session folder?`), { code: "bad-session" });
  }
  return abs;
}

// ---- state.json (read-only here) ----

export function readState(dir) {
  try {
    return JSON.parse(fs.readFileSync(paths(dir).state, "utf8"));
  } catch {
    return null;
  }
}

// agent.handled: absent (a fresh grill from `new`) -> 0; present but not a
// non-negative integer -> hard error, never coerced. Coercing a corrupt value to
// 0 would replay the whole history as one wake per turn.
export function readHandled(dir) {
  const st = readState(dir);
  if (!st) {
    throw Object.assign(new Error(`unreadable state.json in ${dir}`), { code: "bad-state" });
  }
  const h = st.agent ? st.agent.handled : undefined;
  if (h === undefined || h === null) return 0;
  if (typeof h !== "number" || !Number.isInteger(h) || h < 0) {
    throw Object.assign(new Error(`agent.handled is not a non-negative integer: ${JSON.stringify(h)}`), { code: "bad-handled" });
  }
  return h;
}

// The monitor polls this constantly while a Send is unacknowledged; a transient
// unreadable file (an in-flight atomic swap) must not be treated as an error, so
// it reports -1 and the caller keeps its previous watermark.
export function safeReadHandled(dir) {
  try {
    return readHandled(dir);
  } catch {
    return -1;
  }
}

// Attaching must not depend on catching the file between two swaps. On Windows a
// rename over an open file is a sharing violation for a few milliseconds, so an
// attach that reads `handled` retries a transient unreadable file. A corrupt
// `agent.handled` is NOT transient and still throws: coercing it to 0 would replay
// the whole history. `read` is a test seam (the retry blocks, so a timer cannot
// repair the file mid-loop the way another process does in production).
export function readHandledWithRetry(dir, { attempts = 5, delayMs = 20, read = readHandled } = {}) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return read(dir);
    } catch (e) {
      lastErr = e;
      if (e.code !== "bad-state") throw e;
      if (i + 1 < attempts) sleepSync(delayMs * (i + 1));
    }
  }
  throw lastErr;
}

// ---- sessions: discovery ----

const isOpen = (q) => q.status === "open" || q.status === "reopened";

export function summarize(dir) {
  const st = readState(dir);
  if (!st) return { ok: false, error: "no readable state.json", session: dir };
  const qs = Array.isArray(st.questions) ? st.questions : [];
  return {
    ok: true,
    session: dir,
    topic: st.topic || "",
    doc: st.doc || "",
    project: st.project || "",
    created: st.created || "",
    finished: Boolean(st.finished),
    round: qs.reduce((m, q) => Math.max(m, Number(q.round) || 0), 0),
    questions: qs.length,
    open: qs.filter(isOpen).length,
    handled: Number(st.agent && st.agent.handled) || 0,
    visual: st.visual && typeof st.visual === "object"
      ? { kind: st.visual.kind, version: Number(st.visual.version) || 0, stale: Boolean(st.visual.stale), drawing: st.visual.drawing || null }
      : null,
  };
}

// ---- events.jsonl (append-only, server-owned) ----

export function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push({ line, ev: JSON.parse(line) }); } catch { /* partial or corrupt line: skip */ }
  }
  return out;
}

export const lastSeq = (file) => readEvents(file).reduce((m, { ev }) => Math.max(m, Number(ev.seq) || 0), 0);

// Append one Send and return the line written. The caller delivers this exact
// line to the agent, so what is on disk and what the agent sees can never differ.
export function appendSend(dir, actions) {
  const p = paths(dir);
  const seq = lastSeq(p.events) + 1;
  const line = JSON.stringify({ type: "send", seq, at: new Date().toISOString(), session: dir, actions });
  fs.appendFileSync(p.events, line + "\n");
  return { seq, line };
}

// ---- ui.json (page-owned staged answers) ----
//
// This is the fix for the ephemeral-port problem: the browser stored staged
// answers in localStorage keyed by ORIGIN, and every canvas start is a new
// ephemeral port, hence a new origin, hence "my answers vanished". Moving them
// into the session folder ties them to the session, which is the real identity.
//
// Format is validated on read: an unrecognized marker or shape is reported, not
// overwritten, so a future format change cannot silently drop a live interview.

export const UI_FORMAT = 1;
export const EMPTY_UI = () => ({ staged: {}, pending: [], drafts: {}, view: "questions", vfeedback: [] });

function validUi(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return "ui.json is not an object";
  if (v.format !== undefined && v.format !== UI_FORMAT) return `ui.json format ${v.format} is not ${UI_FORMAT}`;
  if (v.data === undefined) return "ui.json has no data";
  const d = v.data;
  if (!d || typeof d !== "object" || Array.isArray(d)) return "ui.json data is not an object";
  if (d.staged !== undefined && (typeof d.staged !== "object" || Array.isArray(d.staged))) return "ui.json data.staged is not an object";
  if (d.drafts !== undefined && (typeof d.drafts !== "object" || Array.isArray(d.drafts))) return "ui.json data.drafts is not an object";
  if (d.pending !== undefined && !Array.isArray(d.pending)) return "ui.json data.pending is not an array";
  if (d.vfeedback !== undefined && !Array.isArray(d.vfeedback)) return "ui.json data.vfeedback is not an array";
  return null;
}

export function readUi(dir) {
  const file = paths(dir).ui;
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { ok: true, data: EMPTY_UI(), exists: false };
    throw Object.assign(new Error(`cannot read ui.json: ${e.message}`), { code: "ui-read" });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // Corrupt: report it. The page shows the error and offers a reset rather than
    // the extension overwriting an interview it cannot read.
    return { ok: false, error: `ui.json is not valid JSON: ${e.message}`, data: EMPTY_UI(), exists: true };
  }
  const bad = validUi(parsed);
  if (bad) return { ok: false, error: bad, data: EMPTY_UI(), exists: true };
  return { ok: true, data: reconcileStaged(dir, { ...EMPTY_UI(), ...parsed.data }), exists: true };
}

// ---- staged answers that a Send already carried ----
//
// The page clears its staged snapshot when it Sends, but ui.json is also written by
// whatever page instance is alive, and a page reloaded from a stale ui.json (or a
// PUT that overtook the clear) put an APPLIED answer back on screen. Reading the
// send log closes that loop without a page change: an entry that an acknowledged
// Send carried, and that state.json already records, is not staged any more.
//
// Only entries that are provably applied are dropped — the same answer must be in
// the acked send AND in state.json. A re-staged answer the agent has not recorded,
// or a staged thread (duplicates are legal there), is kept.
const sameAnswer = (a, b) =>
  Boolean(a && b) && a.kind === b.kind &&
  (a.option ?? null) === (b.option ?? null) && (a.text ?? null) === (b.text ?? null);

export function reconcileStagedData(data, { handled, events, state }) {
  const staged = data && data.staged && typeof data.staged === "object" ? data.staged : {};
  const out = {};
  const seqAcked = Number.isFinite(handled) ? handled : -1;
  const acked = [];
  for (const { ev } of events || []) {
    if ((Number(ev.seq) || 0) > seqAcked) continue;
    if (Array.isArray(ev.actions)) acked.push(...ev.actions);
  }
  const questions = new Map();
  for (const q of (state && Array.isArray(state.questions) ? state.questions : [])) {
    if (q && typeof q.id === "string") questions.set(q.id, q);
  }
  for (const [id, s] of Object.entries(staged)) {
    if (!s || typeof s !== "object") { out[id] = s; continue; }
    const next = { ...s };
    const q = questions.get(id);
    const had = (type) => acked.some((a) => a && a.q === id && a.type === type);
    if (next.answer && q && sameAnswer(next.answer, q.answer) &&
      acked.some((a) => a && a.q === id && a.type === "answer" &&
        sameAnswer(next.answer, { kind: a.kind, option: a.option, text: a.text }))) {
      delete next.answer;
    }
    if (next.defer && q && q.status === "deferred" && had("defer")) delete next.defer;
    if (next.reopen && q && (q.status === "reopened" || q.status === "open") && had("reopen")) delete next.reopen;
    if (next.answer || next.defer || next.reopen || (Array.isArray(next.thread) && next.thread.length)) out[id] = next;
  }
  return { ...data, staged: out };
}

function reconcileStaged(dir, data) {
  const handled = safeReadHandled(dir);
  if (handled < 0) return data; // an unreadable state.json proves nothing: keep the staged work
  try {
    const state = readState(dir);
    return reconcileStagedData(data, {
      handled,
      events: readEvents(paths(dir).events),
      state: state || { questions: [] },
    });
  } catch {
    return data;
  }
}

export function writeUi(dir, data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw Object.assign(new Error("ui payload must be an object"), { code: "bad-ui" });
  }
  const payload = {
    format: UI_FORMAT,
    updated: new Date().toISOString(),
    data: {
      staged: data.staged && typeof data.staged === "object" && !Array.isArray(data.staged) ? data.staged : {},
      pending: Array.isArray(data.pending) ? data.pending : [],
      drafts: data.drafts && typeof data.drafts === "object" && !Array.isArray(data.drafts) ? data.drafts : {},
      view: typeof data.view === "string" ? data.view : "questions",
      vfeedback: Array.isArray(data.vfeedback) ? data.vfeedback : [],
    },
  };
  // A page instance reloaded from a stale ui.json PUTs an applied answer back; the
  // same reconciliation the read applies runs here, so the stale write cannot win.
  payload.data = reconcileStaged(dir, payload.data);
  try {
    return writeJsonAtomic(paths(dir).ui, payload);
  } catch (e) {
    throw Object.assign(new Error(`cannot write ui.json: ${e.message}`), { code: "ui-write" });
  }
}

// The gauges the agent and the canvas actions report: how much is staged right
// now, without reading the (large) full ui payload.
export function stagedSummary(dir) {
  const ui = readUi(dir);
  if (!ui.ok) return { ok: false, error: ui.error, sessions: [], staged: 0 };
  const d = ui.data;
  let byQuestionTotal = 0;
  const byQuestion = {};
  for (const [q, s] of Object.entries(d.staged)) {
    if (!s || typeof s !== "object") continue;
    const n = (s.answer ? 1 : 0) + (s.defer ? 1 : 0) + (s.reopen ? 1 : 0) + (Array.isArray(s.thread) ? s.thread.length : 0);
    if (n) byQuestion[q] = n;
    byQuestionTotal += n;
  }
  return {
    ok: true,
    // `staged` is the number the Send button shows: question staging PLUS visual
    // feedback, exactly as the page counts it. `stagedByQuestion` is the
    // question-only breakdown, so a caller can tell the two apart.
    staged: byQuestionTotal + d.vfeedback.length,
    stagedByQuestion: byQuestionTotal,
    byQuestion,
    visualFeedback: d.vfeedback.length,
    pending: Array.isArray(d.pending) ? d.pending.length : 0,
    view: d.view,
    updated: ui.exists ? readUiUpdated(dir) : null,
  };
}

function readUiUpdated(dir) {
  try { return JSON.parse(fs.readFileSync(paths(dir).ui, "utf8")).updated || null; } catch { return null; }
}
