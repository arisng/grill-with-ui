#!/usr/bin/env node
// grill-with-ui server. Plain Node, no dependencies, no build step.
//
//   new      --topic T [--intent I] [--doc P]         create a session folder under GRILL_HOME, print {session,key,project,id,doc,intent}
//                                                   --doc defaults to .grill-with-ui/<yymmdd>-<slug>/design.md (stamp = start date)
//   sessions [--all]                                list this project's sessions (newest first; --all adds finished ones)
//   pending  --session DIR                          print every Send past agent.handled (replay on resume)
//   glossary --session DIR                          parse the repo's GLOSSARY-MAP.md (a legacy CONTEXT-MAP.md
//                                                   still parses) and print one JSON line:
//                                                   {map, rootGlossary, fallback, fallbackAdr, contexts:[{name,path,folder,adr}]}
//                                                   — the bounded-context locations the Finish step picks from
//                                                   (context is a legacy alias for this command)
//   adr      --session DIR --folder F --title T     scaffold one ADR file (NNNN-slug.md) from adr-template.md:
//                                                   [--status Accepted|Proposed] the number is the next free one in F,
//                                                   the date is the grill's start day, the author is git's user.name;
//                                                   print one JSON line {path,number,title}
//   patch    --session DIR [--file P]               apply a JSON patch (stdin, or the file P) to state.json: merge,
//                                                   validate, write atomically, print one short summary line
//
// There is no `serve`, `wait` or `url` any more. Serving and the Send monitor moved
// into the grill-with-ui-canvas extension (com.github.copilot/extensions/
// grill-with-ui-canvas/), which owns one loopback server per session and delivers
// each Send to the chat in-process. `patch` stays here because it is the single
// authority for the state.json merge, and the canvas action calls this same code.
//
// Files (per session folder): state.json  — written only by the agent, through `patch`
//                             events.jsonl — appended only by the canvas extension, one line per Send
//                             ui.json      — staged answers, written only by the canvas extension server
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import tty from "node:tty";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.GRILL_HOME || path.join(os.homedir(), ".grill-with-ui");

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const k = a.slice(2), v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) o[k] = true; else { o[k] = v; i++; }
  }
  return o;
}
const print = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const die = (msg, code = 2) => { process.stderr.write(`grill: ${msg}\n`); process.exit(code); };
// Atomic: a temp file in the same folder, then rename, so a reader never sees half a file.
// A Windows sharing violation (another process holds the target for a moment) is
// transient and the patch is idempotent, so the swap retries it with a short backoff.
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY", "EMFILE"]);
function writeJson(file, obj, { attempts = 6, delayMs = 20 } = {}) {
  const text = JSON.stringify(obj, null, 2) + "\n";
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const tmp = `${file}.${process.pid}.${i}.tmp`;
    try { fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); return Buffer.byteLength(text); }
    catch (e) {
      lastErr = e;
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
      if (!TRANSIENT.has(e.code)) throw e;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs * (i + 1)); }
      catch { const until = Date.now() + delayMs * (i + 1); while (Date.now() < until) { /* backoff */ } }
    }
  }
  throw lastErr;
}
function mustSession(o) {
  if (!o.session || o.session === true) die("--session <dir> is required");
  const dir = path.resolve(o.session);
  if (!fs.existsSync(dir)) die(`no such session folder: ${dir}`);
  return dir;
}

// True when `p` falls outside `base` (absolute, or a `..` walk out of the tree).
const escapes = (base, p) => { const r = path.relative(base, p); return r === ".." || r.startsWith(`..${path.sep}`) || path.isAbsolute(r); };

