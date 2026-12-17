import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { loadOrBootstrapConfig } from "../../src/config.js";
import { activate, createPlugin } from "../../src/plugin.js";
import { hashSessionId } from "../../src/store.js";
import type {
  ContextHookEvent,
  EnvContext,
  HostContext,
  PluginCommandDefinition,
  PromptHookEvent,
} from "../../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "octc-int-"));
  tempDirs.push(dir);
  return dir;
}

interface CapturedCall {
  readonly system: string;
  readonly user: string;
  readonly authorization: string;
}

async function startMockServer(handler?: (reqBody: CapturedCall) => Promise<string> | string) {
  const calls: CapturedCall[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const call: CapturedCall = {
          system: parsed.messages[0]?.content ?? "",
          user: parsed.messages[1]?.content ?? "",
          authorization: req.headers.authorization ?? "",
        };
        calls.push(call);
        const text = handler ? await handler(call) : `EN:${calls.length}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: text } }] })
        );
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const endpoint = ["http://", "127.0.0.1:", String(port), "/v1/chat/completions"].join("");
  return {
    endpoint,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function createFakeHost(
  overrides: {
    sessionGet?: (sessionID: string) => Promise<unknown>;
    sessionContext?: (sessionID: string) => Promise<unknown>;
    agentGet?: (agentID: string) => Promise<unknown>;
    eventStream?: (signal: AbortSignal) => AsyncIterable<unknown>;
  } = {}
) {
  let promptCb: ((event: PromptHookEvent) => Promise<void> | void) | undefined;
  let contextCb: ((event: ContextHookEvent) => Promise<void> | void) | undefined;
  let compactionCb: ((event: ContextHookEvent) => Promise<void> | void) | undefined;
  const commands = new Map<string, PluginCommandDefinition>();
  const syntheticMessages: string[] = [];
  let disposedHooks = 0;

  const ctx: HostContext = {
    location: { directory: "/project" },
    session: {
      hook: (async (name: string, cb: unknown) => {
        if (name === "prompt") promptCb = cb as typeof promptCb;
        if (name === "context") contextCb = cb as typeof contextCb;
        if (name === "compaction") compactionCb = cb as typeof compactionCb;
        return {
          dispose: () => {
            disposedHooks++;
          },
        };
      }) as HostContext["session"]["hook"],
      get: overrides.sessionGet
        ? ({ sessionID }) =>
            overrides.sessionGet ? overrides.sessionGet(sessionID) : Promise.resolve(undefined)
        : undefined,
      context: overrides.sessionContext
        ? ({ sessionID }) =>
            overrides.sessionContext
              ? overrides.sessionContext(sessionID)
              : Promise.resolve(undefined)
        : undefined,
      synthetic: async ({ text }) => {
        syntheticMessages.push(text);
      },
    },
    agent: overrides.agentGet
      ? {
          get: ({ agentID }) =>
            overrides.agentGet ? overrides.agentGet(agentID) : Promise.resolve(undefined),
        }
      : undefined,
    event: overrides.eventStream
      ? {
          subscribe: ({ signal }) => {
            const stream = overrides.eventStream?.(signal);
            if (!stream) {
              return {
                [Symbol.asyncIterator]: () => ({
                  next: async () => ({ value: undefined, done: true }),
                }),
              };
            }
            return stream;
          },
        }
      : undefined,
    command: {
      transform: async (cb) => {
        cb({ add: (def) => commands.set(def.name, def) });
        return {
          dispose: () => {
            disposedHooks++;
          },
        };
      },
    },
  };

  return {
    ctx,
    getPromptCb: () => promptCb,
    getContextCb: () => contextCb,
    getCompactionCb: () => compactionCb,
    commands,
    syntheticMessages,
    getDisposedHooks: () => disposedHooks,
  };
}

function countMsgTags(userPayload: string): number {
  const matches = userPayload.match(/<msg index="\d+">/g);
  return matches ? matches.length : 0;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("plugin integration (S1, S2, S3, S11, S12, S13, S15, S16, S17)", () => {
  it("tracks exact 0,1,2,3,4,5,5,5 raw history, skips slashes/code-only/dups, and runs /tc-status", async () => {
    const server = await startMockServer();
    const home = await makeTempDir();
    const stateDir = await makeTempDir();
    const cfgPath = join(home, "cfg.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        enabled: true,
        endpoint: server.endpoint,
        model: "mock",
        apiKeyEnv: "  sk-direct-test-key  ",
        historySize: 5,
        logLevel: "silent",
      }),
      "utf8"
    );

    const envCtx: EnvContext = {
      platform: "linux",
      home,
      env: { OPENCODE_TRANSCREATE_CONFIG: cfgPath },
    };
    const host = createFakeHost();
    const loaded = await loadOrBootstrapConfig(envCtx);
    const dispose = await activate(host.ctx, loaded, { envCtx, stateDir });

    try {
      const promptCb = host.getPromptCb();
      expect(promptCb).toBeDefined();

      // Slashes & code-only skipped and never consume history slots
      const slashEvent: PromptHookEvent = {
        sessionID: "ses1",
        messageID: "slash",
        prompt: { text: "/compact" },
      };
      await promptCb?.(slashEvent);
      expect(slashEvent.prompt?.text).toBe("/compact");

      const codeOnlyEvent: PromptHookEvent = {
        sessionID: "ses1",
        messageID: "code1",
        prompt: { text: "```ts\nconst x = 1;\n```" },
      };
      await promptCb?.(codeOnlyEvent);
      expect(server.calls).toHaveLength(0);

      for (let i = 1; i <= 8; i++) {
        const ev: PromptHookEvent = {
          sessionID: "ses1",
          messageID: `m${i}`,
          prompt: { text: `Pesan bahasa Indonesia nomor ${i}` },
        };
        await promptCb?.(ev);
        expect(ev.prompt?.text).toBe(`EN:${i}`);
      }

      // Duplicate messageID is ignored
      await promptCb?.({
        sessionID: "ses1",
        messageID: "m8",
        prompt: { text: "Duplikat" },
      });
      expect(server.calls).toHaveLength(8);
      expect(server.calls.map((c) => countMsgTags(c.user))).toEqual([0, 1, 2, 3, 4, 5, 5, 5]);
      expect(server.calls[0]?.user).toContain("<empty/>");
      // Confirm raw Indonesian (not translated EN:*) is sent in history
      expect(server.calls[7]?.user).toContain("Pesan bahasa Indonesia nomor 3");
      expect(server.calls[7]?.user).not.toContain("Pesan bahasa Indonesia nomor 2");
      expect(server.calls[7]?.user).not.toContain("EN:3");
      expect(server.calls.every((c) => c.authorization === "Bearer sk-direct-test-key")).toBe(true);

      // Zero-token status command
      await host.commands.get("tc-status")?.execute({ sessionID: "ses1" });
      expect(host.syntheticMessages[0]).toContain("status: active");
      expect(host.syntheticMessages[0]).toContain("historySize: 5");
      expect(host.syntheticMessages[0]).toContain("apiKey: (set)");
      expect(host.syntheticMessages[0]).not.toContain("sk-direct-test-key");
    } finally {
      await dispose();
      await dispose(); // idempotent
      await server.close();
    }
    expect(host.getDisposedHooks()).toBeGreaterThanOrEqual(3);
  });

  it("handles cold-cache session.context fallback, subagent/excluded guards, contracts, and dryRun", async () => {
    const server = await startMockServer(async () => "Translated prompt");
    const home = await makeTempDir();
    const stateDir = await makeTempDir();
    const cfgPath = join(home, "cfg.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        enabled: true,
        dryRun: true,
        endpoint: server.endpoint,
        model: "mock",
        apiKeyEnv: "",
        excludeAgents: ["commiter"],
        logLevel: "silent",
      }),
      "utf8"
    );
    const envCtx: EnvContext = {
      platform: "linux",
      home,
      env: { OPENCODE_TRANSCREATE_CONFIG: cfgPath },
    };

    const host = createFakeHost({
      sessionGet: async (sid) => (sid === "child-s" ? { parentID: "root-s" } : { agent: "build" }),
      agentGet: async (aid) => ({ mode: aid === "scout" ? "subagent" : "primary" }),
      sessionContext: async () => [
        { id: "u1", type: "user", text: "Riwayat lama 1" },
        { id: "a1", type: "assistant", text: "Assistant noise" },
        { id: "sy1", type: "synthetic", text: "Synthetic noise" },
        { id: "u2", type: "user", text: "/help" },
        { id: "u3", type: "user", text: "Riwayat lama 2" },
      ],
    });
    const dispose = await activate(host.ctx, await loadOrBootstrapConfig(envCtx), {
      envCtx,
      stateDir,
    });

    try {
      // dryRun must NOT mutate prompt
      const rootEv: PromptHookEvent = {
        sessionID: "root-s",
        messageID: "m10",
        prompt: { text: "Lanjutkan yang tadi" },
      };
      await host.getPromptCb()?.(rootEv);
      expect(rootEv.prompt?.text).toBe("Lanjutkan yang tadi");
      expect(server.calls).toHaveLength(1);
      expect(server.calls[0]?.user).toContain("Riwayat lama 1");
      expect(server.calls[0]?.user).toContain("Riwayat lama 2");
      expect(server.calls[0]?.user).not.toContain("Assistant noise");
      expect(server.calls[0]?.user).not.toContain("Synthetic noise");
      expect(server.calls[0]?.user).not.toContain("/help");

      // Skip child session, subagent mode, commiter, automation, explicit opt-out
      await host.getPromptCb()?.({
        sessionID: "child-s",
        messageID: "c1",
        prompt: { text: "halo" },
      });
      await host.getPromptCb()?.({
        sessionID: "root-s",
        messageID: "s1",
        agent: "scout",
        prompt: { text: "halo" },
      });
      await host.getPromptCb()?.({
        sessionID: "root-s",
        messageID: "e1",
        agent: "commiter",
        prompt: { text: "halo" },
      });
      await host.getPromptCb()?.({
        sessionID: "root-s",
        messageID: "au1",
        metadata: { automation: true },
        prompt: { text: "halo" },
      });
      expect(server.calls).toHaveLength(1);

      // Context & compaction contract injection + coexistence + dedup
      const rootSys: ContextHookEvent = {
        sessionID: "root-s",
        system: [{ type: "text", text: "existing plugin" }],
      };
      await host.getContextCb()?.(rootSys);
      await host.getCompactionCb()?.(rootSys);
      expect(rootSys.system).toHaveLength(2);
      expect(rootSys.system?.[1]?.text).toContain("(root)");
      expect(rootSys.system?.[1]?.text).toContain("Indonesian");

      const subSys: ContextHookEvent = { sessionID: "child-s", system: [] };
      await host.getContextCb()?.(subSys);
      expect(subSys.system?.[0]?.text).toContain("(subagent)");
      expect(subSys.system?.[0]?.text).not.toContain("Indonesian");
    } finally {
      await dispose();
      await server.close();
    }
  });

  it("serializes concurrent prompts, handles session.deleted cleanup, and aborts cleanly on dispose", async () => {
    const server = await startMockServer(async (call) => {
      await new Promise((r) => setTimeout(r, 25));
      return `OK:${countMsgTags(call.user)}`;
    });
    const home = await makeTempDir();
    const stateDir = await makeTempDir();
    const cfgPath = join(home, "cfg.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        enabled: true,
        endpoint: server.endpoint,
        model: "mock",
        apiKeyEnv: "",
        logLevel: "silent",
      }),
      "utf8"
    );
    const envCtx: EnvContext = {
      platform: "linux",
      home,
      env: { OPENCODE_TRANSCREATE_CONFIG: cfgPath },
    };

    let pushDeleted: ((sid: string) => void) | undefined;
    const host = createFakeHost({
      eventStream: (signal) => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise((resolve) => {
                if (signal.aborted) {
                  resolve({ value: undefined, done: true });
                  return;
                }
                const onAbort = () => resolve({ value: undefined, done: true });
                signal.addEventListener("abort", onAbort, { once: true });
                pushDeleted = (sid: string) => {
                  signal.removeEventListener("abort", onAbort);
                  resolve({
                    value: { type: "session.deleted", data: { sessionID: sid } },
                    done: false,
                  });
                };
              }),
          };
        },
      }),
    });

    const plugin = createPlugin({ envCtx, stateDir });
    const dispose = await plugin.setup(host.ctx);

    const e1: PromptHookEvent = { sessionID: "race", messageID: "r1", prompt: { text: "Satu" } };
    const e2: PromptHookEvent = { sessionID: "race", messageID: "r2", prompt: { text: "Dua" } };
    await Promise.all([host.getPromptCb()?.(e1), host.getPromptCb()?.(e2)]);
    expect(e1.prompt?.text).toBe("OK:0");
    expect(e2.prompt?.text).toBe("OK:1");

    const sessionFile = join(stateDir, "sessions", `${hashSessionId("race")}.json`);
    expect(await readFile(sessionFile, "utf8")).toContain("Satu");

    pushDeleted?.("race");
    await new Promise((r) => setTimeout(r, 40));
    await expect(readFile(sessionFile, "utf8")).rejects.toThrow();

    await dispose();
    await server.close();
  });

  it("handles CLI init, --local, --force, symlink refusal, and invalid flags (S17)", async () => {
    const home = await makeTempDir();
    const cwd = await makeTempDir();
    const envCtx: EnvContext = {
      platform: "linux",
      home,
      env: { XDG_CONFIG_HOME: join(home, "xdg") },
    };

    expect((await runCli(["--help"], envCtx, cwd)).exitCode).toBe(0);
    expect((await runCli(["bogus"], envCtx, cwd)).exitCode).toBe(1);
    expect((await runCli(["init", "--unknown"], envCtx, cwd)).exitCode).toBe(1);

    const local1 = await runCli(["init", "--local"], envCtx, cwd);
    expect(local1.exitCode).toBe(0);
    expect(local1.stdout).toContain("Created");

    const local2 = await runCli(["init", "--local"], envCtx, cwd);
    expect(local2.exitCode).toBe(0);
    expect(local2.stdout).toContain("already exists");

    const localForce = await runCli(["init", "--local", "--force"], envCtx, cwd);
    expect(localForce.exitCode).toBe(0);
    expect(localForce.stdout).toContain("Created");

    const globalLinkDir = join(home, "xdg", "opencode");
    const linkTarget = join(cwd, "other.json");
    await writeFile(linkTarget, "{}", "utf8");
    await runCli(["init"], envCtx, cwd); // ensures dir exists
    const linkPath = join(globalLinkDir, "opencode-transcreate.json");
    await rm(linkPath, { force: true });
    await symlink(linkTarget, linkPath);
    const refused = await runCli(["init", "--force"], envCtx, cwd);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Refusing");
  });

  it("supports same-language contract-only mode without prompt hook or event subscription", async () => {
    const home = await makeTempDir();
    const stateDir = await makeTempDir();
    const cfgPath = join(home, "cfg.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        enabled: true,
        defaultLang: "English",
        targetLang: "english",
        endpoint: "",
        model: "",
        logLevel: "silent",
      }),
      "utf8"
    );
    const envCtx: EnvContext = {
      platform: "linux",
      home,
      env: { OPENCODE_TRANSCREATE_CONFIG: cfgPath },
    };

    let subscribed = false;
    const host = createFakeHost({
      eventStream: () => {
        subscribed = true;
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: undefined, done: true }),
          }),
        };
      },
    });
    const dispose = await activate(host.ctx, await loadOrBootstrapConfig(envCtx), {
      envCtx,
      stateDir,
    });
    try {
      expect(host.getPromptCb()).toBeUndefined();
      expect(subscribed).toBe(false);
      await host.commands.get("tc-status")?.execute({ sessionID: "ses-same" });
      expect(host.syntheticMessages[0]).toContain("contract-only (same language)");

      const sysEvent: ContextHookEvent = { sessionID: "ses-same", system: [] };
      await host.getContextCb()?.(sysEvent);
      expect(sysEvent.system?.[0]?.text).toContain("(root)");
    } finally {
      await dispose();
    }
  });

  it("rolls back registered hooks when a later hook registration fails", async () => {
    const home = await makeTempDir();
    const stateDir = await makeTempDir();
    const cfgPath = join(home, "cfg.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        enabled: true,
        endpoint: ["https://", "api.invalid/v1/chat/completions"].join(""),
        model: "fast",
        apiKeyEnv: "",
        logLevel: "silent",
      }),
      "utf8"
    );
    const envCtx: EnvContext = {
      platform: "linux",
      home,
      env: { OPENCODE_TRANSCREATE_CONFIG: cfgPath },
    };

    const disposed: string[] = [];
    const ctx: HostContext = {
      location: { directory: "/project" },
      session: {
        hook: (async (name: string) => {
          if (name === "compaction") {
            throw new Error("compaction hook failed");
          }
          return {
            dispose: () => {
              disposed.push(name);
            },
          };
        }) as HostContext["session"]["hook"],
        synthetic: async () => {},
      },
      command: {
        transform: async () => ({
          dispose: () => {
            disposed.push("command");
          },
        }),
      },
    };

    await expect(
      activate(ctx, await loadOrBootstrapConfig(envCtx), { envCtx, stateDir })
    ).rejects.toThrow("compaction hook failed");
    expect(disposed.sort()).toEqual(["command", "context", "prompt"]);
  });

  it("handles inactive bootstrap, fail-open warnings, command failure, and agent-only contract hook", async () => {
    const home = await makeTempDir();
    const stateDir = await makeTempDir();
    const logs: string[] = [];

    // Inactive fresh bootstrap registers only /tc-status
    const inactiveEnv: EnvContext = {
      platform: "linux",
      home,
      env: { XDG_CONFIG_HOME: join(home, "xdg") },
    };
    const inactiveHost = createFakeHost();
    const inactiveDispose = await activate(
      inactiveHost.ctx,
      await loadOrBootstrapConfig(inactiveEnv),
      {
        envCtx: inactiveEnv,
        stateDir,
        writeStderr: (line) => logs.push(line),
      }
    );
    expect(inactiveHost.getPromptCb()).toBeUndefined();
    await inactiveHost.commands.get("tc-status")?.execute({ sessionID: "s0" });
    expect(inactiveHost.syntheticMessages[0]).toContain("status: inactive");
    await inactiveDispose();
    await inactiveDispose();

    // Failing upstream endpoint triggers fail-open warning; failing command registration does not break setup
    const cfgPath = join(home, "fail.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        enabled: true,
        endpoint: ["https://", "fail.invalid/v1/chat/completions"].join(""),
        model: "fast",
        apiKeyEnv: "sk-fail-secret",
        logLevel: "warn",
      }),
      "utf8"
    );
    const failEnv: EnvContext = {
      platform: "linux",
      home,
      env: { OPENCODE_TRANSCREATE_CONFIG: cfgPath },
    };
    const failHost = createFakeHost({
      agentGet: async () => ({ mode: "subagent" }),
    });
    const failCtx: HostContext = {
      ...failHost.ctx,
      command: {
        transform: async () => {
          throw new Error("command boom");
        },
      },
    };
    const failDispose = await activate(failCtx, await loadOrBootstrapConfig(failEnv), {
      envCtx: failEnv,
      stateDir,
      fetchImpl: async () => new Response("err", { status: 503 }),
      writeStderr: (line) => logs.push(line),
    });
    try {
      const ev: PromptHookEvent = {
        sessionID: "sf",
        messageID: "mf1",
        prompt: { text: "Coba tes" },
      };
      await failHost.getPromptCb()?.(ev);
      expect(ev.prompt?.text).toBe("Coba tes");
      expect(logs.some((l) => l.includes("prompt.fail_open"))).toBe(true);
      expect(logs.some((l) => l.includes("command.register_failed"))).toBe(true);
      expect(logs.join("\n")).not.toContain("sk-fail-secret");

      // Contract hook with agent only (no sessionID)
      const agentOnlySys: ContextHookEvent = { agent: "scout", system: [] };
      await failHost.getContextCb()?.(agentOnlySys);
      expect(agentOnlySys.system?.[0]?.text).toContain("(subagent)");
    } finally {
      await failDispose();
    }
  });
});
