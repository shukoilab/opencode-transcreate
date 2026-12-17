import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionLockManager, withTimeout } from "../../src/locks.js";
import { createLogger, redactLogValue, redactUrl } from "../../src/logger.js";
import {
  defaultEnvContext,
  inspectPath,
  isErrnoException,
  readRegularFileBounded,
  resolveConfigCandidates,
  resolveConfigDir,
  resolveSessionsDir,
} from "../../src/paths.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "octc-pll-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("paths", () => {
  it("resolves OS-specific config and session dirs accurately", () => {
    expect(resolveConfigDir({ platform: "linux", env: {}, home: "/home/u" })).toBe(
      "/home/u/.config/opencode"
    );
    expect(
      resolveConfigDir({
        platform: "linux",
        env: { XDG_CONFIG_HOME: "/custom/cfg" },
        home: "/home/u",
      })
    ).toBe("/custom/cfg/opencode");
    expect(resolveConfigDir({ platform: "darwin", env: {}, home: "/Users/u" })).toBe(
      "/Users/u/Library/Application Support/opencode"
    );
    expect(
      resolveConfigDir({ platform: "win32", env: { APPDATA: "C:\\AppData" }, home: "C:\\Users\\u" })
    ).toContain("opencode");
    expect(resolveConfigDir({ platform: "win32", env: {}, home: "C:\\Users\\u" })).toContain(
      "Roaming"
    );

    expect(resolveSessionsDir({ platform: "linux", env: {}, home: "/home/u" })).toBe(
      "/home/u/.local/state/opencode/transcreate/sessions"
    );
    expect(
      resolveSessionsDir({
        platform: "linux",
        env: { XDG_STATE_HOME: "/var/state" },
        home: "/home/u",
      })
    ).toBe("/var/state/opencode/transcreate/sessions");
    expect(
      resolveSessionsDir({ platform: "linux", env: {}, home: "/home/u" }, "/tmp/custom-state")
    ).toBe("/tmp/custom-state/sessions");
    expect(resolveSessionsDir({ platform: "darwin", env: {}, home: "/Users/u" })).toBe(
      "/Users/u/Library/Application Support/opencode/transcreate/sessions"
    );
    expect(resolveSessionsDir({ platform: "win32", env: {}, home: "C:\\Users\\u" })).toContain(
      "Local"
    );
  });

  it("orders config candidates and warns on non-absolute env override", () => {
    const valid = resolveConfigCandidates(
      {
        platform: "linux",
        env: { OPENCODE_TRANSCREATE_CONFIG: "/etc/tc.json" },
        home: "/home/u",
      },
      "/repo"
    );
    expect(valid.warning).toBeNull();
    expect(valid.candidates.map((c) => c.source)).toEqual(["env", "project", "global"]);

    const invalid = resolveConfigCandidates(
      {
        platform: "linux",
        env: { OPENCODE_TRANSCREATE_CONFIG: "relative.json" },
        home: "/home/u",
      },
      "relative-project"
    );
    expect(invalid.warning).toContain("absolute path");
    expect(invalid.candidates.map((c) => c.source)).toEqual(["global"]);
  });

  it("inspects missing, file, dir, and symlink paths without following symlinks", async () => {
    const dir = await makeTempDir();
    const file = join(dir, "a.json");
    const link = join(dir, "link.json");
    await writeFile(file, "{}", "utf8");
    await symlink(file, link);

    expect((await inspectPath(join(dir, "nope"))).kind).toBe("missing");
    expect((await inspectPath(file)).kind).toBe("file");
    expect((await inspectPath(dir)).kind).toBe("dir");
    expect((await inspectPath(link)).kind).toBe("symlink");

    expect(isErrnoException(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(true);
    expect(isErrnoException(new Error("plain"))).toBe(false);
    expect(isErrnoException(null)).toBe(false);

    const envSnap = defaultEnvContext();
    expect(envSnap.home.length).toBeGreaterThan(0);

    // TOCTOU-safe bounded fd read
    const okRead = await readRegularFileBounded(file, 64);
    expect(okRead.kind).toBe("ok");
    if (okRead.kind === "ok") {
      expect(okRead.text).toBe("{}");
      expect(okRead.stat.isFile()).toBe(true);
    }
    expect((await readRegularFileBounded(join(dir, "nope"), 64)).kind).toBe("missing");
    expect((await readRegularFileBounded(link, 64)).kind).toBe("refused");
    expect((await readRegularFileBounded(dir, 64)).kind).toBe("refused");
    await writeFile(join(dir, "big.txt"), "x".repeat(128), "utf8");
    expect((await readRegularFileBounded(join(dir, "big.txt"), 32)).kind).toBe("oversized");
  });
});

describe("logger", () => {
  it("redacts URLs, secrets, control chars, and enforces level thresholds", () => {
    const credUrl = ["https:", "", "user:pass@api.example.com", "v1", "chat?token=abc#frag"].join(
      "/"
    );
    expect(redactUrl(credUrl)).toBe(["https:", "", "api.example.com"].join("/"));
    expect(redactUrl("not-a-url")).toBe("[invalid-url]");
    expect(redactUrl("   ")).toBe("");

    const fakeSk = ["sk", "1234567890abcdef"].join("-");
    const scrubbed = redactLogValue(`bad\nBearer supersecret123 ${fakeSk}`);
    expect(scrubbed).not.toContain("\n");
    expect(scrubbed).not.toContain("supersecret123");
    expect(scrubbed).not.toContain(fakeSk);
    expect(redactLogValue("x".repeat(300)).endsWith("...")).toBe(true);

    const fakeGhp = ["ghp", "12345678901234567890"].join("_");
    const lines: string[] = [];
    const logger = createLogger("warn", (line) => lines.push(line));
    logger.debug("dbg");
    logger.info("inf");
    logger.warn("wrn", { token: fakeGhp, count: 2 });
    logger.error("err");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("[REDACTED]");
    expect(lines[0]).not.toContain(fakeGhp);

    const silentLines: string[] = [];
    createLogger("silent", (line) => silentLines.push(line)).error("boom");
    expect(silentLines).toHaveLength(0);
  });
});

describe("locks", () => {
  it("serializes per-key work FIFO, survives rejections, and evicts idle keys", async () => {
    const manager = new SessionLockManager();
    const order: string[] = [];

    const p1 = manager.runExclusive("s1", async () => {
      order.push("1-start");
      await new Promise((r) => setTimeout(r, 20));
      order.push("1-end");
      return "ok1";
    });
    const p2 = manager
      .runExclusive("s1", async () => {
        order.push("2-fail");
        throw new Error("boom");
      })
      .catch(() => "caught");
    const p3 = manager.runExclusive("s1", async () => {
      order.push("3-start");
      return "ok3";
    });

    expect(await Promise.all([p1, p2, p3])).toEqual(["ok1", "caught", "ok3"]);
    expect(order).toEqual(["1-start", "1-end", "2-fail", "3-start"]);
    expect(manager.activeCount).toBe(0);
  });

  it("enforces timeout and AbortSignal cancellation without unhandled late rejections", async () => {
    expect(await withTimeout(Promise.resolve(42), 100, "fast")).toBe(42);
    const lateReject = new Promise<string>((_resolve, reject) => {
      setTimeout(() => reject(new Error("late")), 40);
    });
    await expect(withTimeout(lateReject, 10, "slow")).rejects.toThrow("slow timed out");

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      withTimeout(new Promise(() => {}), 5_000, "pre", preAborted.signal)
    ).rejects.toThrow("pre aborted");

    const midAbort = new AbortController();
    const pending = withTimeout(new Promise(() => {}), 5_000, "mid", midAbort.signal);
    const start = performance.now();
    setTimeout(() => midAbort.abort(), 15);
    await expect(pending).rejects.toThrow("mid aborted");
    expect(performance.now() - start).toBeLessThan(1_000);

    await new Promise((r) => setTimeout(r, 60));
  });
});
