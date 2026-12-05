// Contract consistency gate. The skill's rules are deliberately spread across files that
// different readers load (the prompt, the Finish briefs, the repo instructions, the design
// record), so a rule can be fixed in one and left stale in another. This asserts the small
// set of facts that must agree, and the vocabulary that must NOT reappear.
//
// The rules are data, in RULES below: a grep-shaped check would drift from the prose it
// guards, while a list of invariants is one edit when the contract changes.
//
// Usage: node scripts/check-contract.mjs [--verbose]
// Exit 0 when every invariant holds; 1 with one line per violation.
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const verbose = process.argv.includes("--verbose");
const SKILL = "skills/grill-with-ui";

const read = (rel) => {
  const p = join(root, rel);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
};

const findings = [];
const check = (ok, msg) => { if (!ok) findings.push(msg); };

// The files that carry the Finish contract. Each must exist and agree on the pipeline.
const CONTRACT_FILES = [
  `${SKILL}/SKILL.md`,
  `${SKILL}/domain-brief.md`,
  `${SKILL}/spec-brief.md`,
  `${SKILL}/adr-template.md`,
  ".github/copilot-instructions.md",
];

for (const f of CONTRACT_FILES) {
  if (read(f) === null) findings.push(`${f}: missing from the contract set`);
}

const skill = read(`${SKILL}/SKILL.md`) || "";
const brief = read(`${SKILL}/domain-brief.md`) || "";
const spec = read(`${SKILL}/spec-brief.md`) || "";
const tmpl = read(`${SKILL}/adr-template.md`) || "";
const instr = read(".github/copilot-instructions.md") || "";
const design = read("docs/design.md") || "";
const readme = read("README.md") || "";

// ---- 1. The opt-in question is gone; it may only survive as documented legacy handling ----
// A live `q-domain` id outside a legacy sentence means the removed question came back
// (e.g. via a fork-sync port of the upstream branch).
for (const [name, text] of Object.entries({ "SKILL.md": skill, "domain-brief.md": brief, "visual-brief.md": read(`${SKILL}/visual-brief.md`) || "" })) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line.includes("q-domain")) return;
    // Legitimate: sentences that explain it is legacy, ordinary, or not special.
    const legacy = /legacy|old session|no longer|not special|ordinary|never (a )?(candidate|durable)|removed/i.test(line);
    check(legacy, `${name}:${i + 1}: q-domain appears without a legacy qualifier — the opt-in question must stay removed`);
  });
}

// ---- 2. The ADR template's section list is the one the brief and tests describe ----
const SECTIONS = ["## Context and Problem Statement", "## Decision Drivers", "## Considered Options",
  "## Decision Outcome", "### Confirmation", "## More Information", "## Consequences"];
for (const s of SECTIONS) {
  check(tmpl.includes(s), `adr-template.md: missing section "${s}"`);
}
check(!/Technical Implementation/.test(tmpl), "adr-template.md: still carries the removed Technical Implementation section");
check(!/Technical Implementation/.test(brief), "domain-brief.md: still sources the removed Technical Implementation section");

// The server test asserts the same list; if one moves, both must move together.
const test = read("test/server.test.mjs") || "";
const m = /const ADR_SECTIONS = \[([\s\S]*?)\];/.exec(test);
check(Boolean(m), "server.test.mjs: ADR_SECTIONS list not found");
if (m) {
  for (const s of SECTIONS) check(m[1].includes(s), `server.test.mjs: ADR_SECTIONS is missing "${s}"`);
  check(!/Technical Implementation/.test(m[1]), "server.test.mjs: ADR_SECTIONS still lists the removed section");
}

// ---- 3. finished.pipeline is the same four counts everywhere it is described ----
const KEYS = ["durable", "decisions", "written", "skipped"];
for (const [name, text] of Object.entries({ "SKILL.md": skill, "domain-brief.md": brief })) {
  for (const k of KEYS) {
    check(text.includes(k), `${name}: finished.pipeline key "${k}" is not mentioned`);
  }
}
const server = read(`${SKILL}/server.mjs`) || "";
check(/finished\.pipeline/.test(server), "server.mjs: validateState does not mention finished.pipeline");
for (const k of KEYS) check(server.includes(`"${k}"`) || server.includes(`'${k}'`), `server.mjs: finished.pipeline key "${k}" is not validated`);

