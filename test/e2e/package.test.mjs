import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("npm pack tarball installs cleanly in Node.js with zero runtime deps", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "octc-e2e-"));
  let tarballPath = "";
  try {
    const packOut = execFileSync("npm", ["pack", "--pack-destination", workDir], {
      encoding: "utf8",
    }).trim();
    const tarballName = packOut.split("\n").pop()?.trim() ?? "";
    assert.ok(tarballName.endsWith(".tgz"), `Expected .tgz tarball, got: ${tarballName}`);
    tarballPath = join(workDir, tarballName);

    const extractDir = join(workDir, "pkg");
    execFileSync("mkdir", ["-p", extractDir]);
    execFileSync("tar", ["-xzf", tarballPath, "-C", extractDir]);

    const pkgRoot = join(extractDir, "package");
    const pkgJson = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
    assert.equal(Object.keys(pkgJson.dependencies ?? {}).length, 0);

    const mod = await import(pathToFileURL(join(pkgRoot, "dist", "index.js")).href);
    assert.equal(mod.default.id, "opencode-transcreate");
    assert.equal(typeof mod.default.setup, "function");

    const cliOut = execFileSync(process.execPath, [join(pkgRoot, "dist", "cli.js"), "--help"], {
      encoding: "utf8",
    });
    assert.ok(cliOut.includes("Usage: opencode-transcreate init"));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
