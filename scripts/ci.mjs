// Local CI — the whole gate, on this machine, with no cloud service.
//
// The repo has no `.github/workflows/` on purpose: every check is local and deterministic.
// This runs them in cost order (cheap first, so a typo fails in a second), and each step's
// own exit code is the verdict. It is the command a pre-push hook runs and the command CI
// would run if one were ever added.
//
//   node scripts/ci.mjs                    the whole gate
//   node scripts/ci.mjs --allow-skip       the whole gate, but a missing browser is a skip
//   node scripts/ci.mjs --fast             the cheap subset (implies --allow-skip)
//   node scripts/ci.mjs --only=a,b         just these steps, by id or name substring
//   node scripts/ci.mjs --list             print the steps and exit
//
// A `needs: playwright` step FAILS when PLAYWRIGHT_PKG is unset. Exiting 0 without running
// three suites is how a green gate once meant nothing: the 85 KB page and its save path had
// no coverage, and a data-loss bug reached a real install. `--fast` and `--allow-skip` are
// the two deliberate ways to accept the gap, and both say so in the summary.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const fast = argv.includes("--fast");
const allowSkip = fast || argv.includes("--allow-skip");
const onlyArg = argv.find((a) => a.startsWith("--only="));
const only = onlyArg ? onlyArg.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean) : null;

const STEPS = [
  { id: "identity", name: "commit identity", run: ["node", "scripts/check-identity.mjs", "--verbose"] },
  { id: "contract", name: "version + contract", run: ["node", "scripts/check-contract.mjs", "--verbose"] },
  { id: "issues", name: "issue store", run: ["node", "scripts/check-issues.mjs"] },
  { id: "evals", name: "eval graders (offline)", run: ["node", "scripts/check-evals.mjs"] },
  { id: "taste", name: "taste (sound cues)", run: ["node", "taste.mjs", "--check"] },
  { id: "unit", name: "unit tests", run: ["node", "--test", "--test-force-exit", "--test-timeout=10000", "test/server.test.mjs"] },
  { id: "extension", name: "canvas extension tests", run: ["node", "--test", "--test-force-exit", "com.github.copilot/extensions/grill-with-ui-canvas/test/extension.test.mjs"] },
  { id: "page", name: "page e2e", run: ["node", "test/page.e2e.mjs"], needs: "playwright" },
  { id: "sound", name: "page sound e2e", run: ["node", "test/page-sound.e2e.mjs"], needs: "playwright" },
  { id: "visual", name: "manual visual e2e", run: ["node", "test/manual-visual.e2e.mjs"], needs: "playwright" },
];

if (argv.includes("--list")) {
  for (const s of STEPS) console.log(`${s.needs ? `[${s.needs}] ` : ""}${s.id.padEnd(10)} ${s.name}`);
  process.exit(0);
}

const selected = only
  ? STEPS.filter((s) => only.some((o) => o === s.id || s.name.includes(o)))
  : STEPS;
if (only && selected.length === 0) {
  console.error(`ci: --only=${onlyArg.slice("--only=".length)} matched no step (see --list)`);
  process.exit(2);
}

const hasPlaywright = Boolean(process.env.PLAYWRIGHT_PKG);
let failed = 0;
let skipped = 0;

for (const step of selected) {
  if (step.needs === "playwright" && (!hasPlaywright || fast)) {
    const why = fast ? "--fast" : "PLAYWRIGHT_PKG is unset";
    if (allowSkip) {
      console.log(`skip  ${step.name} (${why})`);
      skipped++;
      continue;
    }
    // Not a skip: an unrun suite is the failure. Name the fix so the message is actionable.
    console.log(`FAIL  ${step.name} — needs Playwright and ${why}`);
    console.log(`      install: npm i @playwright/test && npx playwright install chromium`);
    console.log(`      then:    PLAYWRIGHT_PKG=<path>/node_modules/@playwright/test/index.mjs node scripts/ci.mjs`);
    console.log(`      or accept the gap deliberately with --allow-skip`);
    failed++;
    continue;
  }
  const cwd = step.cwd ? join(root, step.cwd) : root;
  if (step.cwd && !existsSync(cwd)) {
    console.log(`skip  ${step.name} (no such folder: ${step.cwd})`);
    skipped++;
    continue;
  }
  const t0 = Date.now();
  const r = spawnSync(step.run[0], step.run.slice(1), { cwd, stdio: "inherit", env: process.env, shell: false });
  const ms = Date.now() - t0;
  if (r.status !== 0) {
    console.log(`FAIL  ${step.name} (${ms} ms)`);
    failed++;
  } else {
    console.log(`ok    ${step.name} (${ms} ms)`);
  }
}

console.log(`\nlocal CI: ${selected.length - skipped - failed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
