import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REQUIRED_DIST_FILES = ["index.js", "index.d.ts", "cli.js", "cli.d.ts"];
const FORBIDDEN_PATTERNS = [
  { label: "Bun global", regex: /\bBun\./ },
  { label: "child_process import", regex: /["'](?:node:)?child_process["']/ },
  { label: "eval/Function constructor", regex: /\beval\s*\(|new\s+Function\s*\(/ },
];
const FORBIDDEN_TARBALL_PREFIXES = ["src/", "test/", ".agent/", ".githooks/", "PRD.md"];

function fail(message) {
  console.error(`verify-package FAILED: ${message}`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  fail(`Runtime dependencies must be empty; found: ${Object.keys(pkg.dependencies).join(", ")}`);
}
if (pkg.scripts?.postinstall) {
  fail("postinstall lifecycle script is forbidden");
}
if (!existsSync("dist")) {
  fail("dist/ directory does not exist; run npm run build first");
}

for (const file of REQUIRED_DIST_FILES) {
  const full = join("dist", file);
  if (!existsSync(full)) {
    fail(`Missing required build artifact: ${full}`);
  }
}

for (const entry of readdirSync("dist")) {
  if (!entry.endsWith(".js") && !entry.endsWith(".d.ts")) continue;
  const content = readFileSync(join("dist", entry), "utf8");
  for (const check of FORBIDDEN_PATTERNS) {
    if (check.regex.test(content)) {
      fail(`Forbidden pattern (${check.label}) detected in dist/${entry}`);
    }
  }
}

const packRaw = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  encoding: "utf8",
});
const packInfo = JSON.parse(packRaw);
const entry = Array.isArray(packInfo) ? packInfo[0] : packInfo?.[pkg.name];
const files = entry?.files?.map((f) => f.path) ?? [];
if (files.length === 0) {
  fail("npm pack --dry-run returned zero files");
}

for (const path of files) {
  for (const prefix of FORBIDDEN_TARBALL_PREFIXES) {
    if (path === prefix || path.startsWith(prefix)) {
      fail(`Tarball leaks excluded path: ${path}`);
    }
  }
}

console.log(`verify-package PASSED (${files.length} files, 0 runtime deps, clean dist/)`);
