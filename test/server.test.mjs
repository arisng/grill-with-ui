// Tests for server.mjs: session creation, sessions, pending, glossary, adr, patch.
// The page server and the Send monitor moved to the grill-with-ui-canvas extension
// (com.github.copilot/extensions/grill-with-ui-canvas/), so its own test suite covers
// every route that used to be a `serve:` test here. `pending` still needs a real Send
// source to be meaningful, so it drives the extension's standalone harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname, sep as pathSep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SERVER = join(here, "..", "skills", "grill-with-ui", "server.mjs");
// The extension's server, booted without the SDK. Same HTTP surface the canvas shows.
const CANVAS = join(here, "..", "com.github.copilot", "extensions", "grill-with-ui-canvas", "standalone.mjs");
const home = mkdtempSync(join(tmpdir(), "grill-home-"));
const env = { ...process.env, GRILL_HOME: home };
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const run = (args, opts = {}) => execFileSync(process.execPath, [SERVER, ...args], { encoding: "utf8", env, ...opts }).trim();
const stampOf = (d = new Date()) => { const p = (n) => String(n).padStart(2, "0"); return `${String(d.getFullYear()).slice(-2)}${p(d.getMonth() + 1)}${p(d.getDate())}`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (url, body) => fetch(url + "send", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

function lineReader(stream) {
  const lines = []; const waiters = []; let buf = "";
  stream.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); waiters.splice(0).forEach((w) => w()); } });
  const nth = (n) => new Promise((res) => { const check = () => (lines.length >= n ? res(lines[n - 1]) : waiters.push(check)); check(); });
  return { lines, nth };
}
async function startServe(session, extra = []) {
  const child = spawn(process.execPath, [CANVAS, "--session", session, ...extra], { env, stdio: ["ignore", "pipe", "inherit"] });
  const out = lineReader(child.stdout);
  const ready = JSON.parse(await out.nth(1));
  const stop = () => new Promise((res) => { if (child.exitCode !== null) return res(); child.on("exit", res); child.kill(); });
  return { child, ready, out, stop };
}
const newSession = (cwd, topic = "Fonts") => JSON.parse(run(["new", "--topic", topic], { cwd }));

test("new: outside git the key comes from the cwd; state.json skeleton is written", () => {
  const cwd = tmp("grill-nogit-");
  const out = newSession(cwd);
  const real = realpathSync(cwd);
  assert.equal(out.project, real);
  // keyOf() folds every path separator (both `/` and `\`) into `-`, so this is the
  // same normalisation the server applies and works on POSIX and Windows alike.
  assert.equal(out.key, real.replace(/^[\\/]+/, "").replace(/[\\/:]+/g, "-"));
  assert.ok(out.session.startsWith(join(home, "sessions", out.key) + pathSep), out.session);
  const state = JSON.parse(readFileSync(join(out.session, "state.json"), "utf8"));
  assert.equal(state.topic, "Fonts");
  assert.deepEqual(state.questions, []);
  assert.equal(state.agent.status, "working");
  assert.match(state.created, /^\d{4}-\d{2}-\d{2}T/);
});