// ---- glossary location: what Finish recorded, else the root file ----
// Finish writes the glossary and records its path in finished.glossary — the repo root
// normally, or the matching bounded context's GLOSSARY.md when the repo keeps a
// GLOSSARY-MAP.md (its root belongs to the map). Pre-rename state still records
// finished.context, and pre-rename repos still have CONTEXT.md: both are read, but
// anything new is written under the GLOSSARY names. The recorded path must resolve
// inside the project: a stray absolute or `..` path never wins, so the Terms panel
// cannot read a stray file outside the repo.
function pickContextFile(project, st) {
  const root = path.join(project, "GLOSSARY.md");
  const legacyRoot = path.join(project, "CONTEXT.md");
  const rec = st && st.finished && (st.finished.glossary || st.finished.context);
  if (typeof rec === "string" && rec) {
    const file = path.resolve(project, rec);
    if (!escapes(project, file)) return file;
  }
  return fs.existsSync(root) ? root : legacyRoot;
}

// ADR folder inside a location: whichever of docs/adr or .docs/adr already exists there;
// neither → docs/adr (and docs/adr wins when both exist).
function adrFolderIn(folder) {
  const plain = path.join(folder, "docs", "adr");
  if (fs.existsSync(plain)) return plain;
  const dotted = path.join(folder, ".docs", "adr");
  return fs.existsSync(dotted) ? dotted : plain;
}

