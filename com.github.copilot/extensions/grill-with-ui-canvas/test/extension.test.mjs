// Unit tests for the grill-with-ui canvas extension modules.
//
// These drive the REAL modules (store.mjs, http-server.mjs, monitor.mjs) against a
// throwaway GRILL_HOME, so the file contracts — not just the happy path — are what
// is asserted. No Copilot SDK is imported: extension.mjs calls joinSession() at
// module top level, so its wiring is covered by test/check-declaration.mjs instead.
//
//   node --test com/github.copilot/extensions/grill-with-ui-canvas/test/extension.test.mjs

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "grill-canvas-test-"));
process.env.GRILL_HOME = home;

const store = await import("../store.mjs");
const { createSessionServer } = await import("../http-server.mjs");
const { createMonitorRegistry } = await import("../monitor.mjs");

const now = () => new Date().toISOString();

function makeSession(overrides = {}) {
  const dir = mkdtempSync(join(home, "session-"));
  const state = {
    topic: "Test topic",
    intent: "",
    doc: "docs/design.md",
    project: home,
    created: now(),
    agent: { status: "waiting", since: now(), handled: 0 },
    terms: [],
    questions: [],
    ...overrides,
  };
  writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2));
  writeFileSync(join(dir, "events.jsonl"), "");
  return dir;
}

const pageFile = join(import.meta.dirname, "..", "ui", "page.html");

describe("store: session identity", () => {
  test("resolveSession refuses a folder with no state.json", () => {
    const empty = mkdtempSync(join(home, "empty-"));
    assert.throws(() => store.resolveSession(empty), /no state\.json/);
  });

  test("resolveSession refuses a relative path and a missing folder", () => {
    assert.throws(() => store.resolveSession("relative/path"), /absolute path/);
    assert.throws(() => store.resolveSession(join(home, "nope")), /no such session folder/);
  });

  test("resolveSession accepts a real session folder", () => {
    const dir = makeSession();
    assert.equal(store.resolveSession(dir), dir);
  });

  test("readHandled accepts absent, 0 and N, and rejects a corrupt value", () => {
    const abs = makeSession({ agent: { status: "waiting" } });
    assert.equal(store.readHandled(abs), 0, "absent handled means a fresh grill");

    const zero = makeSession();
    assert.equal(store.readHandled(zero), 0);

    const five = makeSession({ agent: { status: "waiting", handled: 5 } });
    assert.equal(store.readHandled(five), 5);

    const corrupt = makeSession({ agent: { status: "waiting", handled: "3" } });
    assert.throws(() => store.readHandled(corrupt), /not a non-negative integer/);

    const negative = makeSession({ agent: { status: "waiting", handled: -1 } });
    assert.throws(() => store.readHandled(negative), /not a non-negative integer/);
  });

  test("safeReadHandled reports -1 instead of throwing mid-write", () => {
    const dir = makeSession({ agent: { status: "waiting", handled: 2 } });
    assert.equal(store.safeReadHandled(dir), 2);
    writeFileSync(join(dir, "state.json"), "{ not json");
    assert.equal(store.safeReadHandled(dir), -1);
  });
});

describe("store: events.jsonl", () => {
  test("appendSend numbers seqs in order and returns the exact line written", () => {
    const dir = makeSession();
    const a = store.appendSend(dir, [{ type: "answer", q: "q1" }]);
    const b = store.appendSend(dir, [{ type: "defer", q: "q2" }]);
    assert.deepEqual([a.seq, b.seq], [1, 2]);
    const onDisk = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").filter(Boolean);
    assert.equal(onDisk.length, 2);
    assert.equal(onDisk[1], b.line, "the returned line must be the line on disk");
    assert.equal(store.lastSeq(join(dir, "events.jsonl")), 2);
  });

  test("lastSeq ignores a corrupt line rather than losing the watermark", () => {
    const dir = makeSession();
    store.appendSend(dir, [{ type: "answer" }]);
    writeFileSync(join(dir, "events.jsonl"), '{"seq":1}\nnot json\n');
    assert.equal(store.lastSeq(join(dir, "events.jsonl")), 1);
  });
});