test("new: the default doc is .grill-with-ui/<yymmdd-slug>/design.md; explicit --doc wins; a same-day rerun reuses the folder", () => {
  const cwd = tmp("grill-defaultdoc-");
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const day = `${String(d.getFullYear()).slice(-2)}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  const out = newSession(cwd, "Auth & Sessions across tabs!");
  assert.equal(out.doc, `.grill-with-ui/${day}-auth-sessions-across-tabs/design.md`, "stamp prefixes the topic slug");
  assert.equal(stateOf(out.session).doc, out.doc, "state.doc carries the same default the CLI printed");
  const again = newSession(cwd, "Auth & Sessions across tabs!");
  assert.equal(again.doc, out.doc, "the same topic on the same day resolves to one folder");
  const explicit = JSON.parse(run(["new", "--topic", "Auth", "--doc", "docs/auth-design.md"], { cwd }));
  assert.equal(explicit.doc, "docs/auth-design.md");
  assert.equal(stateOf(explicit.session).doc, "docs/auth-design.md");
  const empty = JSON.parse(run(["new"], { cwd }));
  assert.equal(empty.doc, `.grill-with-ui/${day}-untitled/design.md`, "no topic still yields a usable folder");
  const blank = JSON.parse(run(["new", "--topic", "Blank doc flag", "--doc", ""], { cwd }));
  assert.equal(blank.doc, `.grill-with-ui/${day}-blank-doc-flag/design.md`, "an empty --doc is no doc: the default applies");
  const punctuated = JSON.parse(run(["new", "--topic", "  -- Payments?! "], { cwd }));
  assert.equal(punctuated.doc, `.grill-with-ui/${day}-payments/design.md`, "leading/trailing punctuation never reaches the folder name");
});

test("new: the stamp is fixed-width zero-padded yymmdd as the prefix, so stamped folders sort chronologically", () => {
  const cwd = tmp("grill-stamp-");
  const doc = JSON.parse(run(["new", "--topic", "Sort me"], { cwd })).doc;
  const m = doc.match(/^\.grill-with-ui\/(\d{6})-sort-me\/design\.md$/);
  assert.ok(m, `expected a six-digit stamp prefix in ${doc}`);
  assert.match(m[1], /^\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/, "yymmdd: two-digit year, zero-padded month and day");
  assert.deepEqual([`${m[1]}-topic`, "991231-topic", "000101-topic"].sort(),
    ["000101-topic", `${m[1]}-topic`, "991231-topic"],
    "the stamp leads the name, so plain name sort orders oldest folder first");
});

test("new: a git repo and one of its worktrees share one key; two sessions never collide", () => {
  const repo = tmp("grill-repo-");
  const git = (args, cwd) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe" });
  git(["init", "-q", "-b", "main"], repo);
  git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
  const wt = join(tmp("grill-wt-"), "wt");
  git(["worktree", "add", "-q", wt, "-b", "side"], repo);
  const a = newSession(repo), b = newSession(wt), c = newSession(repo);
  assert.equal(a.key, b.key);
  assert.equal(a.project, realpathSync(repo));
  assert.equal(b.project, realpathSync(repo));
  assert.notEqual(a.session, c.session);
});

test("glossary: parses GLOSSARY-MAP.md into bounded-context locations; no map means no contexts", () => {
  const cwd = tmp("grill-glocli-");
  const bare = newSession(cwd, "No map");
  assert.deepEqual(JSON.parse(run(["glossary", "--session", bare.session])), {
    map: false, rootGlossary: false,
    fallback: `.grill-with-ui/${stampOf()}-no-map/GLOSSARY.md`,
    fallbackAdr: "docs/adr", contexts: [],
  }, "no map: the standing conventions and nothing to match against");

  // A map shaped like the real one: an entry whose file does not exist yet, a duplicate,
  // a relationship line linking a non-glossary file, and one context already on .docs/adr.
  writeFileSync(join(bare.project, "GLOSSARY-MAP.md"), [
    "# Context Map", "", "## Contexts", "",
    "- [Billing](./src/Modules/Billing/GLOSSARY.md) — money things",
    "- [Billing](./src/Modules/Billing/GLOSSARY.md) — listed twice",
    "- [Planning](./.docs/reference/planning/GLOSSARY.md) — milestone terms",
    "", "## Relationships", "",
    "- **Billing → Planning**: owns ([notes](./README.md))", "",
  ].join("\n"));
  mkdirSync(join(bare.project, "src", "Modules", "Billing", ".docs", "adr"), { recursive: true });
  writeFileSync(join(bare.project, "GLOSSARY.md"), "# Root\n");
  const mapped = JSON.parse(run(["glossary", "--session", bare.session]));
  assert.equal(mapped.map, true, "the map is detected");
  assert.equal(mapped.rootGlossary, true);
  assert.deepEqual(mapped.contexts, [
    { name: "Billing", path: "src/Modules/Billing/GLOSSARY.md", folder: "src/Modules/Billing", adr: "src/Modules/Billing/.docs/adr" },
    { name: "Planning", path: ".docs/reference/planning/GLOSSARY.md", folder: ".docs/reference/planning", adr: ".docs/reference/planning/docs/adr" },
  ], "each map entry becomes a location: the existing .docs/adr wins, no adr folder means docs/adr, and neither a duplicate nor the README link becomes a context");
  assert.equal(mapped.fallbackAdr, "docs/adr", "root has neither → docs/adr");

  mkdirSync(join(bare.project, "src", "Modules", "Billing", "docs", "adr"), { recursive: true });
  const both = JSON.parse(run(["glossary", "--session", bare.session]));
  assert.equal(both.contexts[0].adr, "src/Modules/Billing/docs/adr", "docs/adr wins the tie when both exist");
  mkdirSync(join(bare.project, ".docs", "adr"), { recursive: true });
  assert.equal(JSON.parse(run(["glossary", "--session", bare.session])).fallbackAdr, ".docs/adr",
    "a root with only .docs/adr points the no-context case there");
});

test("glossary: a pre-rename CONTEXT-MAP.md still parses, through the legacy context alias", () => {
  const cwd = tmp("grill-ctxmaplegacy-");
  const legacy = newSession(cwd, "Legacy map");
  writeFileSync(join(legacy.project, "CONTEXT-MAP.md"), [
    "# Context Map", "", "## Contexts", "",
    "- [Billing](./src/Modules/Billing/CONTEXT.md) — money things",
    "",
  ].join("\n"));
  writeFileSync(join(legacy.project, "CONTEXT.md"), "# Root legacy\n");
  const out = JSON.parse(run(["context", "--session", legacy.session])); // legacy alias command
  assert.equal(out.map, true, "a legacy CONTEXT-MAP.md still parses");
  assert.equal(out.rootGlossary, true, "a root CONTEXT.md still counts as a root glossary");
  assert.deepEqual(out.contexts, [
    { name: "Billing", path: "src/Modules/Billing/CONTEXT.md", folder: "src/Modules/Billing", adr: "src/Modules/Billing/docs/adr" },
  ], "legacy CONTEXT.md links still become locations, for repos that have not migrated yet");
  assert.ok(out.fallback.endsWith("GLOSSARY.md"), "but every new file the fallback points at uses the new name");
});

// ---- adr: the server scaffolds the file, the agent fills it ----
const ADR_SECTIONS = ["## Context and Problem Statement", "## Decision Drivers", "## Considered Options",
  "## Decision Outcome", "### Confirmation", "## More Information", "## Consequences"];

test("adr: scaffolds the template with the number, the status and the date; the agent fills the sections", () => {
  const { session, project } = newSession(tmp("grill-adr-"), "Storage layout");
  const out = JSON.parse(run(["adr", "--session", session, "--folder", "docs/adr", "--title", "Store blobs on the filesystem"]));
  assert.equal(out.path, "docs/adr/0001-store-blobs-on-the-filesystem.md", "the path is project-relative");
  assert.equal(out.number, 1, "the first ADR in the folder is 0001");
  assert.equal(out.title, "Store blobs on the filesystem");
  const text = readFileSync(join(project, "docs", "adr", "0001-store-blobs-on-the-filesystem.md"), "utf8");
  assert.match(text, /^# 0001: Store blobs on the filesystem$/m, "the heading carries the number and the title");
  assert.match(text, /^\* \*\*Status:\*\* Accepted$/m, "Accepted by default");
  assert.match(text, /^\* \*\*Date:\*\* \d{4}-\d{2}-\d{2}$/m, "the date is written as YYYY-MM-DD");
  assert.match(text, /^\* \*\*Authors:\*\* \S/m, "the author is filled in, never left as a placeholder");
  for (const h of ADR_SECTIONS) assert.ok(text.includes(h), `the scaffold carries ${h}`);
  assert.ok(!text.includes("NNNN:"), "the number placeholder is gone from the heading");
  assert.ok(!text.includes("YYYY-MM-DD"), "the date placeholder is gone");
  const second = JSON.parse(run(["adr", "--session", session, "--folder", "docs/adr", "--title", "Second choice"]));
  assert.equal(second.number, 2, "the next scaffold claims the next free number");
  assert.equal(second.path, "docs/adr/0002-second-choice.md");
});

test("adr: an existing ADR is never overwritten; the number after the highest is claimed", () => {
  const { session, project } = newSession(tmp("grill-adr-num-"), "Numbering");
  const dir = join(project, "docs", "adr");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "0003-taken.md"), "# 0003: taken\n");
  const out = JSON.parse(run(["adr", "--session", session, "--folder", "docs/adr", "--title", "After the gap"]));
  assert.equal(out.number, 4, "the number after the highest existing one is used");
  assert.equal(readFileSync(join(dir, "0003-taken.md"), "utf8"), "# 0003: taken\n", "the taken file is untouched");
});

test("adr: the date is the local day of the grill's start, and the author is git's user.name", () => {
  const { session, project } = newSession(tmp("grill-adr-meta-"), "Metadata");
  // Near a day boundary in UTC, so a naive slice of the timestamp would land on the wrong day.
  const st = stateOf(session);
  st.created = "2026-03-01T02:00:00.000Z";
  writeFileSync(join(session, "state.json"), JSON.stringify(st));
  const when = new Date(st.created);
  const local = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`;
  const cfg = join(tmp("grill-gitcfg-"), "gitconfig");
  writeFileSync(cfg, "[user]\n\tname = Ada Lovelace\n");
  const out = JSON.parse(run(["adr", "--session", session, "--folder", "docs/adr", "--title", "Dated"],
    { env: { ...env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_SYSTEM: cfg, GIT_CONFIG_NOSYSTEM: "1" } }));
  const text = readFileSync(join(project, out.path), "utf8");
  assert.match(text, new RegExp(`^\\* \\*\\*Date:\\*\\* ${local}$`, "m"), "the date is the local day of state.created");
  assert.match(text, /^\* \*\*Authors:\*\* Ada Lovelace$/m, "the author is git's user.name in the project");
});

