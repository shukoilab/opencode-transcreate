import { mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_MODE_CACHE_MAX,
  AGENT_MODE_CACHE_TTL_MS,
  DEFAULT_CONFIG_TEMPLATE,
  MAX_SESSION_FILE_BYTES,
  MS_PER_DAY,
  TEMP_FILE_TTL_MS,
} from "../../src/constants.js";
import {
  AgentModeResolver,
  getFastSkipReason,
  inspectHostSession,
  isExcludedAgent,
  isSameLanguage,
} from "../../src/guards.js";
import { createLogger } from "../../src/logger.js";
import { hashSessionId, SessionHistoryStore } from "../../src/store.js";
import type { HostContext, TranscreateConfig } from "../../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "octc-sg-"));
  tempDirs.push(dir);
  return dir;
}

const baseConfig: TranscreateConfig = {
  ...DEFAULT_CONFIG_TEMPLATE,
  enabled: true,
  endpoint: "https://api.example.com/v1/chat/completions",
  model: "fast",
  skipPrefixes: ["/"],
  excludeAgents: ["commiter"],
};

const silentLogger = createLogger("silent");

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("SessionHistoryStore (S2, S14, S16)", () => {
  it("keeps bounded raw user window, deduplicates IDs, and enforces LRU cap", async () => {
    const dir = await makeTempDir();
    const store = new SessionHistoryStore({
      sessionsDir: dir,
      maxPerSession: 5,
      maxSessions: 2,
      sessionTtlDays: 30,
      logger: silentLogger,
    });

    for (let i = 1; i <= 7; i++) {
      expect(await store.append("s1", { messageID: `m${i}`, rawText: `msg-${i}`, ts: i })).toBe(
        true
      );
    }
    expect(await store.append("s1", { messageID: "m7", rawText: "dup", ts: 8 })).toBe(false);
    expect(await store.hasMessage("s1", "m7")).toBe(true);

    const entries = await store.getEntries("s1");
    expect(entries.map((e) => e.rawText)).toEqual(["msg-3", "msg-4", "msg-5", "msg-6", "msg-7"]);

    await store.append("s2", { messageID: "a", rawText: "s2", ts: 1 });
    await store.append("s3", { messageID: "b", rawText: "s3", ts: 2 });
    expect(store.cachedSessionCount).toBe(2);
  });

  it("reloads and merges concurrent daemon writes on the same sessionID", async () => {
    const dir = await makeTempDir();
    const opts = {
      sessionsDir: dir,
      maxPerSession: 5,
      maxSessions: 10,
      sessionTtlDays: 30,
      logger: silentLogger,
    };
    const daemonA = new SessionHistoryStore(opts);
    const daemonB = new SessionHistoryStore(opts);

    await daemonA.append("shared", { messageID: "m1", rawText: "from-A", ts: 10 });
    await new Promise((r) => setTimeout(r, 15));
    await daemonB.append("shared", { messageID: "m2", rawText: "from-B", ts: 20 });

    const seenByA = await daemonA.getEntries("shared");
    expect(seenByA.map((e) => e.rawText)).toEqual(["from-A", "from-B"]);
  });

  it("rejects symlink session files, handles corrupt JSON, deletes sessions, and prunes TTL/max/tmp", async () => {
    const dir = await makeTempDir();
    const store = new SessionHistoryStore({
      sessionsDir: dir,
      maxPerSession: 5,
      maxSessions: 2,
      sessionTtlDays: 1,
      logger: silentLogger,
      now: () => 1_000_000_000,
    });

    const victimPath = join(dir, `${hashSessionId("sym")}.json`);
    const target = join(dir, "real.txt");
    await writeFile(target, "keep", "utf8");
    await symlink(target, victimPath);
    expect(await store.append("sym", { messageID: "x", rawText: "hi", ts: 1 })).toBe(true);

    const corruptPath = join(dir, `${hashSessionId("bad")}.json`);
    await writeFile(corruptPath, "{not-json", "utf8");
    expect(await store.getEntries("bad")).toEqual([]);

    const foreignJson = join(dir, "notes.json");
    await writeFile(foreignJson, '{"keep":true}', "utf8");

    const nowSec = 1_000_000_000 / 1000;
    const oldTmp = join(dir, "orphan.tmp");
    const freshTmp = join(dir, "fresh.tmp");
    const expiredJson = join(dir, `${hashSessionId("old")}.json`);
    const keep1 = join(dir, `${hashSessionId("k1")}.json`);
    const keep2 = join(dir, `${hashSessionId("k2")}.json`);
    const keep3 = join(dir, `${hashSessionId("k3")}.json`);

    await writeFile(oldTmp, "x", "utf8");
    await writeFile(freshTmp, "x", "utf8");
    await writeFile(expiredJson, '{"version":1,"entries":[]}', "utf8");
    await writeFile(keep1, '{"version":1,"entries":[]}', "utf8");
    await writeFile(keep2, '{"version":1,"entries":[]}', "utf8");
    await writeFile(keep3, '{"version":1,"entries":[]}', "utf8");

    await utimes(
      oldTmp,
      nowSec - (TEMP_FILE_TTL_MS / 1000 + 60),
      nowSec - (TEMP_FILE_TTL_MS / 1000 + 60)
    );
    await utimes(freshTmp, nowSec, nowSec);
    await utimes(expiredJson, nowSec - (MS_PER_DAY / 1000 + 60), nowSec - (MS_PER_DAY / 1000 + 60));
    await utimes(foreignJson, nowSec - (MS_PER_DAY / 1000 + 60), nowSec - (MS_PER_DAY / 1000 + 60));
    await utimes(keep1, nowSec - 300, nowSec - 300);
    await utimes(keep2, nowSec - 200, nowSec - 200);
    await utimes(keep3, nowSec - 100, nowSec - 100);

    const removed = await store.prune();
    // oldTmp + expiredJson + oldest keep1 & keep2 (corruptPath + keep3 remain to satisfy maxSessions=2)
    // foreign non-SHA256 notes.json MUST NOT be deleted
    expect(removed).toBe(4);
    const remaining = await readdir(dir);
    expect(remaining).toContain("notes.json");
    expect(remaining).toContain("fresh.tmp");
    expect(remaining).toContain(`${hashSessionId("k3")}.json`);
    expect(remaining).not.toContain("orphan.tmp");
    expect(remaining).not.toContain(`${hashSessionId("old")}.json`);
    expect(remaining).not.toContain(`${hashSessionId("k1")}.json`);
    expect(remaining).not.toContain(`${hashSessionId("k2")}.json`);

    await store.deleteSession("k3");
    expect(await readdir(dir)).not.toContain(`${hashSessionId("k3")}.json`);

    // Oversized & wrong-shape session files fail soft to empty
    const oversizedPath = join(dir, `${hashSessionId("big")}.json`);
    await writeFile(oversizedPath, " ".repeat(MAX_SESSION_FILE_BYTES + 16), "utf8");
    expect(await store.getEntries("big")).toEqual([]);
    const wrongShapePath = join(dir, `${hashSessionId("shape")}.json`);
    await writeFile(wrongShapePath, '{"entries":"nope"}', "utf8");
    expect(await store.getEntries("shape")).toEqual([]);

    // Aborted signal exits prune early
    const aborted = new AbortController();
    aborted.abort();
    expect(await store.prune(aborted.signal)).toBe(0);
  });

  it("persists deduplicated batches atomically via appendBatch and bounds to maxPerSession", async () => {
    const dir = await makeTempDir();
    const store = new SessionHistoryStore({
      sessionsDir: dir,
      maxPerSession: 5,
      maxSessions: 10,
      sessionTtlDays: 30,
      logger: silentLogger,
    });

    expect(await store.appendBatch("batch-s", [])).toBe(0);
    const added = await store.appendBatch("batch-s", [
      { messageID: "b1", rawText: "one", ts: 1 },
      { messageID: "b2", rawText: "two", ts: 2 },
      { messageID: "b3", rawText: "three", ts: 3 },
      { messageID: "b4", rawText: "four", ts: 4 },
      { messageID: "b5", rawText: "five", ts: 5 },
      { messageID: "b6", rawText: "six", ts: 6 },
    ]);
    expect(added).toBe(6);
    expect(await store.appendBatch("batch-s", [{ messageID: "b6", rawText: "dup", ts: 7 }])).toBe(
      0
    );

    const entries = await store.getEntries("batch-s");
    expect(entries.map((e) => e.rawText)).toEqual(["two", "three", "four", "five", "six"]);
  });
});