describe("store: ui.json", () => {
  test("a missing ui.json reads as an empty, non-existent payload", () => {
    const dir = makeSession();
    const ui = store.readUi(dir);
    assert.equal(ui.ok, true);
    assert.equal(ui.exists, false);
    assert.deepEqual(ui.data, store.EMPTY_UI());
  });

  test("writeUi round-trips staged answers", () => {
    const dir = makeSession();
    const data = { staged: { q1: { answer: { kind: "option", option: "B" } } }, pending: [], drafts: {}, view: "visualize", vfeedback: ["nice"] };
    store.writeUi(dir, data);
    const ui = store.readUi(dir);
    assert.equal(ui.ok, true);
    assert.equal(ui.exists, true);
    assert.deepEqual(ui.data.staged, data.staged);
    assert.equal(ui.data.view, "visualize");
    assert.deepEqual(ui.data.vfeedback, ["nice"]);
  });

  test("corrupt or wrong-format ui.json is REPORTED, never overwritten", () => {
    const dir = makeSession();
    const file = join(dir, "ui.json");
    writeFileSync(file, "{ not json");
    const bad = store.readUi(dir);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /not valid JSON/);
    assert.equal(readFileSync(file, "utf8"), "{ not json", "the file must be left untouched");

    writeFileSync(file, JSON.stringify({ format: 99, data: {} }));
    const wrong = store.readUi(dir);
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /format 99 is not 1/);
  });

  test("stagedSummary counts answers, threads and defers per question", () => {
    const dir = makeSession();
    store.writeUi(dir, {
      staged: {
        q1: { answer: { kind: "option", option: "A" }, thread: ["one", "two"] },
        q2: { defer: true },
        q3: {},
      },
      pending: [{ seq: 1 }],
      drafts: {},
      view: "questions",
      vfeedback: ["a"],
    });
    const s = store.stagedSummary(dir);
    assert.equal(s.ok, true);
    assert.equal(s.staged, 5, "1 answer + 2 thread + 1 defer + 1 visual feedback — what the Send button counts");
    assert.equal(s.byQuestion && Object.values(s.byQuestion).reduce((a, b) => a + b, 0), 4, "the question-only breakdown");
    assert.deepEqual(s.byQuestion, { q1: 3, q2: 1 });
    assert.equal(s.visualFeedback, 1);
    assert.equal(s.pending, 1);
  });

  test("summarize reports the shape the canvas actions return", () => {
    const dir = makeSession({
      questions: [
        { id: "q1", round: 1, status: "answered", title: "t", rec: { option: "A", why: "w" } },
        { id: "q2", round: 2, status: "open", title: "t", rec: { option: "A", why: "w" } },
      ],
      agent: { status: "waiting", handled: 7 },
      visual: { kind: "diagram", version: 2, stale: true },
    });
    const s = store.summarize(dir);
    assert.equal(s.ok, true);
    assert.equal(s.round, 2);
    assert.equal(s.questions, 2);
    assert.equal(s.open, 1);
    assert.equal(s.handled, 7);
    assert.deepEqual(s.visual && { kind: s.visual.kind, version: s.visual.version, stale: s.visual.stale }, { kind: "diagram", version: 2, stale: true });
  });
});