test("adr: with no git identity the author falls back to grill-with-ui", () => {
  const { session, project } = newSession(tmp("grill-adr-noauthor-"), "No author");
  const cfg = join(tmp("grill-gitcfg-"), "gitconfig");
  writeFileSync(cfg, "");
  const out = JSON.parse(run(["adr", "--session", session, "--folder", "docs/adr", "--title", "Anonymous"],
    { env: { ...env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_SYSTEM: cfg, GIT_CONFIG_NOSYSTEM: "1" } }));
  const text = readFileSync(join(project, out.path), "utf8");
  assert.match(text, /^\* \*\*Authors:\*\* grill-with-ui$/m, "an unset identity falls back to the tool's name");
});

test("adr: a folder outside the project is refused with one line, and nothing is written", () => {
  const { session } = newSession(tmp("grill-adr-out-"), "Outside");
  const outside = tmp("grill-adr-outside-");
  const res = spawnSync(process.execPath, [SERVER, "adr", "--session", session, "--folder", join(outside, "adr"), "--title", "Nope"], { encoding: "utf8", env });
  assert.notEqual(res.status, 0, "the command fails");
  assert.equal(res.stderr.trim().split("\n").length, 1, "one stderr line, never a stack trace");
  assert.match(res.stderr, /outside the project/, "the message names the reason");
  assert.equal(readdirSync(outside).length, 0, "nothing was written outside the project");
  assert.equal(res.stdout.trim(), "", "a failure prints nothing on stdout");
});

test("adr: a bad status is refused, and a Proposed record is written when it is asked for", () => {
  const { session, project } = newSession(tmp("grill-adr-status-"), "Status");
  const bad = spawnSync(process.execPath, [SERVER, "adr", "--session", session, "--folder", "docs/adr", "--title", "Nope", "--status", "Rejected"], { encoding: "utf8", env });
  assert.notEqual(bad.status, 0, "Rejected is not a status a grill writes");
  assert.match(bad.stderr, /--status must be Accepted or Proposed/, "the message names the allowed values");
  const out = JSON.parse(run(["adr", "--session", session, "--folder", "docs/adr", "--title", "Proposed one", "--status", "Proposed"]));
  assert.match(readFileSync(join(project, out.path), "utf8"), /^\* \*\*Status:\*\* Proposed$/m, "the status is written as asked");
});

test("the ADR template carries every section, and domain-brief.md names the file", () => {
  const tpl = readFileSync(join(here, "..", "skills", "grill-with-ui", "adr-template.md"), "utf8");
  for (const h of [...ADR_SECTIONS, "* **Status:**", "* **Date:**", "* **Authors:**", "* **Good:**", "* **Bad:**", "* **Risks:**"])
    assert.ok(tpl.includes(h), `adr-template.md must carry ${h}`);
  assert.ok(readFileSync(join(here, "..", "skills", "grill-with-ui", "domain-brief.md"), "utf8").includes("adr-template.md"),
    "domain-brief.md must name the template the agent copies");
});

test("sessions: lists this project's sessions newest first, unfinished by default, --all includes finished", async () => {
  const cwd = tmp("grill-ls-");
  const a = newSession(cwd, "First topic");
  await sleep(20);
  const b = newSession(cwd, "Second topic");
  await sleep(20);
  const c = newSession(cwd, "Finished topic");
  const stateOf = (dir) => JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  const write = (dir, st) => writeFileSync(join(dir, "state.json"), JSON.stringify(st));
  const sb = stateOf(b.session);
  sb.agent = { status: "waiting", since: "x", handled: 2 };
  sb.questions = [
    { id: "q1", round: 1, status: "answered" }, { id: "q2", round: 1, status: "open" },
    { id: "q3", round: 2, status: "deferred" }, { id: "q4", round: 2, status: "reopened" },
  ];
  write(b.session, sb);
  writeFileSync(join(b.session, "events.jsonl"), '{"seq":1}\n{"seq":2}\n{"seq":3}\n');
  const sc = stateOf(c.session); sc.finished = { doc: "docs/x.md", at: "y" }; write(c.session, sc);

  const lines = run(["sessions"], { cwd }).split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.session), [b.session, a.session]);
  assert.deepEqual(lines[0], { session: b.session, id: b.id, topic: "Second topic", intent: "", doc: b.doc, created: sb.created, finished: null, open: 2, answered: 1, handled: 2, lastSeq: 3 });
  assert.deepEqual(lines[1], { session: a.session, id: a.id, topic: "First topic", intent: "", doc: a.doc, created: stateOf(a.session).created, finished: null, open: 0, answered: 0, handled: 0, lastSeq: 0 });
  const all = run(["sessions", "--all"], { cwd }).split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(all.map((l) => l.session), [c.session, b.session, a.session]);
  assert.deepEqual(all[0].finished, { doc: "docs/x.md", at: "y" });
  assert.equal(run(["sessions"], { cwd: tmp("grill-empty-") }), "");
});

