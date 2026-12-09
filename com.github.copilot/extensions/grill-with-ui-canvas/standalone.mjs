#!/usr/bin/env node
// Standalone harness for the grill canvas session server.
//
// `server.mjs serve` is gone: the loopback server now lives in the extension, which
// normally runs inside the Copilot host. This script boots the SAME server without
// the SDK, so the Playwright suites and a human debugging a page still get a real
// URL, and it preserves the old `serve` stdout contract the tests already rely on:
//
//   line 1        {"type":"ready","url":…,"session":…}
//   every Send    the exact JSON line appended to events.jsonl
//
//   node standalone.mjs --session DIR [--port N]
//
// It is a harness, not a product surface: SKILL.md never tells the agent to run it.
// The extension process holds the monitor; here a Send is only printed, which is
// what the page tests need and what keeps this file free of any agent coupling.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSessionServer } from "./http-server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, "ui", "page.html");

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) o[k] = true;
    else { o[k] = v; i++; }
  }
  return o;
}

const o = parseArgs(process.argv.slice(2));
const die = (msg, code = 2) => { process.stderr.write(`grill-canvas: ${msg}\n`); process.exit(code); };

if (!o.session || o.session === true) die("--session <dir> is required");
const session = path.resolve(o.session);
if (!fs.existsSync(path.join(session, "state.json"))) die(`no state.json in ${session} — is that a grill session folder?`, 1);
if (!fs.existsSync(PAGE)) die(`the interview page is missing at ${PAGE}`, 1);

const handler = createSessionServer({
  session,
  pageFile: PAGE,
  onSend: ({ line }) => process.stdout.write(line + "\n"),
  // This harness IS the listener (the host relays its stdout to the agent), so the page
  // must not warn that nobody is attached. The extension supplies the real monitor state.
  // `--detached` fakes the other case for the page test: a server alive with no monitor.
  onLink: () => ({ attached: o.detached !== true, standalone: true }),
});

const port = o.port !== undefined && o.port !== true ? Number(o.port) : 0;
let info;
try {
  info = await handler.listen(port);
} catch (e) {
  die(`server error: ${e.message}`, 1);
}
process.stdout.write(JSON.stringify({ type: "ready", url: info.url, session }) + "\n");

const bye = () => { void handler.close().then(() => process.exit(0)); };
process.on("SIGINT", bye);
process.on("SIGTERM", bye);
process.on("SIGHUP", bye);
