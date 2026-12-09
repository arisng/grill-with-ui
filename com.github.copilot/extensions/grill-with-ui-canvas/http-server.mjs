// Loopback HTTP server for one grill session, owned by this extension process.
//
// This is the `serve` command from skills/grill-with-ui/server.mjs, moved inside
// the extension. A canvas open handler must return an HTTP URL, so the server has
// to live here — and moving it here also retires server.json (no remembered port),
// because the extension knows its own port for as long as the panel is open.
//
// Routes (identical contracts to the old serve):
//   GET  /            the interview page (ui/page.html)
//   GET  /state.json  state.json, with a last-good fallback for a mid-write file
//   GET  /events      events.jsonl (ndjson)
//   GET  /visual      visual.html, 404 when nothing has been drawn yet
//   GET  /link        the listener's own state (attached, queued, stranded), which the
//                    page cannot see from state.json: it drives the detached banner
//   GET  /glossary    the standing GLOSSARY.md markdown
//   GET  /ui          the page-owned staged answers (ui.json)
//   PUT  /ui          replace the staged answers
//   POST /send        append one Send and hand it to the monitor; returns {ok, seq}
//
// Security: bound to 127.0.0.1 on an ephemeral port. POST /send keeps the old
// Origin check (a cross-origin tab, or the sandboxed visual iframe whose Origin is
// "null", cannot forge a Send); PUT /ui requires a same-origin request too, so a
// hostile page cannot rewrite staged answers.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { paths, appendSend, readUi, writeUi } from "./store.mjs";

const MIME_HTML = "text/html; charset=utf-8";
const MIME_JSON = "application/json";
const MIME_MD = "text/markdown; charset=utf-8";
const MIME_NDJSON = "application/x-ndjson";

// The escapes()/pickContextFile() pair is lifted verbatim in behaviour from
// server.mjs: Finish records its glossary path in state.finished.glossary (a
// legacy finished.context still counts), and a recorded path that resolves
// outside the project never wins, so the Terms panel cannot read a stray file.
const escapes = (base, p) => {
  const r = path.relative(base, p);
  return r === ".." || r.startsWith(`..${path.sep}`) || path.isAbsolute(r);
};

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