test("new --intent is stored and listed; patch replaces it whole; non-string intent is rejected", () => {
  const cwd = tmp("grill-intent-");
  const out = JSON.parse(run(["new", "--topic", "Auth", "--intent", "Decide how sessions remember a user across tabs", "--doc", "docs/auth-design.md"], { cwd }));
  assert.equal(out.intent, "Decide how sessions remember a user across tabs");
  const st = JSON.parse(readFileSync(join(out.session, "state.json"), "utf8"));
  assert.equal(st.intent, "Decide how sessions remember a user across tabs");
  const lines = run(["sessions"], { cwd }).split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].intent, "Decide how sessions remember a user across tabs");
  assert.equal(lines[0].doc, "docs/auth-design.md");

  const session = seeded({ questions: [qn("q1", 1)] });
  applied(session, { intent: "A clearer why for this grill" });
  assert.equal(stateOf(session).intent, "A clearer why for this grill");
  applied(session, { intent: null });
  assert.ok(!("intent" in stateOf(session)));
  rejected(session, { intent: 12 }, /intent/);
});

test("pending: prints the events past agent.handled, nothing when caught up", async (t) => {
  const { session } = newSession(tmp("grill-pd-"));
  const s = await startServe(session); t.after(s.stop);
  for (const k of ["A", "B", "C"]) await post(s.ready.url, { actions: [{ q: "q1", type: "answer", kind: "option", option: k }] });
  await s.out.nth(4);
  const st = JSON.parse(readFileSync(join(session, "state.json"), "utf8"));
  st.agent.handled = 1; writeFileSync(join(session, "state.json"), JSON.stringify(st));
  const out = run(["pending", "--session", session]).split("\n");
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((l) => JSON.parse(l).seq), [2, 3]);
  assert.equal(out[0], s.out.lines[2], "prints the exact stored lines");
  st.agent.handled = 3; writeFileSync(join(session, "state.json"), JSON.stringify(st));
  assert.equal(run(["pending", "--session", session]), "");
  delete st.agent.handled; writeFileSync(join(session, "state.json"), JSON.stringify(st));
  assert.equal(run(["pending", "--session", session]).split("\n").length, 3, "no handled means everything is pending");
});