// ---- session key: git common root (all worktrees share it), cwd outside git ----
function projectRoot(cwd) {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return fs.realpathSync(path.dirname(common));
  } catch { return fs.realpathSync(cwd); }
}
const keyOf = (root) => root.replace(/^[\\/]+/, "").replace(/[\\/:]+/g, "-");
const pad2 = (n) => String(n).padStart(2, "0");
function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
const dateStamp = (d = new Date()) => `${String(d.getFullYear()).slice(-2)}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
const slugOf = (topic) => String(topic ?? "").toLocaleLowerCase()
  .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "untitled";
const posix = (p) => p.split(path.sep).join("/");

function cmdNew(o) {
  const project = projectRoot(process.cwd());
  const key = keyOf(project);
  const dir = path.join(HOME, "sessions", key);
  fs.mkdirSync(dir, { recursive: true });
  const id = stamp();
  let session = path.join(dir, id);
  for (let n = 2; fs.existsSync(session); n++) session = path.join(dir, `${id}-${n}`);
  fs.mkdirSync(session);
  const now = new Date().toISOString();
  const doc = typeof o.doc === "string" && o.doc
    ? o.doc
    : posix(path.join(".grill-with-ui", `${dateStamp()}-${slugOf(o.topic)}`, "design.md"));
  writeJson(path.join(session, "state.json"), {
    topic: typeof o.topic === "string" ? o.topic : "",
    intent: typeof o.intent === "string" ? o.intent : "",
    doc,
    project, created: now, agent: { status: "working", since: now }, terms: [], questions: [],
  });
  fs.writeFileSync(path.join(session, "events.jsonl"), "");
  print({ session, key, project, id: path.basename(session), doc, intent: typeof o.intent === "string" ? o.intent : "" });
}

// ---- events.jsonl helpers ----
function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push({ line, ev: JSON.parse(line) }); } catch { /* partial or corrupt line: skip */ }
  }
  return out;
}
const lastSeq = (file) => readEvents(file).reduce((m, { ev }) => Math.max(m, Number(ev.seq) || 0), 0);
function readState(session) {
  try { return JSON.parse(fs.readFileSync(path.join(session, "state.json"), "utf8")); } catch { return null; }
}
const isOpen = (q) => q.status === "open" || q.status === "reopened";

// ---- sessions (for resume) ----
function cmdSessions(o) {
  const dir = path.join(HOME, "sessions", keyOf(projectRoot(process.cwd())));
  if (!fs.existsSync(dir)) return;
  const rows = [];
  for (const id of fs.readdirSync(dir)) {
    const session = path.join(dir, id);
    const st = readState(session);
    if (!st) continue;
    const qs = Array.isArray(st.questions) ? st.questions : [];
    rows.push({
      session, id, topic: st.topic || "", intent: st.intent || "", doc: st.doc || "", created: st.created || "", finished: st.finished || null,
      open: qs.filter(isOpen).length, answered: qs.filter((q) => q.status === "answered").length,
      handled: Number(st.agent && st.agent.handled) || 0, lastSeq: lastSeq(path.join(session, "events.jsonl")),
    });
  }
  rows.sort((a, b) => (b.created < a.created ? -1 : b.created > a.created ? 1 : b.id.localeCompare(a.id)));
  for (const r of rows) if (o.all || !r.finished) print(r);
}

// ---- pending (replay on resume) ----
function cmdPending(o) {
  const session = mustSession(o);
  const st = readState(session);
  const handled = Number(st && st.agent && st.agent.handled) || 0;
  for (const { line, ev } of readEvents(path.join(session, "events.jsonl"))) {
    if ((Number(ev.seq) || 0) > handled) process.stdout.write(line + "\n");
  }
}

// ---- glossary (bounded-context discovery: parse the repo's GLOSSARY-MAP.md) ----
// One JSON line the Finish step reads instead of the map itself: which contexts exist,
// where each one's glossary and ADR folder live, and what a non-mapped glossary would use.
// A pre-rename repo's CONTEXT-MAP.md still parses and its CONTEXT.md links still count —
// but fallback always names the new file, so anything created from here is GLOSSARY.md.
function cmdGlossary(o) {
  const session = mustSession(o);
  const st = readState(session);
  if (!st) die(`no state.json in ${session}`, 1);
  const project = st.project;
  if (typeof project !== "string" || !path.isAbsolute(project)) die("state has no project", 1);
  const rel = (p) => posix(path.relative(project, p));
  const mapPath = [path.join(project, "GLOSSARY-MAP.md"), path.join(project, "CONTEXT-MAP.md")]
    .find((p) => fs.existsSync(p));
  const hasMap = Boolean(mapPath);
  // The map is the index of bounded contexts: `- [Name](./path/GLOSSARY.md) — description`.
  // Only bullet links to a glossary file count (legacy CONTEXT.md links count too);
  // relationship prose and other links are not contexts.
  const contexts = [];
  if (mapPath) {
    const seen = new Set();
    const text = fs.readFileSync(mapPath, "utf8");
    for (const [, name, target] of text.matchAll(/^\s*[-*]\s+\[([^\]]+)\]\(([^)\s]+)[^)]*\)/gm)) {
      if (!/(^|\/)(GLOSSARY|CONTEXT)\.md$/i.test(target)) continue;
      const file = path.resolve(project, target);
      if (escapes(project, file)) continue; // the map may point anywhere; we never follow outside
      const inner = path.relative(project, file);
      const key = posix(inner);
      if (seen.has(key)) continue;
      seen.add(key);
      const folder = path.dirname(file);
      contexts.push({ name, path: key, folder: rel(folder), adr: rel(adrFolderIn(folder)) });
    }
  }
  // "beside the design doc" — the offer when no mapped context fits. Never outside the project.
  // It always names GLOSSARY.md: the target is the new name even where a legacy CONTEXT.md
  // sits (domain-brief renames before merging — one file, never two).
  const doc = typeof st.doc === "string" && st.doc ? st.doc : "";
  let fallback = "GLOSSARY.md";
  if (doc) {
    const dir = path.dirname(path.resolve(project, doc));
    if (!escapes(project, dir)) fallback = posix(path.join(path.relative(project, dir), "GLOSSARY.md"));
  }
  print({
    map: hasMap,
    rootGlossary:
      fs.existsSync(path.join(project, "GLOSSARY.md")) || fs.existsSync(path.join(project, "CONTEXT.md")),
    fallback,
    fallbackAdr: hasMap ? rel(adrFolderIn(project)) : "docs/adr", // no map: the standing docs/adr convention
    contexts,
  });
}

// ---- adr (scaffold one ADR file: the template, the number, the date, the author) ----
// The agent writes the sections; the server owns the mechanical parts. The number is
// claimed once — two grills finishing at once in one repo cannot pick the same one, and
// an existing file is never overwritten — and the header always matches the template.
function gitAuthor(project) {
  try {
    const name = execFileSync("git", ["config", "--get", "user.name"],
      { cwd: project, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (name) return name;
  } catch { /* no git, not a repo, or no identity configured */ }
  return "grill-with-ui";
}
// The local day of the grill's start: state.created is UTC, the doc folder's stamp is
// local, so the ADR's date has to be rendered in local time to match it.
function startDate(created) {
  const d = typeof created === "string" ? new Date(created) : new Date();
  const when = Number.isNaN(d.getTime()) ? new Date() : d;
  return `${when.getFullYear()}-${pad2(when.getMonth() + 1)}-${pad2(when.getDate())}`;
}
const replaceLine = (text, prefix, value) => {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.startsWith(prefix));
  if (i < 0) return text;
  lines[i] = value;
  return lines.join("\n");
};
function cmdAdr(o) {
  const session = mustSession(o);
  const st = readState(session);
  if (!st) die(`no state.json in ${session}`, 1);
  const project = st.project;
  if (typeof project !== "string" || !path.isAbsolute(project)) die("state has no project", 1);
  if (!o.folder || o.folder === true) die("--folder <adr-folder> is required");
  if (!o.title || o.title === true) die("--title <decision title> is required");
  const title = String(o.title).trim();
  if (!title) die("--title <decision title> is required");
  const status = o.status && o.status !== true ? String(o.status).trim() : "Accepted";
  if (status !== "Accepted" && status !== "Proposed") die(`--status must be Accepted or Proposed, not ${status}`);
  const folder = path.resolve(project, String(o.folder));
  if (escapes(project, folder)) die(`the ADR folder ${o.folder} is outside the project`);
  const tplFile = path.join(HERE, "adr-template.md");
  if (!fs.existsSync(tplFile)) die("adr-template.md is missing from the skill folder");
  const tpl = fs.readFileSync(tplFile, "utf8");
  const author = gitAuthor(project);
  const date = startDate(st.created);
  try { fs.mkdirSync(folder, { recursive: true }); } catch (e) { die(`could not create the ADR folder ${o.folder}: ${e.code || oneLine(e.message)}`, 1); }
  // The next number after the highest one in the folder, then up until an unused one is
  // free: the highest can already be taken by a file that appeared since the scan.
  const used = () => {
    const seen = new Set();
    for (const name of fs.readdirSync(folder)) {
      const m = /^(\d{4})-/.exec(name);
      if (m) seen.add(Number(m[1]));
    }
    return seen;
  };
  let number = 0, file = "", text = "";
  for (let attempt = 0; attempt < 20; attempt++) {
    const taken = used();
    number = 1;
    for (const n of taken) if (n >= number) number = n + 1;
    while (taken.has(number)) number++;
    const num = String(number).padStart(4, "0");
    file = path.join(folder, `${num}-${slugOf(title)}.md`);
    text = replaceLine(replaceLine(replaceLine(replaceLine(tpl,
      "# NNNN:", `# ${num}: ${title}`),
      "* **Status:**", `* **Status:** ${status}`),
      "* **Date:**", `* **Date:** ${date}`),
      "* **Authors:**", `* **Authors:** ${author}`);
    try { fs.writeFileSync(file, text, { flag: "wx" }); break; }
    catch (e) {
      if (e.code === "EEXIST") continue; // claimed between the scan and the write
      die(`could not write the ADR ${path.basename(file)}: ${e.code || oneLine(e.message)}`, 1);
    }
  }
  if (!fs.existsSync(file)) die("could not claim a free ADR number", 1);
  print({ path: posix(path.relative(project, file)), number, title });
}

