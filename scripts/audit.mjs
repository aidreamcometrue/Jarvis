import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const ROOT = process.cwd();
const errors = [];

// 1. Enforce zero external runtime npm dependencies
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
const depCount = Object.keys(pkg.dependencies || {}).length;
const devDepCount = Object.keys(pkg.devDependencies || {}).length;
if (depCount > 0 || devDepCount > 0) {
  errors.push(`Expected 0 external dependencies, found dependencies=${depCount}, devDependencies=${devDepCount}`);
}

// 2. Enforce tracked files do not include .env or leaked secret patterns
const SECRET_PATTERNS = [
  { name: "Google API Key", re: /AIzaSy[0-9A-Za-z_-]{33}/ },
  { name: "OpenAI Secret Key", re: /sk-(?:proj-)?[0-9A-Za-z_-]{32,}/ },
  { name: "GitHub Token", re: /(?:ghp|gho|ghu|ghs)_[0-9A-Za-z]{30,}/ },
  { name: "Private Key Block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

let trackedFiles = [];
try {
  trackedFiles = execSync("git ls-files", { cwd: ROOT, encoding: "utf8" })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
} catch {
  // Fallback if executed outside a git worktree
  trackedFiles = [];
}

for (const rel of trackedFiles) {
  if (rel === ".env" || rel.endsWith("/.env")) {
    errors.push(`Sensitive .env file must never be tracked in git: ${rel}`);
    continue;
  }
  if (rel.startsWith("data/") || rel.endsWith(".png") || rel.endsWith(".ico")) {
    continue;
  }
  const abs = path.join(ROOT, rel);
  if (!existsSync(abs)) continue;
  const content = readFileSync(abs, "utf8");
  for (const pat of SECRET_PATTERNS) {
    if (pat.re.test(content)) {
      errors.push(`Secret pattern [${pat.name}] detected in tracked file: ${rel}`);
    }
  }
}

if (errors.length > 0) {
  console.error("Jarvis Clean-Room Hygiene Audit FAILED:");
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `Jarvis Clean-Room Hygiene Audit PASSED (0 external deps, ${trackedFiles.length} tracked files scanned, 0 secret leaks).`
);