// ---- patch: the agent's only way to write state.json ----
const T0 = "2026-09-01T10:00:00.000Z";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const stateOf = (session) => JSON.parse(readFileSync(join(session, "state.json"), "utf8"));
const rawState = (session) => readFileSync(join(session, "state.json"), "utf8");
const leftovers = (session) => readdirSync(session).filter((f) => !["state.json", "events.jsonl", "server.json"].includes(f));
const qn = (id, round, extra = {}) => ({
  id, round, deps: [], title: `Title ${id}`, body: `Body ${id}`,
  options: [{ k: "A", text: "Alpha" }, { k: "B", text: "Beta" }], rec: { option: "A", why: "Alpha is simpler." },
  status: "open", durable: false, updated: false, thread: [], ...extra,
});
function seeded(fields = {}) {
  const { session } = newSession(tmp("grill-pt-"), "Patch topic");
  const st = { ...stateOf(session), agent: { status: "waiting", since: T0, handled: 0 }, ...fields };
  writeFileSync(join(session, "state.json"), JSON.stringify(st, null, 2));
  return session;
}
function patch(session, body, extra = []) {
  const input = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const r = spawnSync(process.execPath, [SERVER, "patch", "--session", session, ...extra], { env, input, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function applied(session, body, extra) {
  const r = patch(session, body, extra);
  assert.equal(r.code, 0, `patch failed: ${r.err}`);
  assert.equal(r.err, "");
  return r;
}
// A time the server stamped: ISO, and taken while the patch between t1 and t2 ran.
function stampedBetween(at, t1, t2, what) {
  assert.match(String(at), ISO, `${what} is an ISO time`);
  const t = Date.parse(at);
  assert.ok(t >= t1 - 1000 && t <= t2 + 1000, `${what} (${at}) was stamped by this patch`);
}
function rejected(session, body, pattern, extra) {
  const before = rawState(session);
  const r = patch(session, body, extra);
  assert.notEqual(r.code, 0, `expected a rejection for ${typeof body === "string" ? body : JSON.stringify(body)}`);
  assert.equal(r.out, "", "nothing on stdout when rejected");
  assert.match(r.err, /^grill: [^\n]+\n$/, "exactly one line on stderr");
  if (pattern) assert.match(r.err, pattern);
  assert.equal(rawState(session), before, "state.json untouched");
  assert.deepEqual(leftovers(session), [], "no temp file left behind");
  return r;
}

test("patch: agent and visual merge one level; other top-level keys are replaced whole; stdout is one short line", () => {
  const session = seeded({
    note: "old note", doc: "docs/a-design.md",
    agent: { status: "working", since: T0, handled: 3 },
    questions: [qn("q1", 1), qn("q2", 1, { status: "answered", answer: { kind: "accept" } })],
    visual: { kind: "prototype", version: 2, at: T0, note: "v2: first", stale: true, drawing: { since: T0, seq: 3 }, thread: [{ who: "user", text: "bigger", at: T0 }] },
  });
  const r = applied(session, {
    agent: { handled: 4 },
    visual: { stale: false, note: "v3: bigger", drawing: { since: "2026-09-01T11:00:00.000Z", seq: 4 } },
    note: "new note", doc: "docs/b-design.md", finished: { doc: "docs/b-design.md", visual: "docs/b-visual.html", at: T0 },
  });
  const st = stateOf(session);
  assert.deepEqual(st.agent, { status: "working", since: T0, handled: 4 });
  assert.deepEqual(st.visual, { kind: "prototype", version: 2, at: T0, note: "v3: bigger", stale: false, drawing: { since: "2026-09-01T11:00:00.000Z", seq: 4 }, thread: [{ who: "user", text: "bigger", at: T0 }] });
  assert.equal(st.note, "new note");
  assert.equal(st.doc, "docs/b-design.md");
  assert.equal(st.topic, "Patch topic", "untouched keys stay");
  assert.equal(st.questions.length, 2);

  assert.match(r.out, /^[^\n]+\n$/, "exactly one line on stdout");
  assert.ok(r.out.length < 120, `short: ${r.out}`);
  assert.deepEqual(JSON.parse(r.out), { ok: true, questions: 2, open: 1, handled: 4, bytes: statSync(join(session, "state.json")).size });
  for (const leak of ["Patch topic", "Title q1", "bigger", "new note"]) assert.ok(!r.out.includes(leak), `stdout never echoes the state (${leak})`);
  assert.deepEqual(leftovers(session), [], "no temp file left behind");

  applied(session, { finished: { doc: "docs/c-design.md", at: T0 } });
  assert.deepEqual(stateOf(session).finished, { doc: "docs/c-design.md", at: T0 }, "finished is replaced whole, not merged");
});

test("patch: questions merge one level by id; each given field replaces that field whole", () => {
  const explore = { at: T0, rows: [{ option: "A", pros: ["p"], cons: ["c"] }] };
  const session = seeded({
    questions: [
      qn("q1", 1, { updated: true, explore, thread: [{ who: "user", text: "hm", at: T0 }, { who: "agent", text: "ok", at: T0 }] }),
      qn("q2", 1),
    ],
  });
  const before = stateOf(session);
  applied(session, { questions: [{ id: "q1", status: "answered", answer: { kind: "option", option: "B" }, rec: { option: "B" }, updated: false, options: [{ k: "A", text: "Alpha" }, { k: "B", text: "Beta" }, { k: "C", text: "Gamma" }] }] });
  const st = stateOf(session);
  assert.deepEqual(st.questions.map((q) => q.id), ["q1", "q2"], "order kept, nothing appended");
  const q1 = st.questions[0];
  assert.deepEqual(q1.rec, { option: "B" }, "rec replaced whole, not deep-merged");
  assert.deepEqual(q1.answer, { kind: "option", option: "B" });
  assert.equal(q1.status, "answered");
  assert.equal(q1.updated, false);
  assert.equal(q1.options.length, 3);
  assert.equal(q1.title, "Title q1");
  assert.equal(q1.body, "Body q1");
  assert.deepEqual(q1.explore, explore);
  assert.deepEqual(q1.thread, before.questions[0].thread, "thread untouched when the patch has none");
  assert.deepEqual(st.questions[1], before.questions[1], "other questions untouched");
});

test("patch: a new id with a title is appended with defaults; an unknown id without a title is rejected, state untouched", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  applied(session, { questions: [
    { id: "q2", round: 2, deps: ["q1"], title: "Second", body: "B2", options: [{ k: "A", text: "Yes" }], rec: { option: "A", why: "w" }, durable: true },
    { id: "q3", round: 2, title: "Free text", body: "B3", rec: { text: "Something", why: "w" } },
  ] });
  const st = stateOf(session);
  assert.deepEqual(st.questions.map((q) => q.id), ["q1", "q2", "q3"]);
  assert.deepEqual(st.questions[1], { id: "q2", round: 2, deps: ["q1"], title: "Second", body: "B2", options: [{ k: "A", text: "Yes" }], rec: { option: "A", why: "w" }, durable: true, status: "open", thread: [], updated: false });
  assert.deepEqual(st.questions[2], { id: "q3", round: 2, title: "Free text", body: "B3", rec: { text: "Something", why: "w" }, status: "open", deps: [], options: [], thread: [], durable: false, updated: false });

  rejected(session, { agent: { handled: 1 }, questions: [{ id: "Q1", status: "answered", answer: { kind: "accept" } }] }, /Q1/);
  rejected(session, { questions: [{ id: "q9", round: 3, title: "No rec" }] }, /q9.*rec/);
  rejected(session, { questions: [{ id: "q9", title: "No round", rec: { option: "A" } }] }, /q9.*round/);
  rejected(session, { questions: [{ status: "open" }] }, /id/);
});

test("patch: thread and visual.queued append; appended messages without at get the current time", () => {
  const m = (who, text, at = T0) => ({ who, text, at });
  const session = seeded({
    questions: [qn("q1", 1, { thread: [m("user", "first")] })],
    visual: { kind: "diagram", version: 1, at: T0, thread: [m("agent", "v1 drawn")], drawing: { since: T0, seq: 1 }, queued: ["feedback: bigger"] },
  });
  const t1 = Date.now();
  applied(session, {
    questions: [{ id: "q1", thread: [m("user", "why?", "2026-09-01T10:05:00.000Z"), { who: "agent", text: "because" }] },
      { id: "q2", round: 2, title: "New", rec: { text: "t", why: "w" }, thread: [{ who: "agent", text: "context" }] }],
    visual: { thread: [{ who: "user", text: "smaller" }], queued: ["feedback: smaller"] },
  });
  const t2 = Date.now();
  const st = stateOf(session);
  const within = (at) => { assert.match(at, ISO); const t = Date.parse(at); assert.ok(t >= t1 - 1000 && t <= t2 + 1000, at); };
  const th = st.questions[0].thread;
  assert.deepEqual(th.slice(0, 2), [m("user", "first"), m("user", "why?", "2026-09-01T10:05:00.000Z")], "existing kept, given at kept");
  assert.equal(th.length, 3);
  assert.equal(th[2].text, "because"); within(th[2].at);
  within(st.questions[1].thread[0].at);
  assert.deepEqual(st.visual.thread[0], m("agent", "v1 drawn"));
  assert.equal(st.visual.thread[1].text, "smaller"); within(st.visual.thread[1].at);
  assert.deepEqual(st.visual.queued, ["feedback: bigger", "feedback: smaller"]);
  assert.deepEqual(st.visual.drawing, { since: T0, seq: 1 }, "the rest of visual is kept");
  rejected(session, { questions: [{ id: "q1", thread: { who: "user", text: "not a list" } }] }, /thread/);
  rejected(session, { visual: { queued: "not a list" } }, /queued/);
});

test("patch: the server stamps the times the agent leaves out; an explicit time in the patch always wins", () => {
  const rows = [{ option: "A", pros: ["p"], cons: ["c"] }];
  const session = seeded({
    agent: { status: "working", since: T0, handled: 2 },
    questions: [qn("q1", 1), qn("q2", 1)],
    visual: { kind: "prototype", version: 1, at: T0, note: "v1", stale: false, thread: [], drawing: { since: T0, seq: 2 } },
  });

  // Left out: agent.since (status given), explore.at (known and new question), a bumped
  // visual's at, the next draw's drawing.since, finished.at.
  let t1 = Date.now();
  applied(session, {
    agent: { status: "waiting", handled: 3 },
    questions: [
      { id: "q1", explore: { rows } },
      { id: "q3", round: 2, title: "New", rec: { text: "t", why: "w" }, explore: { rows } },
    ],
    visual: { version: 2, note: "v2: bigger", drawing: { seq: 3 } },
    finished: { doc: "docs/x-design.md" },
  });
  let t2 = Date.now();
  let st = stateOf(session);
  stampedBetween(st.agent.since, t1, t2, "agent.since");
  assert.equal(st.agent.status, "waiting");
  assert.equal(st.agent.handled, 3);
  stampedBetween(st.questions[0].explore.at, t1, t2, "q1.explore.at");
  assert.deepEqual(st.questions[0].explore.rows, rows);
  stampedBetween(st.questions[2].explore.at, t1, t2, "q3.explore.at (new question)");
  stampedBetween(st.visual.at, t1, t2, "visual.at on a version bump");
  assert.equal(st.visual.version, 2);
  stampedBetween(st.visual.drawing.since, t1, t2, "visual.drawing.since");
  assert.equal(st.visual.drawing.seq, 3);
  stampedBetween(st.finished.at, t1, t2, "finished.at");
  assert.equal(st.finished.doc, "docs/x-design.md");

  // Given: every explicit time is kept as written.
  const at = (m) => `2026-09-01T12:0${m}:00.000Z`;
  applied(session, {
    agent: { status: "working", since: at(1) },
    questions: [{ id: "q2", explore: { at: at(2), rows } }],
    visual: { version: 3, at: at(3), drawing: { since: at(4), seq: 4 } },
    finished: { doc: "docs/x-design.md", visual: "docs/x-visual.html", at: at(5) },
  });
  st = stateOf(session);
  assert.equal(st.agent.since, at(1));
  assert.equal(st.questions[1].explore.at, at(2));
  assert.equal(st.visual.at, at(3));
  assert.equal(st.visual.drawing.since, at(4));
  assert.equal(st.finished.at, at(5));

  // Not asked for: no status, an unchanged version, no drawing, no explore → nothing restamped.
  const before = stateOf(session);
  applied(session, { agent: { handled: 5 }, visual: { version: 3, stale: true }, questions: [{ id: "q2", status: "deferred" }] });
  st = stateOf(session);
  assert.equal(st.agent.since, before.agent.since, "agent.since kept when the patch gives no status");
  assert.equal(st.visual.at, before.visual.at, "visual.at kept when the version does not change");
  assert.deepEqual(st.visual.drawing, before.visual.drawing, "drawing untouched");
  assert.deepEqual(st.questions[1].explore, before.questions[1].explore, "explore untouched");
  assert.deepEqual(st.finished, before.finished, "finished untouched");

  // finished is still replaced whole: re-given without at, it is stamped anew.
  t1 = Date.now();
  applied(session, { finished: { doc: "docs/x-design.md", visual: "docs/x-visual.html" } });
  t2 = Date.now();
  stampedBetween(stateOf(session).finished.at, t1, t2, "finished.at when finished is re-given");
});

test("patch: null deletes a key at any level", () => {
  const session = seeded({
    note: "every branch settled",
    questions: [qn("q1", 1, { status: "answered", answer: { kind: "accept" } }), qn("q2", 1)],
    visual: { kind: "prototype", version: 3, at: T0, note: "v3", stale: false, drawing: { since: T0, seq: 5 }, queued: ["a"], thread: [] },
  });
  applied(session, { note: null, questions: [{ id: "q1", status: "reopened", answer: null }], visual: { drawing: null, queued: null } });
  let st = stateOf(session);
  assert.ok(!("note" in st));
  assert.ok(!("answer" in st.questions[0]));
  assert.equal(st.questions[0].status, "reopened");
  assert.deepEqual(st.visual, { kind: "prototype", version: 3, at: T0, note: "v3", stale: false, thread: [] });
  applied(session, { visual: null, note: "The draw failed; click Visualize to try again." });
  st = stateOf(session);
  assert.ok(!("visual" in st));
  assert.equal(st.note, "The draw failed; click Visualize to try again.");
});

test("patch: domainModeling: true is accepted whole, domainModeling: null deletes it, a non-boolean domainModeling is rejected", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  applied(session, { domainModeling: true });
  assert.equal(stateOf(session).domainModeling, true);
  applied(session, { domainModeling: null });
  assert.ok(!("domainModeling" in stateOf(session)), "null deletes domainModeling");
  rejected(session, { domainModeling: "yes" }, /domainModeling must be a boolean/);
});

test("patch: writingProfile accepts supported values, defaults by omission, and rejects invalid values without changing state", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  assert.ok(!("writingProfile" in stateOf(session)), "new sessions default to the clarity baseline by omission");
  applied(session, { writingProfile: "strictest-available" });
  assert.equal(stateOf(session).writingProfile, "strictest-available");
  applied(session, { writingProfile: "clarity-baseline" });
  assert.equal(stateOf(session).writingProfile, "clarity-baseline");
  applied(session, { writingProfile: null });
  assert.ok(!("writingProfile" in stateOf(session)), "null restores the baseline default by deleting the profile");
  rejected(session, { writingProfile: "full-compliance" }, /writingProfile must be/);
  rejected(session, { writingProfile: true }, /writingProfile must be/);
});