// ---- 4. The spec verdict has exactly three outcomes, named the same way everywhere ----
const VERDICTS = ["not warranted", "blocked", "recommended"];
for (const v of VERDICTS) check(spec.includes(v), `spec-brief.md: verdict "${v}" is not defined`);
// The write order is glossary -> ADRs -> design doc, stated in the brief.
check(/glossary[^\n]{0,80}then[^\n]{0,40}ADR/i.test(brief) || /glossary, then the ADRs/i.test(brief),
  "domain-brief.md: the write order (glossary, then ADRs, then the design doc) is not stated");

// ---- 5. The legacy flag is described as ignored, never as active ----
check(/accept(ed)? and ignor/i.test(skill) || /accepted and ignored/i.test(instr),
  "SKILL.md: domainModeling is not documented as accepted-and-ignored");
for (const [name, text] of Object.entries({ "SKILL.md": skill, "copilot-instructions": instr })) {
  check(!/domain-modeling mode on/.test(text), `${name}: still describes domainModeling as an active mode`);
}

// ---- 6. Manifest agreement: one version, one description, one source ----
// The plugin is described twice. `plugin.json` is the install manifest; the marketplace
// catalog repeats the version and description so a client can list the plugin without
// fetching it. Repeating a field is what let v0.12.0 ship while the catalog still
// advertised v0.10.0, so the repetition is now checked rather than trusted: the version
// must be equal, and the description must be the identical string. A paraphrase is the
// same drift one release later — the catalog entry still described the removed
// domain-modeling opt-in long after the skill had dropped it.
//
// The rule is a pure function over the two parsed manifests so it can be proved to fail
// (see the drift fixtures in section 6b): a lockstep assertion that cannot be shown to fire
// is exactly the guard that silently rots.
const MARKET = ".github/plugin/marketplace.json";
function manifestDrift(manifest, market, sourceHasManifest) {
  const out = [];
  const entry = (market?.plugins || []).find((p) => p.name === manifest.name);
  if (!entry) return [`no plugin entry named "${manifest.name}"`];
  if (entry.version !== manifest.version)
    out.push(`entry "${entry.name}" is v${entry.version} but plugin.json is v${manifest.version} — bump both in one commit`);
  if (entry.description !== manifest.description)
    out.push(`entry "${entry.name}" description differs from plugin.json — copy it verbatim, never reword the catalog copy`);
  // `source` must be the folder that actually holds plugin.json, so a moved manifest
  // cannot leave the catalog pointing at nothing.
  if (!sourceHasManifest(entry.source ?? ""))
    out.push(`entry "${entry.name}" source "${entry.source}" does not contain plugin.json`);
  return out;
}

const plugin = JSON.parse(read("plugin.json") || "{}");
const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill);
const skillVer = fm && /version:\s*([\d.]+)/.exec(fm[1])?.[1];
check(Boolean(skillVer), "SKILL.md: frontmatter version missing");
check(plugin.version === skillVer, `version mismatch: plugin.json ${plugin.version} vs SKILL.md ${skillVer}`);

const marketText = read(MARKET);
check(marketText !== null, `${MARKET}: missing — without it the repo is not installable as a marketplace`);
let market = null;
if (marketText !== null) {
  try { market = JSON.parse(marketText); } catch (e) { findings.push(`${MARKET}: invalid JSON (${e.message})`); }
  if (market) {
    const sourceHasManifest = (rel) => existsSync(join(root, rel, "plugin.json"));
    for (const d of manifestDrift(plugin, market, sourceHasManifest)) findings.push(`${MARKET}: ${d}`);
  }
}

