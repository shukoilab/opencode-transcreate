import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadOrBootstrapConfig,
  parseSafeJsonObject,
  validateConfigText,
  validateEndpoint,
  writeConfigTemplateAtomic,
} from "../../src/config.js";
import { API_KEY_MAX_LEN, MAX_CONFIG_BYTES } from "../../src/constants.js";
import type { EnvContext } from "../../src/types.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "octc-cfg-"));
  tempDirs.push(dir);
  return dir;
}

function makeEnv(home: string, extra: Record<string, string | undefined> = {}): EnvContext {
  return {
    platform: "linux",
    home,
    env: { XDG_CONFIG_HOME: join(home, "xdg"), ...extra },
  };
}

function buildUrl(scheme: string, host: string, pathPart: string): string {
  return [scheme, ":", "//", host, pathPart].join("");
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("config validation (S8)", () => {
  it("strips UTF-8 BOM and rejects prototype pollution keys", () => {
    const bom = parseSafeJsonObject('\uFEFF{"enabled":false,"unknownKey":1}');
    expect(bom.ok).toBe(true);
    if (bom.ok) {
      expect(bom.unknownKeys).toEqual(["unknownKey"]);
      expect(bom.data.enabled).toBe(false);
    }

    expect(parseSafeJsonObject('{"__proto__":{"polluted":true}}').ok).toBe(false);
    expect(parseSafeJsonObject('{"constructor":{}}').ok).toBe(false);
    expect(parseSafeJsonObject("[]").ok).toBe(false);
    expect(parseSafeJsonObject("{broken").ok).toBe(false);
  });

  it("enforces HTTPS for non-loopback, allows loopback HTTP, and warns on embedded URL creds", () => {
    expect(validateEndpoint("", false).ok).toBe(false);
    expect(validateEndpoint(buildUrl("ftp", "host.invalid", ""), false).ok).toBe(false);
    expect(validateEndpoint(buildUrl("http", "api.invalid", "/v1/chat"), false).ok).toBe(false);
    expect(validateEndpoint(buildUrl("http", "api.invalid", "/v1/chat"), true).ok).toBe(true);
    expect(validateEndpoint(buildUrl("http", "127.0.0.1:8080", "/v1/chat"), false).ok).toBe(true);
    expect(validateEndpoint(buildUrl("http", "localhost:8080", "/v1/chat"), false).ok).toBe(true);
    const withCreds = validateEndpoint(buildUrl("https", "u:p@api.invalid", "/v1"), false);
    expect(withCreds.ok).toBe(true);
    if (withCreds.ok) {
      expect(withCreds.warning).toContain("embedded credentials");
      expect(withCreds.warning).not.toContain("u:p");
    }
  });

  it("clamps historySize floor to 5, validates apiKey/langs/arrays, and requires endpoint+model", () => {
    const endpoint = buildUrl("https", "api.invalid", "/v1/chat");
    const res = validateConfigText(
      JSON.stringify({
        enabled: true,
        endpoint,
        model: "fast-model",
        historySize: 2,
        timeoutMs: 100,
        maxChars: 999999,
        maxOutputRatio: 0.5,
        temperature: 2,
        maxTokens: 10,
        maxSessions: 1,
        sessionTtlDays: 999,
        logLevel: "verbose",
        skipPrefixes: ["/", "", "a".repeat(30), 123, "/"],
        excludeAgents: ["commiter", "scout"],
        extraField: true,
      })
    );
    expect(res.active).toBe(true);
    expect(res.config.historySize).toBe(5);
    expect(res.config.timeoutMs).toBe(1000);
    expect(res.config.maxChars).toBe(100000);
    expect(res.config.maxOutputRatio).toBe(1.5);
    expect(res.config.temperature).toBe(1);
    expect(res.config.maxTokens).toBe(128);
    expect(res.config.maxSessions).toBe(10);
    expect(res.config.sessionTtlDays).toBe(365);
    expect(res.config.logLevel).toBe("warn");
    expect(res.config.skipPrefixes).toEqual(["/"]);
    expect(res.warnings.some((w) => w.includes("extraField"))).toBe(true);

    const directKey = validateConfigText(
      JSON.stringify({
        enabled: true,
        endpoint,
        model: "m",
        apiKeyEnv: "  BAD-NAME!  ",
      })
    );
    expect(directKey.active).toBe(true);
    expect(directKey.config.apiKeyEnv).toBe("BAD-NAME!");

    const badKeyControl = validateConfigText(
      JSON.stringify({
        enabled: true,
        endpoint,
        model: "m",
        apiKeyEnv: "sk-secret\nnext",
      })
    );
    expect(badKeyControl.active).toBe(false);
    expect(badKeyControl.warnings.join(" ")).not.toContain("sk-secret");

    const badKeyTooLong = validateConfigText(
      JSON.stringify({
        enabled: true,
        endpoint,
        model: "m",
        apiKeyEnv: "k".repeat(API_KEY_MAX_LEN + 1),
      })
    );
    expect(badKeyTooLong.active).toBe(false);

    const badLang = validateConfigText(
      JSON.stringify({
        enabled: true,
        endpoint,
        model: "m",
        defaultLang: "Indo<script>",
      })
    );
    expect(badLang.active).toBe(false);

    const missingModel = validateConfigText(
      JSON.stringify({
        enabled: true,
        endpoint,
      })
    );
    expect(missingModel.active).toBe(false);

    const sameLangContractOnly = validateConfigText(
      JSON.stringify({
        enabled: true,
        defaultLang: "English",
        targetLang: "english",
        endpoint: "",
        model: "",
      })
    );
    expect(sameLangContractOnly.active).toBe(true);
    expect(sameLangContractOnly.warnings).toEqual([]);

    const invalidTypes = validateConfigText(
      JSON.stringify({
        enabled: "yes",
        dryRun: 1,
        defaultLang: 42,
        targetLang: "Bad\u0007Lang",
        model: 123,
        endpoint: 456,
        apiKeyEnv: 789,
        historySize: "five",
        temperature: "cold",
        skipPrefixes: "not-array",
      })
    );
    expect(invalidTypes.active).toBe(false);
    expect(invalidTypes.warnings.length).toBeGreaterThanOrEqual(8);

    const tooLongModel = validateConfigText(
      JSON.stringify({
        enabled: true,
        endpoint,
        model: "m".repeat(200),
      })
    );
    expect(tooLongModel.active).toBe(false);
  });
});

describe("config bootstrap & precedence (S13)", () => {
  it("handles 3 concurrent bootstrap calls atomically with mode 0o600", async () => {
    const home = await makeTempDir();
    const envCtx = makeEnv(home);

    const results = await Promise.all([
      loadOrBootstrapConfig(envCtx),
      loadOrBootstrapConfig(envCtx),
      loadOrBootstrapConfig(envCtx),
    ]);

    const createdCount = results.filter((r) => r.created).length;
    expect(createdCount).toBe(1);
    expect(results.every((r) => !r.active && r.path !== null)).toBe(true);

    const cfgPath = results[0]?.path ?? "";
    const fileStat = await stat(cfgPath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const parsed = JSON.parse(await readFile(cfgPath, "utf8")) as {
      enabled: boolean;
      historySize: number;
    };
    expect(parsed.enabled).toBe(false);
    expect(parsed.historySize).toBe(5);
  });

  it("applies env > project > global precedence and rejects symlink / oversized config", async () => {
    const home = await makeTempDir();
    const project = await makeTempDir();
    const envPath = join(home, "env.json");
    await writeFile(
      envPath,
      JSON.stringify({
        enabled: true,
        endpoint: buildUrl("https", "env.invalid", "/v1/chat"),
        model: "env-model",
      }),
      "utf8"
    );
    await writeFile(
      join(project, "opencode-transcreate.json"),
      JSON.stringify({
        enabled: true,
        endpoint: buildUrl("https", "proj.invalid", "/v1/chat"),
        model: "proj-model",
      }),
      "utf8"
    );

    const fromEnv = await loadOrBootstrapConfig(
      makeEnv(home, { OPENCODE_TRANSCREATE_CONFIG: envPath }),
      project
    );
    expect(fromEnv.source).toBe("env");
    expect(fromEnv.config.model).toBe("env-model");

    const fromProject = await loadOrBootstrapConfig(makeEnv(home), project);
    expect(fromProject.source).toBe("project");
    expect(fromProject.config.model).toBe("proj-model");

    const linkPath = join(home, "link.json");
    await symlink(envPath, linkPath);
    const refusedLink = await loadOrBootstrapConfig(
      makeEnv(home, { OPENCODE_TRANSCREATE_CONFIG: linkPath })
    );
    expect(refusedLink.active).toBe(false);
    expect(refusedLink.warnings[0]).toContain("symlink");
    expect(await writeConfigTemplateAtomic(linkPath, true)).toBe("refused");

    const hugePath = join(home, "huge.json");
    await writeFile(hugePath, " ".repeat(MAX_CONFIG_BYTES + 10), "utf8");
    const refusedHuge = await loadOrBootstrapConfig(
      makeEnv(home, { OPENCODE_TRANSCREATE_CONFIG: hugePath })
    );
    expect(refusedHuge.active).toBe(false);
    expect(refusedHuge.warnings[0]).toContain("oversized");

    // Existing dir target cannot be overwritten by writeConfigTemplateAtomic
    expect(await writeConfigTemplateAtomic(project, true)).toBe("refused");

    // Global symlink refusal during bootstrap
    const symHome = await makeTempDir();
    const symEnv = makeEnv(symHome);
    const globalDir = join(symHome, "xdg", "opencode");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(globalDir, { recursive: true });
    await symlink(envPath, join(globalDir, "opencode-transcreate.json"));
    const refusedGlobal = await loadOrBootstrapConfig(symEnv);
    expect(refusedGlobal.active).toBe(false);
    expect(refusedGlobal.warnings[0]).toContain("symlink");
  });
});