test("patch: finished.glossary and finished.adrs read back; the legacy finished.context still applies", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  applied(session, { finished: { doc: "docs/design.md", glossary: "GLOSSARY.md", adrs: ["docs/adr/0001-a.md"] } });
  const fin = stateOf(session).finished;
  assert.equal(fin.doc, "docs/design.md");
  assert.equal(fin.glossary, "GLOSSARY.md");
  assert.deepEqual(fin.adrs, ["docs/adr/0001-a.md"]);
  rejected(session, { finished: { adrs: "docs/adr" } }, /finished\.adrs/);
  rejected(session, { finished: { adrs: ["docs/adr/0001-a.md", 2] } }, /finished\.adrs/);
  applied(session, { finished: { doc: "docs/design.md", context: "CONTEXT.md" } }); // finished is replaced whole
  assert.equal(stateOf(session).finished.context, "CONTEXT.md", "a pre-rename session finishing still validates");
});

test("patch: finished.pipeline records the decision arithmetic; only whole numbers are accepted", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  applied(session, { finished: { doc: "docs/design.md", pipeline: { durable: 6, decisions: 2, written: 1, skipped: 1 } } });
  assert.deepEqual(stateOf(session).finished.pipeline, { durable: 6, decisions: 2, written: 1, skipped: 1 });
  applied(session, { finished: { doc: "docs/design.md", pipeline: {} } }); // every key is optional
  assert.deepEqual(stateOf(session).finished.pipeline, {});
  applied(session, { finished: { doc: "docs/design.md", pipeline: { written: 0 } } });
  rejected(session, { finished: { pipeline: 3 } }, /finished\.pipeline/);
  rejected(session, { finished: { pipeline: { skipped: -1 } } }, /finished\.pipeline/);
  rejected(session, { finished: { pipeline: { skipped: "1" } } }, /finished\.pipeline/);
  rejected(session, { finished: { pipeline: { skipped: 1.5 } } }, /finished\.pipeline/);
});