describe("guards (S3, S11)", () => {
  it("skips empty, non-string, oversized, prefixes, same-language, and metadata flags", () => {
    expect(isSameLanguage("English", " english ")).toBe(true);
    expect(getFastSkipReason("hi", undefined, { ...baseConfig, targetLang: "Indonesian" })).toBe(
      "same_language"
    );
    expect(getFastSkipReason(123, undefined, baseConfig)).toBe("non_string_prompt");
    expect(getFastSkipReason("   ", undefined, baseConfig)).toBe("empty_prompt");
    expect(getFastSkipReason("x".repeat(baseConfig.maxChars + 1), undefined, baseConfig)).toBe(
      "exceeds_max_chars"
    );
    expect(getFastSkipReason("/compact", undefined, baseConfig)).toBe("skip_prefix");
    expect(getFastSkipReason("halo", { automation: { id: "1" } }, baseConfig)).toBe(
      "automation_metadata"
    );
    expect(getFastSkipReason("halo", { skipTranscreate: true }, baseConfig)).toBe(
      "explicit_skip_metadata"
    );
    expect(getFastSkipReason("halo", undefined, baseConfig)).toBeNull();
    expect(isExcludedAgent("COMMITER", baseConfig)).toBe(true);
    expect(isExcludedAgent("build", baseConfig)).toBe(false);
  });

  it("inspects parentID/agent envelopes and caches subagent mode without caching errors", async () => {
    let agentCalls = 0;
    let shouldFail = true;
    const ctx: HostContext = {
      session: {
        hook: async () => ({ dispose: () => {} }),
        get: async ({ sessionID }) =>
          sessionID === "child"
            ? { data: { parentID: "root", agent: "explore" } }
            : { agent: "build" },
      },
      agent: {
        get: async ({ agentID }) => {
          agentCalls++;
          if (shouldFail) throw new Error("transient");
          return { data: { mode: agentID === "scout" ? "subagent" : "primary" } };
        },
      },
    };

    expect(await inspectHostSession(ctx, "child")).toEqual({ isChild: true, agent: "explore" });
    expect(await inspectHostSession(ctx, "root")).toEqual({ isChild: false, agent: "build" });

    const resolver = new AgentModeResolver();
    expect(await resolver.isSubagent(ctx, "scout", "/repo")).toBe(false);
    shouldFail = false;
    expect(await resolver.isSubagent(ctx, "scout", "/repo")).toBe(true);
    expect(await resolver.isSubagent(ctx, "scout", "/repo")).toBe(true);
    expect(agentCalls).toBe(2);
    resolver.clear();

    // Respects AbortSignal immediately and expires/evicts cache entries
    const aborted = new AbortController();
    aborted.abort();
    expect(await inspectHostSession(ctx, "child", aborted.signal)).toEqual({
      isChild: false,
      agent: undefined,
    });
    expect(await resolver.isSubagent(ctx, "scout", "/repo", aborted.signal)).toBe(false);

    let nowMs = 1_000;
    let ttlCalls = 0;
    const ttlCtx: HostContext = {
      session: { hook: async () => ({ dispose: () => {} }) },
      agent: {
        get: async () => {
          ttlCalls++;
          return { mode: "subagent" };
        },
      },
    };
    const ttlResolver = new AgentModeResolver(() => nowMs);
    expect(await ttlResolver.isSubagent(ttlCtx, "a0", "/repo")).toBe(true);
    nowMs += AGENT_MODE_CACHE_TTL_MS + 1;
    expect(await ttlResolver.isSubagent(ttlCtx, "a0", "/repo")).toBe(true);
    expect(ttlCalls).toBe(2);
    for (let i = 1; i <= AGENT_MODE_CACHE_MAX + 5; i++) {
      await ttlResolver.isSubagent(ttlCtx, `a${i}`, "/repo");
    }
    ttlResolver.clear();
  });
});