// ---- patch (the agent's only way to write state.json) ----
// The agent sends only what changed, so the whole state never passes through its context.
//   null deletes a key, at any level
//   agent, visual: merge one level (visual.thread and visual.queued append)
//   questions: keyed by id. A known id merges one level (its thread appends). An unknown id
//     with a title is a new question, appended with defaults; without a title it is an error.
//   terms: keyed by term; a known term is replaced whole, a new one appended
//          (an array of entries, or an object keyed by term; null deletes one entry)
//   any other key: replaced whole
// Before the merge, the server stamps the times the agent leaves out (see stampTimes).
class PatchError extends Error {}
const bad = (msg) => { throw new PatchError(msg); };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();
const fieldsOf = (p, where) => {
  if (Object.hasOwn(p, "__proto__")) bad(`"__proto__" in ${where} is not a state.json field`);
  return Object.entries(p);
};
// A value written whole carries no null-valued keys: null means "delete" everywhere.
const clean = (v) => (Array.isArray(v) ? v.map(clean)
  : isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, clean(x)])) : v);
const newQuestionDefaults = () => ({ status: "open", deps: [], options: [], thread: [], durable: false, updated: false });
const THREAD = ["thread"];
const VISUAL_APPENDS = ["thread", "queued"];

// Agents do not reliably know the current time, so the server stamps every time the patch
// leaves out (or gives as null); an explicit time in the patch always wins:
//   agent.since          when the patch gives agent.status
//   <q>.explore.at       when the patch gives a question's explore
//   visual.at            when the patch changes visual.version
//   visual.drawing.since when the patch gives visual.drawing
//   finished.at          when the patch gives finished
//   at on each appended message in a question's thread or visual.thread
// Returns a stamped copy of the patch; shapes it does not recognise are left for the merge
// and validation to reject.
function stampTimes(p, state, now) {
  const fill = (o, k) => (isObj(o) && o[k] == null ? { ...o, [k]: now } : o);
  const messages = (list) => (Array.isArray(list) ? list.map((m) => fill(m, "at")) : list);
  const out = { ...p };
  if (isObj(out.agent) && out.agent.status != null) out.agent = fill(out.agent, "since");
  if (isObj(out.finished)) out.finished = fill(out.finished, "at");
  if (Array.isArray(out.questions)) {
    out.questions = out.questions.map((q) => {
      if (!isObj(q)) return q;
      const s = { ...q };
      if (isObj(s.explore)) s.explore = fill(s.explore, "at");
      if ("thread" in s) s.thread = messages(s.thread);
      return s;
    });
  }
  if (isObj(out.visual)) {
    let v = { ...out.visual };
    const current = isObj(state) && isObj(state.visual) ? state.visual.version : undefined;
    if (v.version != null && v.version !== current) v = fill(v, "at");
    if (isObj(v.drawing)) v.drawing = fill(v.drawing, "since");
    if ("thread" in v) v.thread = messages(v.thread);
    out.visual = v;
  }
  return out;
}