test("patch: terms are keyed by term; a known term is replaced whole, a new one appended", () => {
  const session = seeded({ terms: [{ term: "round", def: "One turn of questions.", avoid: ["batch"] }, { term: "send", def: "One press.", avoid: [] }] });
  applied(session, { terms: [{ term: "round", def: "The frontier of one turn." }, { term: "frontier", def: "Askable now.", avoid: ["queue"] }] });
  assert.deepEqual(stateOf(session).terms, [
    { term: "round", def: "The frontier of one turn." },
    { term: "send", def: "One press.", avoid: [] },
    { term: "frontier", def: "Askable now.", avoid: ["queue"] },
  ]);
  rejected(session, { terms: [{ def: "no term" }] }, /term/);
});

test("patch: terms given as an object keyed by term land the same way, and null deletes one", () => {
  // SKILL.md describes terms as keyed by term, which reads as an object; accepting
  // both shapes is what stops a correct patch from being rejected (2026-12-09).
  const session = seeded({ terms: [{ term: "round", def: "One turn.", avoid: [] }, { term: "send", def: "One press.", avoid: [] }] });
  applied(session, { terms: { round: { def: "The frontier of one turn." }, frontier: { def: "Askable now.", avoid: ["queue"] } } });
  assert.deepEqual(stateOf(session).terms, [
    { term: "round", def: "The frontier of one turn." },
    { term: "send", def: "One press.", avoid: [] },
    { term: "frontier", def: "Askable now.", avoid: ["queue"] },
  ]);
  applied(session, { terms: { send: null } });
  assert.deepEqual(stateOf(session).terms.map((t) => t.term), ["round", "frontier"]);
  rejected(session, { terms: { round: { def: ["not a string"] } } }, /round.*def/);
  rejected(session, { terms: 3 }, /terms/);
  rejected(session, { terms: [null] }, /term/);
});

test("patch: invalid JSON, a failed validation, a bad shape, or a missing state.json exits non-zero with one stderr line and leaves state.json untouched", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  rejected(session, "{ nope", /JSON/);
  rejected(session, "", /empty/);
  rejected(session, "[1,2]", /object/);
  rejected(session, '"just a string"', /object/);
  rejected(session, { agent: { status: "sleeping" } }, /agent\.status/);
  rejected(session, { agent: { handled: -1 } }, /agent\.handled/);
  rejected(session, { agent: "waiting" }, /agent/);
  rejected(session, { questions: null }, /questions/);
  rejected(session, { questions: { id: "q1" } }, /questions/);
  rejected(session, { questions: [{ id: "q1", status: "done" }] }, /q1.*status/);
  rejected(session, { questions: [{ id: "q1", answer: { kind: "maybe" } }] }, /q1.*answer/);
  rejected(session, { questions: [{ id: "q1", thread: [{ who: "bot", text: "hi" }] }] }, /q1.*thread/);
  rejected(session, { visual: { kind: "painting" } }, /visual\.kind/);
  rejected(session, { visual: { stale: true } }, /visual needs kind and version/);
  rejected(session, { terms: "round" }, /terms/);
  rejected(session, '{"questions":null,"__proto__":{"questions":[]}}', /__proto__.*the patch/);
  rejected(session, '{"agent":{"status":null,"__proto__":{"status":"waiting"}}}', /__proto__.*agent/);
  rejected(session, '{"questions":[{"id":"q1","status":null,"__proto__":{"status":"open"}}]}', /__proto__.*q1/);
  rejected(session, '{"questions":[{"id":"q9","round":2,"title":"t","rec":{"why":"w"},"__proto__":{"status":"answered"}}]}', /__proto__.*q9/);

  const empty = tmp("grill-nostate-");
  const r = patch(empty, { note: "x" });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /^grill: [^\n]*state\.json[^\n]*\n$/);
  assert.deepEqual(readdirSync(empty), [], "nothing created");
});

test("patch: an error the merge never expected keeps the contract — one grill: line, exit 2, state.json untouched", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  // Deep nesting overflows the stack in the recursive clean, which is a RangeError, not a
  // PatchError (3000 levels is already enough here; 20000 is far past it and still runs in ms).
  const deep = `{"extra":${"[".repeat(20000)}${"]".repeat(20000)}}`;
  const r = rejected(session, deep, /could not apply the patch \(state\.json unchanged\)/);
  assert.equal(r.code, 2, "the same exit code as every other rejection");
});