describe("http-server: routes", () => {
  let session, srv, url;

  before(async () => {
    session = makeSession();
    srv = createSessionServer({ session, pageFile, onSend: (e) => sent.push(e) });
    const info = await srv.listen(0);
    url = info.url;
  });
  after(async () => { await srv.close(); });

  const sent = [];

  test("GET / serves the page", async () => {
    const r = await fetch(url);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/html/);
    assert.match(await r.text(), /Grill|grill/i);
  });

  test("GET /state serves state.json with no-store", async () => {
    const r = await fetch(url + "state");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal((await r.json()).topic, "Test topic");
  });

  test("GET /state falls back to the last good parse when the file is mid-write", async () => {
    const good = await (await fetch(url + "state")).text();
    writeFileSync(join(session, "state.json"), "{ broken");
    const r = await fetch(url + "state");
    assert.equal(r.status, 200);
    assert.equal(await r.text(), good, "the last parse that worked is still served");
    // restore for later tests
    writeFileSync(join(session, "state.json"), good);
  });

  test("GET /visual 404s until something is drawn", async () => {
    const r = await fetch(url + "visual");
    assert.equal(r.status, 404);
    writeFileSync(join(session, "visual.html"), "<html><body>drawn</body></html>");
    const ok = await fetch(url + "visual");
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /drawn/);
  });

  test("GET /glossary 404s with no project, then serves GLOSSARY.md", async () => {
    const noProj = makeSession({ project: undefined });
    writeFileSync(join(noProj, "state.json"), JSON.stringify({ topic: "x", questions: [] }));
    const srv2 = createSessionServer({ session: noProj, pageFile, onSend: () => {} });
    const u2 = (await srv2.listen(0)).url;
    assert.equal((await fetch(u2 + "glossary")).status, 404);
    await srv2.close();

    // The glossary is resolved against state.project, so the file must sit there.
    const projRoot = mkdtempSync(join(home, "proj-"));
    writeFileSync(join(projRoot, "GLOSSARY.md"), "## Language\n\n**Send**: one press.\n");
    const withGloss = makeSession({ project: projRoot });
    const srv3 = createSessionServer({ session: withGloss, pageFile, onSend: () => {} });
    const u3 = (await srv3.listen(0)).url;
    const r = await fetch(u3 + "glossary");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/markdown/);
    assert.match(await r.text(), /\*\*Send\*\*/);
    await srv3.close();
  });

  test("GET /glossary refuses a project path that escapes (never reads a stray file)", async () => {
    const projRoot = mkdtempSync(join(home, "esc-"));
    const dir = makeSession({ project: projRoot, finished: { glossary: "../../etc/passwd" } });
    const srv4 = createSessionServer({ session: dir, pageFile, onSend: () => {} });
    const u4 = (await srv4.listen(0)).url;
    // The recorded path escapes, so pickContextFile falls back to the real glossary
    // (absent here) instead of following it: a 404, never the stray file.
    assert.equal((await fetch(u4 + "glossary")).status, 404);
    await srv4.close();
  });

  test("POST /send appends one event and calls onSend with that exact line", async () => {
    const before = sent.length;
    const r = await fetch(url + "send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actions: [{ type: "answer", q: "q1", kind: "option", option: "A" }] }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.seq, 1);
    assert.equal(sent.length, before + 1);
    assert.equal(sent[sent.length - 1].seq, 1);
    assert.equal(JSON.parse(sent[sent.length - 1].line).actions[0].q, "q1");
  });

  test("POST /send rejects an empty action list and a bad body", async () => {
    const empty = await fetch(url + "send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ actions: [] }) });
    assert.equal(empty.status, 400);
    const bad = await fetch(url + "send", { method: "POST", headers: { "content-type": "application/json" }, body: "{ nope" });
    assert.equal(bad.status, 400);
  });

  test("POST /send rejects a cross-origin Origin but allows none", async () => {
    const cross = await fetch(url + "send", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ actions: [{ type: "answer", q: "q1" }] }),
    });
    assert.equal(cross.status, 403);

    const forge = await fetch(url + "send", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "null" },
      body: JSON.stringify({ actions: [{ type: "answer", q: "q1" }] }),
    });
    assert.equal(forge.status, 403, "the sandboxed visual iframe sends Origin: null and must not forge a Send");

    const same = await fetch(url + "send", {
      method: "POST",
      headers: { "content-type": "application/json", origin: url.replace(/\/$/, "") },
      body: JSON.stringify({ actions: [{ type: "answer", q: "q1" }] }),
    });
    assert.equal(same.status, 200, "the page's own origin passes");
  });

  test("GET/PUT /ui round-trips and rejects a cross-origin write", async () => {
    assert.equal((await (await fetch(url + "ui")).json()).exists, false);
    const put = await fetch(url + "ui", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: { staged: { q1: { defer: true } }, pending: [], drafts: {}, view: "questions", vfeedback: [] } }),
    });
    assert.equal(put.status, 200);
    const got = await (await fetch(url + "ui")).json();
    assert.equal(got.ok, true);
    assert.equal(got.exists, true);
    assert.deepEqual(got.data.staged, { q1: { defer: true } });

    const cross = await fetch(url + "ui", {
      method: "PUT",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: JSON.stringify({ data: store.EMPTY_UI() }),
    });
    assert.equal(cross.status, 403);
  });

  test("an unknown route is a JSON 404", async () => {
    const r = await fetch(url + "nope");
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error, "not found");
  });
});