function appendTo(current, added, where) {
  if (!Array.isArray(added)) bad(`${where} in a patch must be an array of the new entries to append`);
  if (current !== undefined && !Array.isArray(current)) bad(`${where} in state.json is not an array`);
  return [...(current || []), ...added.map(clean)];
}
// One level: each key given replaces that key (null deletes it); keys in `appends` append.
function mergeOne(current, p, where, appends = []) {
  if (!isObj(p)) bad(`${where} in a patch must be an object`);
  const out = isObj(current) ? { ...current } : {};
  for (const [k, v] of fieldsOf(p, where)) {
    if (v === null) delete out[k];
    else if (appends.includes(k)) out[k] = appendTo(out[k], v, `${where}.${k}`);
    else out[k] = clean(v);
  }
  return out;
}
function patchQuestions(current, list) {
  if (!Array.isArray(list)) bad("questions in a patch must be an array of entries, each with an id");
  if (!Array.isArray(current)) bad("questions in state.json is not an array");
  const qs = current.slice();
  for (const p of list) {
    if (!isObj(p) || typeof p.id !== "string" || !p.id) bad("every question entry in a patch needs a string id");
    const i = qs.findIndex((q) => isObj(q) && q.id === p.id);
    if (i >= 0) { qs[i] = mergeOne(qs[i], p, p.id, THREAD); continue; }
    if (p.title == null) {
      const ids = qs.map((q) => q && q.id).join(", ") || "none yet";
      bad(`no question ${JSON.stringify(p.id)} in state.json (ids: ${ids}); a new question needs round, title, and rec`);
    }
    const missing = ["round", "rec"].filter((k) => p[k] == null);
    if (missing.length) bad(`new question ${p.id} needs ${missing.join(" and ")}`);
    const q = mergeOne({}, p, p.id, THREAD);
    for (const [k, d] of Object.entries(newQuestionDefaults())) if (!(k in q)) q[k] = d;
    qs.push(q);
  }
  return qs;
}
function patchTerms(current, list) {
  if (current != null && !Array.isArray(current)) bad("terms in state.json is not an array");
  // SKILL.md describes terms as keyed by term, which reads as an object; the array
  // of entries is the canonical form. Both are accepted so a patch written either
  // way lands, and the merged result is always the array. A null value under a key
  // deletes that term, like null everywhere else in a patch.
  let entries = list;
  if (isObj(list)) {
    entries = Object.entries(list).map(([term, v]) => (v === null ? { term, __delete: true } : { term, ...(isObj(v) ? v : {}) }));
  } else if (!Array.isArray(list)) {
    bad("terms in a patch must be an array of entries, each with a term (or an object keyed by term)");
  }
  const ts = (current || []).slice();
  for (const t of entries) {
    if (!isObj(t) || typeof t.term !== "string" || !t.term) bad("every term entry in a patch needs a string term");
    const i = ts.findIndex((x) => isObj(x) && x.term === t.term);
    if (t.__delete) { if (i >= 0) ts.splice(i, 1); continue; }
    if (i >= 0) ts[i] = clean(t); else ts.push(clean(t));
  }
  return ts;
}
function applyPatch(state, p, now) {
  if (!isObj(p)) bad("the patch must be a JSON object shaped like state.json");
  const out = { ...state };
  for (const [k, v] of fieldsOf(stampTimes(p, state, now), "the patch")) {
    if (v === null) delete out[k];
    else if (k === "agent") out.agent = mergeOne(out.agent, v, "agent");
    else if (k === "visual") out.visual = mergeOne(out.visual, v, "visual", VISUAL_APPENDS);
    else if (k === "questions") out.questions = patchQuestions(out.questions, v);
    else if (k === "terms") out.terms = patchTerms(out.terms, v);
    else out[k] = clean(v);
  }
  return out;
}

