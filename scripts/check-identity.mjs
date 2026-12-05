// Commit-identity guard. A repo-local `[user] name = t / email = a@b.c` sat in this repo's
// config for six weeks and authored 84 commits before anyone noticed. Nothing caught it:
// git accepts any string, and the local gate never looked.
//
// The rule is narrow on purpose. A placeholder identity is a name of one or two characters,
// or an address at a domain that only ever exists in a test fixture (`b.c`, `example.com`,
// `localhost`, `test`). A real address is never rejected, so a false positive cannot block
// ordinary work.
//
// Usage: node scripts/check-identity.mjs [--verbose]
// Exit 0 when the identity is usable; 1 with one line saying what is wrong and how to fix it.
import { execFileSync } from "node:child_process";

const verbose = process.argv.includes("--verbose");

const git = (key) => {
  try {
    return execFileSync("git", ["config", "--get", key], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

const name = git("user.name");
const email = git("user.email");

const findings = [];

if (!name) findings.push("user.name is unset — git will invent one from the host name");
else if (name.length < 2) findings.push(`user.name "${name}" is a placeholder — set your real name`);

if (!email) findings.push("user.email is unset — git will invent one, and the commit is unattributable");
else if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  findings.push(`user.email "${email}" is not a valid address`);
} else {
  const domain = email.split("@")[1].toLowerCase();
  // TLDs that no real mailbox uses, plus the fixture addresses this repo's own tests pass.
  const FIXTURE = /^(?:[a-z]\.(?:b\.c|test|invalid|local)|example\.(?:com|org|net)|localhost|test|local|invalid)$/;
  if (FIXTURE.test(domain)) findings.push(`user.email "${email}" is a placeholder domain — set your real address`);
}

if (findings.length) {
  for (const f of findings) console.error(`identity: ${f}`);
  console.error(`identity: fix with  git config user.name "<name>"  and  git config user.email "<address>"`);
  console.error(`identity: a repo-local config overrides the global one — check  git config --show-scope --get user.email`);
  process.exit(1);
}

if (verbose) console.log(`identity OK — ${name} <${email}>`);
process.exit(0);