test("patch: every field the page renders must have the shape the render reads, or the patch is rejected", () => {
  const session = seeded({
    terms: [{ term: "round", def: "One turn of questions.", avoid: ["batch"] }],
    questions: [qn("q1", 1, { explore: { at: T0, rows: [{ option: "A", pros: ["p"], cons: ["c"] }] } })],
    visual: { kind: "prototype", version: 1, at: T0, note: "v1", stale: false, thread: [] },
  });
  // The page renders each term as esc(t.def) and t.avoid.map(esc): a string avoid has a
  // length but no map, and freezes the page.
  rejected(session, { terms: [{ term: "round", def: "d", avoid: "batch" }] }, /round.*avoid/);
  rejected(session, { terms: [{ term: "round", def: "d", avoid: [["batch"]] }] }, /round.*avoid/);
  rejected(session, { terms: [{ term: "round", def: ["d"] }] }, /round.*def/);
  // Each explore row is read as r.option, r.pros, r.cons: a null row throws.
  const ex = (rows, at) => ({ questions: [{ id: "q1", explore: { ...(at === undefined ? {} : { at }), rows } }] });
  rejected(session, ex([null]), /q1\.explore\.rows\[0\]/);
  rejected(session, ex(["A"]), /q1\.explore\.rows\[0\]/);
  rejected(session, ex([{ option: "A", pros: "fast", cons: ["c"] }]), /q1\.explore\.rows\[0\]\.pros/);
  rejected(session, ex([{ option: "A", pros: ["p"], cons: [{ text: "c" }] }]), /q1\.explore\.rows\[0\]\.cons/);
  rejected(session, ex([{ option: 1, pros: ["p"], cons: ["c"] }]), /q1\.explore\.rows\[0\]\.option/);
  rejected(session, ex([], 12), /q1\.explore\.at/);
  // Text the page puts on screen goes through String(): an object whose own toString is not a
  // function throws there ("Cannot convert object to primitive value"), so rendered text must be text.
  const boom = { toString: "x" };
  rejected(session, { questions: [{ id: "q1", options: [{ k: "A", text: boom }] }] }, /q1\.options/);
  rejected(session, { questions: [{ id: "q1", rec: { option: "A", why: boom } }] }, /q1\.rec\.why/);
  rejected(session, { questions: [{ id: "q1", rec: { option: ["A"], why: "w" } }] }, /q1\.rec\.option/);
  rejected(session, { questions: [{ id: "q1", rec: { text: 5, why: "w" } }] }, /q1\.rec\.text/);
  rejected(session, { questions: [{ id: "q1", status: "answered", answer: { kind: "option", option: 2 } }] }, /q1\.answer\.option/);
  rejected(session, { questions: [{ id: "q1", status: "answered", answer: { kind: "text", text: boom } }] }, /q1\.answer\.text/);
  rejected(session, { visual: { note: boom } }, /visual\.note/);
  rejected(session, { visual: { version: 2, at: 5 } }, /visual\.at/);
  rejected(session, { visual: { drawing: { since: boom, seq: 2 } } }, /visual\.drawing/);
  rejected(session, { finished: { doc: boom } }, /finished\.doc/);
  rejected(session, { finished: { doc: "docs/x.md", visual: 1 } }, /finished\.visual/);
  rejected(session, { finished: { doc: "docs/x.md", at: boom } }, /finished\.at/);
  rejected(session, { finished: { context: boom } }, /finished\.context/);
  rejected(session, { finished: { glossary: boom } }, /finished\.glossary/);

  // Every shape SKILL.md documents still goes through, including the optional parts left out.
  applied(session, {
    terms: [{ term: "round", def: "d", avoid: [] }, { term: "send", def: "One press." }],
    questions: [
      { id: "q1", status: "answered", answer: { kind: "text", text: "Neither, a third way" }, rec: { text: "t", why: "w" },
        explore: { rows: [{ option: "A", pros: ["p"], cons: [] }, { option: "B", pros: [], cons: ["c"] }] } },
      { id: "q2", round: 2, title: "No options", body: "b", rec: { why: "only a why" } },
    ],
    visual: { version: 2, note: "v2: bigger", drawing: { seq: 3 } },
    finished: { doc: "docs/x-design.md", visual: "docs/x-visual.html" },
  });
});

test("patch: a stdin that cannot be read exits non-zero with one stderr line and leaves state.json untouched", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  const before = rawState(session);
  // A directory as stdin: not a TTY, and reading it fails with EISDIR on every platform we run on.
  const fd = openSync(tmp("grill-stdin-dir-"), "r");
  let r;
  try { r = spawnSync(process.execPath, [SERVER, "patch", "--session", session], { env, stdio: [fd, "pipe", "pipe"], encoding: "utf8" }); } finally { closeSync(fd); }
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "", "nothing on stdout");
  assert.match(r.stderr, /^grill: [^\n]*stdin[^\n]*\n$/, `exactly one grill: line on stderr, got: ${r.stderr}`);
  assert.equal(rawState(session), before, "state.json untouched");
  assert.deepEqual(leftovers(session), [], "no temp file left behind");
});

test("patch: a patch that reaches stdin after the server has started reading is still applied", async () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  const child = spawn(process.execPath, [SERVER, "patch", "--session", session], { env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const exited = new Promise((res) => child.on("exit", res));
  // Late enough that the server is already blocked reading an empty stdin, as with a slow writer on a pipe.
  await sleep(500);
  child.stdin.end(JSON.stringify({ agent: { handled: 4 } }));
  assert.equal(await exited, 0, `patch failed: ${err}`);
  assert.equal(err, "");
  assert.equal(JSON.parse(out).handled, 4);
  assert.equal(stateOf(session).agent.handled, 4);
});

test("patch: --file reads the patch from a file instead of stdin", () => {
  const session = seeded({ questions: [qn("q1", 1)] });
  const file = join(tmp("grill-pf-"), "patch.json");
  writeFileSync(file, JSON.stringify({ agent: { handled: 7 }, questions: [{ id: "q1", status: "deferred" }] }));
  const r = applied(session, undefined, ["--file", file]);
  assert.equal(JSON.parse(r.out).handled, 7);
  assert.equal(stateOf(session).questions[0].status, "deferred");
  rejected(session, undefined, /no-such/, ["--file", join(tmp("grill-pf-"), "no-such.json")]);
});

test("cli: an unknown subcommand prints usage and exits 2, including inherited names like toString", () => {
  for (const name of ["bogus", "toString", "__proto__", "constructor"]) {
    const r = spawnSync(process.execPath, [SERVER, name], { encoding: "utf8", env });
    assert.equal(r.status, 2, `${name} must exit 2`);
    assert.equal(r.stdout, "", `${name} must print nothing on stdout`);
    assert.match(r.stderr, /^grill: usage: server\.mjs [^\n]+\n$/, `${name} must print one usage line`);
  }
});