// The shape the page and SKILL.md rely on (the schema at the end of SKILL.md). Every field the
// page reads is checked for the type the render uses it as: a list it maps is an array, and text
// it shows is a string. Text goes through String() on the page, which throws on an object whose
// own toString is not a function, so "any value" is not safe there. Optional fields stay optional.
const STATUSES = ["open", "answered", "deferred", "reopened"];
const ANSWER_KINDS = ["accept", "option", "text"];
function validateState(s) {
  const need = (ok, msg) => { if (!ok) bad(msg); };
  const str = (v) => typeof v === "string";
  const strs = (v) => Array.isArray(v) && v.every(str);
  const bool = (v) => typeof v === "boolean";
  const count = (v) => Number.isInteger(v) && v >= 0;
  const check = (o, k, ok, msg) => { if (k in o) need(ok(o[k]), msg); };
  const texts = (o, keys, where) => { for (const k of keys) check(o, k, str, `${where}.${k} must be a string`); };
  const messages = (list, where) => {
    need(Array.isArray(list), `${where} must be an array`);
    list.forEach((m, i) => need(isObj(m) && (m.who === "user" || m.who === "agent") && str(m.text) && (m.at === undefined || str(m.at)),
      `${where}[${i}] must be {"who":"user"|"agent","text":"…","at":"ISO"}`));
  };
  for (const k of ["topic", "intent", "doc", "project", "created", "note"]) check(s, k, str, `${k} must be a string`);
  // domainModeling is LEGACY: the old opt-in flag. Accepted so sessions created before the
  // pipeline still validate, then ignored — Finish acts on the decision pipeline, not this key.
  check(s, "domainModeling", bool, "domainModeling must be a boolean");
  check(s, "writingProfile", (v) => v === "clarity-baseline" || v === "strictest-available",
    'writingProfile must be "clarity-baseline" or "strictest-available"');
  if ("finished" in s) {
    need(isObj(s.finished), 'finished must be an object ({"doc","visual","glossary","adrs","pipeline","at"})');
    texts(s.finished, ["doc", "visual", "at", "glossary", "context"], "finished"); // context = pre-rename sessions
    check(s.finished, "adrs", (v) => Array.isArray(v) && v.every(str), "finished.adrs must be an array of strings");
    check(s.finished, "pipeline", (v) => isObj(v) && ["durable", "decisions", "written", "skipped"].every((k) => !(k in v) || count(v[k])),
      "finished.pipeline must be an object of whole numbers (durable, decisions, written, skipped)");
  }
  if ("agent" in s) {
    need(isObj(s.agent), "agent must be an object");
    check(s.agent, "status", (v) => v === "waiting" || v === "working", 'agent.status must be "waiting" or "working"');
    check(s.agent, "since", str, "agent.since must be an ISO time string");
    check(s.agent, "handled", count, "agent.handled must be a whole number (the seq of the last handled send)");
  }
  if ("terms" in s) {
    need(Array.isArray(s.terms), "terms must be an array");
    s.terms.forEach((t, i) => {
      need(isObj(t) && str(t.term), `terms[${i}] needs a string term`);
      const w = `term ${JSON.stringify(t.term)}`;
      check(t, "def", str, `${w}: def must be a string`);
      check(t, "avoid", strs, `${w}: avoid must be an array of strings`);
    });
  }
  need(Array.isArray(s.questions), "questions must be an array");
  const ids = new Set();
  s.questions.forEach((q, i) => {
    need(isObj(q) && str(q.id) && q.id !== "", `questions[${i}] needs a string id`);
    const w = q.id;
    need(!ids.has(w), `question id ${w} appears twice`); ids.add(w);
    need(Number.isFinite(q.round), `${w}.round must be a number`);
    need(str(q.title), `${w}.title must be a string`);
    need(STATUSES.includes(q.status), `${w}.status must be one of ${STATUSES.join("|")}`);
    need(isObj(q.rec), `${w}.rec must be an object ({"option","why"} or {"text","why"})`);
    texts(q.rec, ["option", "text", "why"], `${w}.rec`);
    check(q, "body", str, `${w}.body must be a string`);
    check(q, "deps", strs, `${w}.deps must be an array of question ids`);
    check(q, "options", (v) => Array.isArray(v) && v.every((x) => isObj(x) && str(x.k) && (!("text" in x) || str(x.text))),
      `${w}.options must be an array of {"k","text"} with string k and text`);
    if ("answer" in q) {
      need(isObj(q.answer) && ANSWER_KINDS.includes(q.answer.kind), `${w}.answer.kind must be one of ${ANSWER_KINDS.join("|")}`);
      texts(q.answer, ["option", "text"], `${w}.answer`);
    }
    if ("explore" in q) {
      const e = q.explore;
      need(isObj(e) && Array.isArray(e.rows), `${w}.explore must be {"at","rows":[…]}`);
      check(e, "at", str, `${w}.explore.at must be an ISO time string`);
      e.rows.forEach((r, i) => {
        const where = `${w}.explore.rows[${i}]`;
        need(isObj(r), `${where} must be {"option","pros":[…],"cons":[…]}`);
        check(r, "option", str, `${where}.option must be a string`);
        for (const k of ["pros", "cons"]) check(r, k, strs, `${where}.${k} must be an array of strings`);
      });
    }
    for (const k of ["durable", "updated"]) check(q, k, bool, `${w}.${k} must be true or false`);
    if ("thread" in q) messages(q.thread, `${w}.thread`);
  });
  if ("visual" in s) {
    const v = s.visual;
    need(isObj(v), "visual must be an object");
    check(v, "kind", (x) => x === "prototype" || x === "diagram", 'visual.kind must be "prototype" or "diagram"');
    check(v, "version", count, "visual.version must be a whole number");
    need("kind" in v && "version" in v, "visual needs kind and version; the first Visualize draw creates it (version 0)");
    check(v, "stale", bool, "visual.stale must be true or false");
    texts(v, ["note", "at"], "visual");
    check(v, "drawing", (x) => isObj(x) && (!("since" in x) || str(x.since)), 'visual.drawing must be {"since":"ISO","seq":N}');
    check(v, "queued", strs, "visual.queued must be an array of strings");
    if ("thread" in v) messages(v.thread, "visual.thread");
  }
}