// ---- 6b. Prove the manifest rule can fire, on the two drifts it exists for ----
// Empty findings for a drifted fixture would mean the rule above is a no-op.
const alwaysHas = () => true;
const driftFixtures = [
  ["version drift", { ...plugin, version: "0.0.0" }, "is v"],
  ["description drift", { ...plugin, description: "a reworded catalog copy" }, "description differs"],
];
for (const [name, manifest, expected] of driftFixtures) {
  const got = market ? manifestDrift(manifest, market, alwaysHas) : [];
  check(got.some((g) => g.includes(expected)),
    `manifest rule is not proven: the ${name} fixture did not produce a finding — the gate cannot fail, so it guards nothing`);
}

// ---- 6c. Every repo path a contract doc names must exist ----
// A doc that points at a file nobody can open sends the next reader to a dead end. This
// caught a documented command (`test/check-declaration.mjs`) that had never existed, and a
// `.json` where the file is `.jsonl`. A path is accepted when it resolves from the repo
// root OR from the doc's own directory, because both styles appear.
//
// ILLUSTRATIVE holds names that are examples, not locations: a sample ADR filename and a
// path quoted from another project. Adding to it is deliberate — it is the one way to keep
// a pointer that intentionally has no target.
const ILLUSTRATIVE = new Set([
  "docs/adr/0001-storage-layout.md",
  ".vscode/mcp.json",
  // The consuming repo supplies this one; spec-brief.md tells the reader to look for it there.
  ".specify/templates/spec-template.md",
]);
const PATH_DOCS = [...CONTRACT_FILES, "README.md", "docs/design.md", "docs/design-history.md", "docs/visualize-design.md", ".github/git-scope-constitution.md"];
const PATH_RE = /`([\w.-]+\/[\w./\\-]*\.(?:mjs|json|jsonl|md|html|yml|yaml|gif|png))`/g;
const pathFindings = [];
for (const doc of PATH_DOCS) {
  const text = read(doc);
  if (text === null) continue;
  const docDir = dirname(join(root, doc));
  for (const [, raw] of text.matchAll(PATH_RE)) {
    const rel = raw.replace(/\\/g, "/");
    if (ILLUSTRATIVE.has(rel)) continue;
    if (existsSync(join(root, rel)) || existsSync(join(docDir, rel))) continue;
    pathFindings.push(`${doc}: points at \`${rel}\`, which does not exist from the root or from the doc's own folder`);
  }
}
check(pathFindings.length === 0, pathFindings.join("\n      "));
// Prove the rule can fire: a known-absent name must produce a finding.
{
  const probe = "scripts/__no_such_file__.mjs";
  const fires = !existsSync(join(root, probe)) && !existsSync(join(dirname(join(root, PATH_DOCS[0])), probe));
  check(fires, "path rule is not proven: a fabricated path resolved, so the gate cannot fail");
}

// ---- 7. Prose that must stay in step with the contract ----
check(/pipeline/i.test(readme), "README.md: does not mention the decision pipeline");
check(/spec/i.test(readme) && /verdict|readiness/i.test(readme), "README.md: does not describe the spec readiness verdict");
check(/q-domain/.test(design), "docs/design.md: the superseded opt-in entry was deleted instead of annotated");