describe("monitor: serialized delivery", () => {
  // A controllable fake: sendPrompt records the wakes, and the test drives
  // agent.handled by rewriting state.json, exactly as `server.mjs patch` would.
  function harness(dir, opts = {}) {
    const wakes = [];
    const mon = createMonitorRegistry({
      sendPrompt: async (p) => { wakes.push(p); return true; },
      log: () => {},
      ...opts,
    });
    return { mon, wakes, dir };
  }
  const setHandled = (dir, n) => {
    const st = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
    st.agent = { ...(st.agent || {}), handled: n };
    writeFileSync(join(dir, "state.json"), JSON.stringify(st, null, 2));
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  test("one Send wakes exactly once", async () => {
    const dir = makeSession();
    const { mon, wakes } = harness(dir);
    mon.attach(dir, { handled: 0 });
    const { seq, line } = store.appendSend(dir, [{ type: "answer", q: "q1" }]);
    mon.offer(dir, seq, line);
    await sleep(30);
    assert.equal(wakes.length, 1);
    assert.match(wakes[0], /Send #1 arrived/);
    mon.detachAll();
  });

  test("a burst drains in order, one at a time, only after each ack", async () => {
    const dir = makeSession();
    const { mon, wakes } = harness(dir);
    mon.attach(dir, { handled: 0 });

    const a = store.appendSend(dir, [{ type: "answer", q: "q1" }]);
    const b = store.appendSend(dir, [{ type: "answer", q: "q2" }]);
    mon.offer(dir, a.seq, a.line);
    mon.offer(dir, b.seq, b.line);
    await sleep(40);
    assert.equal(wakes.length, 1, "the second Send waits for the first ack");
    assert.match(wakes[0], /Send #1 /);

    setHandled(dir, 1);
    await sleep(700); // one ACK_POLL_MS cycle
    assert.equal(wakes.length, 2, "the ack releases the next Send");
    assert.match(wakes[1], /Send #2 /);

    setHandled(dir, 2);
    await sleep(700);
    assert.equal(wakes.length, 2, "nothing is re-delivered");
    mon.detachAll();
  });

  test("never re-delivers an already delivered seq", async () => {
    const dir = makeSession({ agent: { status: "waiting", handled: 3 } });
    const { mon, wakes } = harness(dir);
    mon.attach(dir, { handled: 3 });
    const e = store.appendSend(dir, [{ type: "answer" }]); // seq 1, already behind the watermark
    mon.offer(dir, e.seq, e.line);
    await sleep(30);
    assert.equal(wakes.length, 0);
    mon.detachAll();
  });

  test("an offer with no listener leaves the Send on disk", () => {
    const dir = makeSession();
    const { mon } = harness(dir);
    const e = store.appendSend(dir, [{ type: "answer" }]);
    assert.equal(mon.offer(dir, e.seq, e.line), false);
    assert.equal(store.lastSeq(join(dir, "events.jsonl")), 1, "the event is durable regardless");
  });

  test("R5: one bounded re-wake for an unacked Send, then silence", async () => {
    const dir = makeSession();
    // A zero grace makes the re-wake fire on the next idle instead of 20s later,
    // so this proves the RULE deterministically rather than sleeping.
    const { mon, wakes } = harness(dir, { rewakeGraceMs: 0, ackPollMs: 20 });
    mon.attach(dir, { handled: 0 });
    const e = store.appendSend(dir, [{ type: "answer" }]);
    mon.offer(dir, e.seq, e.line);
    await sleep(30);
    assert.equal(wakes.length, 1);

    for (let i = 0; i < 5; i++) mon.onIdle();
    await sleep(60);
    assert.equal(wakes.length, 2, "exactly one re-wake");
    assert.match(wakes[1], /never acknowledged/);
    assert.equal(mon.status(dir).lastDelivered, 1);
    mon.detachAll();
  });

  test("detach stops delivery", async () => {
    const dir = makeSession();
    const { mon, wakes } = harness(dir);
    mon.attach(dir, { handled: 0 });
    mon.detach(dir);
    const e = store.appendSend(dir, [{ type: "answer" }]);
    assert.equal(mon.offer(dir, e.seq, e.line), false);
    await sleep(30);
    assert.equal(wakes.length, 0);
  });
});

describe("page: storage migrated to /ui", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "ui", "page.html"), "utf8");

  test("no longer persists staged answers in localStorage", () => {
    assert.ok(!/localStorage\.setItem\(storeKey/.test(html), "staged answers must not go back to localStorage");
    assert.ok(/fetch\("\/ui"/.test(html), "the page must read staged answers from /ui");
    assert.ok(/method: "PUT"/.test(html), "the page must save through PUT /ui");
  });

  test("keeps the deliberately-outside-session keys in localStorage", () => {
    assert.ok(/grill-theme/.test(html), "the theme choice stays in localStorage by design");
    assert.ok(/SOUND_KEY/.test(html), "the sound mute stays in localStorage by design");
  });

  test("still imports a legacy localStorage value on first contact", () => {
    assert.ok(/importLegacy/.test(html), "an in-flight interview from the old tab must not lose staged answers");
    assert.ok(/localStorage\.getItem\(storeKey\)/.test(html), "the one-time import reads the old key");
  });

  test("serves from the extension, so the page file ships beside extension.mjs", () => {
    assert.ok(existsSync(join(import.meta.dirname, "..", "ui", "page.html")));
    // Eager start (no extension.json): this host rejected an advertised tool that did
    // not match its declaration, withdrawing the canvas. See scripts/check-contract.mjs.
    assert.ok(!existsSync(join(import.meta.dirname, "..", "extension.json")), "extension.json must not come back without re-proving a dormant start");
  });
});

after(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
});