function cmdPatch(o) {
  const session = mustSession(o);
  const file = path.join(session, "state.json");
  let text;
  if (o.file !== undefined) {
    if (o.file === true) die("--file needs a path");
    try { text = fs.readFileSync(path.resolve(o.file), "utf8"); } catch (e) { die(`cannot read the patch file ${o.file}: ${e.code || oneLine(e.message)}`); }
  } else {
    // tty.isatty, not process.stdin.isTTY: touching process.stdin creates a stream that makes fd 0
    // non-blocking, and the read below would then fail with EAGAIN if the patch has not arrived yet.
    if (tty.isatty(0)) die("no patch: pipe a JSON patch on stdin or pass --file <path>");
    try { text = fs.readFileSync(0, "utf8"); } catch (e) { die(`cannot read the patch from stdin: ${e.code || oneLine(e.message)}`); }
  }
  if (!text.trim()) die("empty patch: send a JSON object shaped like state.json");
  let p;
  try { p = JSON.parse(text); } catch (e) { die(`the patch is not valid JSON (state.json unchanged): ${oneLine(e.message)}`); }
  if (!fs.existsSync(file)) die(`no state.json in ${session}; \`new\` creates it`);
  let state;
  try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { die(`state.json in ${session} is not valid JSON, so it was not patched: ${oneLine(e.message)}`); }
  let next;
  try { next = applyPatch(state, p, new Date().toISOString()); validateState(next); } catch (e) {
    // Every failure owes the caller one line, never a stack trace: an error the merge never
    // expected (a patch nested deep enough to overflow clean, say) reports the same way.
    die(e instanceof PatchError ? `patch rejected (state.json unchanged): ${oneLine(e.message)}`
      : `could not apply the patch (state.json unchanged): ${oneLine(e.message)}`);
  }
  let bytes;
  try { bytes = writeJson(file, next); } catch (e) { die(`could not write state.json: ${e.code || oneLine(e.message)}`, 1); }
  // One short line, never the state itself: keeping the state out of the agent's context is the point.
  const qs = next.questions;
  print({ ok: true, questions: qs.length, open: qs.filter(isOpen).length, handled: Number(next.agent && next.agent.handled) || 0, bytes });
}


const o = parseArgs(process.argv.slice(2));
const cmds = { new: cmdNew, sessions: cmdSessions, pending: cmdPending, glossary: cmdGlossary, context: cmdGlossary, adr: cmdAdr, patch: cmdPatch };
// own keys only: `toString` and friends are inherited, not subcommands
(Object.hasOwn(cmds, o._[0] ?? "") ? cmds[o._[0]]
  : () => die("usage: server.mjs new|sessions|pending|glossary|adr|patch [--session DIR] ..."))(o);