// ---- 8. The retired serve path stays retired, and the canvas owns it ----
// `serve`/`wait`/`url` moved into the canvas extension. If they come back in
// server.mjs, two servers can own one session again — the split this change removed.
// The Taskfile lost its UNIT_SKIP list with them: the unit suite is green unfiltered,
// so a skip list reappearing is a silenced failure, not a convenience.
const taskfile = read("Taskfile.yml") || "";
const ci = read("scripts/ci.mjs") || "";
// Forbid the retired CODE, not the word: a `serve:` task is fine when it runs the
// extension's harness, but `server.mjs serve` must never come back.
check(!/server\.mjs["']?,?\s*["']?serve\b/.test(taskfile), "Taskfile.yml: runs `server.mjs serve`, which no longer exists");
check(!/--test-skip-pattern/.test(taskfile), "Taskfile.yml: a test skip pattern is back — the unit suite must stay unfiltered");
// A skip VARIABLE (not the word in prose) would be the filter returning.
check(!/^\s+UNIT_SKIP:/m.test(taskfile), "Taskfile.yml: the UNIT_SKIP variable is back — the unit suite must stay unfiltered");
check(!/--test-skip-pattern/.test(ci), "scripts/ci.mjs: a test skip pattern is back — the unit suite must stay unfiltered");
for (const cmd of ["serve", "wait", "url"]) {
  check(!new RegExp(`^\\s+${cmd}:\\s+cmd`, "m").test(server), `server.mjs: the retired \`${cmd}\` command is back`);
}
// The canvas extension must exist and declare what the plugin ships.
const CANVAS_DIR = "com.github.copilot/extensions/grill-with-ui-canvas";
check(existsSync(join(root, CANVAS_DIR, "extension.mjs")), `${CANVAS_DIR}/extension.mjs: missing — the plugin ships the canvas from here`);
// Eager start, not extension.json/dormant: this host's loader rejected an advertised
// tool when extension.json declared it (activation failed with "did not register its
// advertised contribution … with matching metadata"). The proven-working shape on this
// machine — signals-dashboard and the old grill-monitor — is a bare extension.mjs that
// starts eagerly and registers exactly what it declares. Do not add extension.json back
// without re-proving a dormant start here.
check(!existsSync(join(root, CANVAS_DIR, "extension.json")),
  `${CANVAS_DIR}/extension.json: the canvas must start eagerly — an advertised tool that does not match its declaration withdraws the whole extension`);
check(existsSync(join(root, CANVAS_DIR, "ui", "page.html")), `${CANVAS_DIR}/ui/page.html: missing — the page is served from the extension`);
// The page must not go back to origin-keyed storage for staged answers: a canvas
// panel is a new port (a new origin) on every start, which is exactly the bug.
const extPage = read(`${CANVAS_DIR}/ui/page.html`) || "";
check(!/localStorage\.setItem\(storeKey/.test(extPage),
  `${CANVAS_DIR}/ui/page.html: staged answers are back in localStorage — they must live in the session's ui.json`);
check(/\/ui/.test(extPage), `${CANVAS_DIR}/ui/page.html: does not read staged answers from /ui`);
// One page, two copies: the skill's page.html is the source a skill-only install
// (Claude Code) reads, and the extension's copy is what the canvas serves. A silent
// drift means the two hosts render different products, so they must be identical bytes.
const skillPage = read(`${SKILL}/page.html`) || "";
check(skillPage.length > 0, `${SKILL}/page.html: missing — it is the page a skill-only install reads`);
check(skillPage === extPage,
  `${CANVAS_DIR}/ui/page.html differs from ${SKILL}/page.html — edit the skill copy, then copy it into the extension`);
// The manifest's `extensions` must be an OBJECT of reverse-domain namespaces
// (Agent Plugins 1.0.0 §8.1): a string there is reported and ignored.
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const extField = plugin.extensions;
check(extField === undefined || isPlainObject(extField), "plugin.json: `extensions` must be an object of reverse-domain namespaces, not a string (§8.1)");
check(extField === undefined || Object.keys(extField).every((k) => /^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(k)),
  "plugin.json: `extensions` keys must be reverse-domain namespaces such as com.github.copilot (§8.2)");
// §5.1: exactly one manifest, at the plugin root.
check(!existsSync(join(root, ".plugin", "plugin.json")), ".plugin/plugin.json: a second manifest is forbidden (§5.1) — the root plugin.json is the only one");

if (findings.length) {
  for (const f of findings) console.error(`grill: ${f}`);
  process.exit(1);
}
if (!verbose) process.exit(0);
console.log(`contract OK — ${CONTRACT_FILES.length} files, ${SECTIONS.length} ADR sections, ${VERDICTS.length} verdicts, manifests in lockstep at v${plugin.version}`);