export function createSessionServer({ session, pageFile, onSend, onLink }) {
  const p = paths(session);
  let lastGoodState = null;
  let selfOrigins = [];

  const send = (res, code, body, type) => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(body);
  };
  const json = (res, code, obj) => send(res, code, JSON.stringify(obj), MIME_JSON);
  const readBody = (req) => new Promise((resolve, reject) => {
    let b = "";
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 8 * 1024 * 1024) { reject(new Error("body too large")); req.destroy(); return; }
      b += c;
    });
    req.on("end", () => resolve(b));
    req.on("error", reject);
  });

  // A request is same-origin when it carries no Origin at all (curl, tests) or one
  // this server is reachable under. The page opened as http://localhost:<port> is
  // the same server, so that spelling passes too.
  const originOk = (req) => req.headers.origin === undefined || selfOrigins.includes(req.headers.origin);

  const refreshLastGood = () => {
    // `patch` swaps state.json atomically, but a hand-written file can be caught
    // mid-write: then serve the last parse that worked.
    try {
      const raw = fs.readFileSync(p.state, "utf8");
      JSON.parse(raw);
      lastGoodState = raw;
    } catch { /* keep lastGoodState */ }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, "http://x");

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        return send(res, 200, fs.readFileSync(pageFile), MIME_HTML);
      }

      if (req.method === "GET" && (pathname === "/state" || pathname === "/state.json")) {
        refreshLastGood();
        if (lastGoodState === null) return json(res, 404, { error: "no state" });
        return send(res, 200, lastGoodState, MIME_JSON);
      }

      if (req.method === "GET" && pathname === "/events") {
        return send(res, 200, fs.existsSync(p.events) ? fs.readFileSync(p.events) : "", MIME_NDJSON);
      }

      if (req.method === "GET" && pathname === "/visual") {
        if (!fs.existsSync(p.visual)) return json(res, 404, { error: "no visual" });
        return send(res, 200, fs.readFileSync(p.visual), MIME_HTML);
      }

      if (req.method === "GET" && (pathname === "/link" || pathname === "/listener")) {
        // The page cannot see the monitor (it is a separate object in the same
        // process), so the listener's own state is served here. The page shows a
        // detached banner instead of "waiting for the agent" forever.
        return json(res, 200, { ok: true, ...(typeof onLink === "function" ? onLink() : { attached: false }) });
      }

      if (req.method === "GET" && (pathname === "/glossary" || pathname === "/context")) {
        refreshLastGood();
        if (lastGoodState === null) return json(res, 404, { error: "no state" });
        const st = JSON.parse(lastGoodState);
        const project = st?.project;
        // Unset (patch {"project":null} deletes it) or relative is not a project:
        // path.join would resolve it against cwd and read an unrelated file.
        if (typeof project !== "string" || !path.isAbsolute(project)) return json(res, 404, { error: "no project" });
        try {
          return send(res, 200, fs.readFileSync(pickContextFile(project, st)), MIME_MD);
        } catch {
          return json(res, 404, { error: "no glossary" });
        }
      }

      if (pathname === "/ui" && (req.method === "GET" || req.method === "PUT")) {
        if (req.method === "PUT" && !originOk(req)) return json(res, 403, { error: "cross-origin request rejected" });
        if (req.method === "GET") {
          const ui = readUi(session);
          if (!ui.ok) return json(res, 200, { ok: false, error: ui.error, data: ui.data, exists: ui.exists });
          return json(res, 200, { ok: true, data: ui.data, exists: ui.exists });
        }
        let parsed;
        try {
          parsed = JSON.parse(await readBody(req));
        } catch (e) {
          return json(res, 400, { error: e.message === "body too large" ? "body too large" : "body must be JSON" });
        }
        try {
          const bytes = writeUi(session, parsed && parsed.data ? parsed.data : parsed);
          return json(res, 200, { ok: true, bytes });
        } catch (e) {
          return json(res, 500, { error: e.message });
        }
      }

      if (req.method === "POST" && pathname === "/send") {
        // Browsers set Origin on every POST, same-origin or not; reject a mismatch
        // so another tab (or the sandboxed visual iframe) cannot forge a Send. No
        // Origin at all — curl, this repo's own tests — is still allowed.
        if (!originOk(req)) return json(res, 403, { error: "cross-origin request rejected" });
        let parsed;
        try {
          parsed = JSON.parse(await readBody(req));
        } catch (e) {
          return json(res, 400, { error: e.message === "body too large" ? "body too large" : "body must be JSON" });
        }
        if (!parsed || !Array.isArray(parsed.actions) || parsed.actions.length === 0) {
          return json(res, 400, { error: "actions must be a non-empty array" });
        }
        const { seq, line } = appendSend(session, parsed.actions);
        // Deliver to the monitor AFTER the line is on disk, so a crash between the
        // two leaves the Send queued on disk rather than lost.
        try {
          onSend?.({ seq, line, session });
        } catch { /* delivery failure must not fail the Send: it is durable already */ }
        return json(res, 200, { ok: true, seq });
      }

      json(res, 404, { error: "not found" });
    } catch (e) {
      try {
        json(res, 500, { error: e && e.message ? e.message : "server error" });
      } catch { /* response already sent */ }
    }
  });

  return {
    server,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        const onError = (e) => { server.off("listening", onListening); reject(e); };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          const actual = typeof addr === "object" && addr ? addr.port : port;
          selfOrigins = [`http://127.0.0.1:${actual}`, `http://localhost:${actual}`];
          resolve({ port: actual, url: `http://127.0.0.1:${actual}/` });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
