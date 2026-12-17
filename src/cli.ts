#!/usr/bin/env node
/**
 * @purpose Lightweight zero-dependency CLI helper (`opencode-transcreate init [--local] [--force]`).
 * @rationale Lets users pre-create `opencode-transcreate.json` before starting OpenCode and prints a ready-to-copy `AGENTS.md` Language Contract snippet matching the template languages.
 * @invariants Never modifies `AGENTS.md` automatically; refuses symlinks; never overwrites an existing config unless `--force` is passed explicitly.
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeConfigTemplateAtomic } from "./config.js";
import { CONFIG_FILENAME, DEFAULT_CONFIG_TEMPLATE } from "./constants.js";
import { buildRootContract, buildTargetOnlyContract } from "./contract.js";
import { defaultEnvContext, resolveConfigDir } from "./paths.js";
import type { EnvContext } from "./types.js";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * @purpose Execute CLI arguments cleanly without side-effecting `process.exit`, enabling deterministic unit tests.
 * @param argv Arguments excluding node and script path.
 * @param envCtx Platform, env, and home snapshot.
 * @param cwd Current working directory for `--local`.
 * @returns Structured exit code and output strings.
 */
export async function runCli(
  argv: readonly string[],
  envCtx: EnvContext = defaultEnvContext(),
  cwd: string = process.cwd()
): Promise<CliResult> {
  const command = argv[0];
  if (!command || command === "--help" || command === "-h" || command === "help") {
    return {
      exitCode: 0,
      stdout: [
        "Usage: opencode-transcreate init [--local] [--force]",
        "",
        "Options:",
        `  --local   Create ./${CONFIG_FILENAME} in the current directory instead of the global OpenCode config directory`,
        "  --force   Overwrite an existing regular (non-symlink) config file with the default template",
      ].join("\n"),
      stderr: "",
    };
  }

  if (command !== "init") {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unknown command: ${command}. Run "opencode-transcreate --help" for usage.`,
    };
  }

  const flags = argv.slice(1);
  let isLocal = false;
  let force = false;
  for (const flag of flags) {
    if (flag === "--local") {
      isLocal = true;
    } else if (flag === "--force") {
      force = true;
    } else {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unknown flag: ${flag}. Supported flags: --local, --force`,
      };
    }
  }

  const targetPath = isLocal
    ? join(cwd, CONFIG_FILENAME)
    : join(resolveConfigDir(envCtx), CONFIG_FILENAME);

  try {
    const outcome = await writeConfigTemplateAtomic(targetPath, force);
    if (outcome === "refused") {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Refusing to write non-regular or symlink path: ${targetPath}`,
      };
    }
    if (outcome === "exists") {
      return {
        exitCode: 0,
        stdout: `Config already exists: ${targetPath}\nPass --force to overwrite with the default template.`,
        stderr: "",
      };
    }

    const snippet = [
      buildRootContract(DEFAULT_CONFIG_TEMPLATE.defaultLang, DEFAULT_CONFIG_TEMPLATE.targetLang),
      "",
      buildTargetOnlyContract(DEFAULT_CONFIG_TEMPLATE.targetLang),
    ].join("\n");

    return {
      exitCode: 0,
      stdout: [
        `Created ${targetPath}`,
        "",
        "Next steps:",
        '1. Set "endpoint", "model", and "enabled": true in the config file.',
        `2. Set the API key for the OpenCode v2 service: opencode service set env ${DEFAULT_CONFIG_TEMPLATE.apiKeyEnv} <key> (then opencode service restart).`,
        "3. Optional (plugin already injects this contract when injectLanguageContract is true) AGENTS.md snippet:",
        "",
        snippet,
      ].join("\n"),
      stderr: "",
    };
  } catch (err) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Failed to initialize config: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  runCli(process.argv.slice(2)).then((result) => {
    if (result.stdout) process.stdout.write(`${result.stdout}\n`);
    if (result.stderr) process.stderr.write(`${result.stderr}\n`);
    process.exitCode = result.exitCode;
  });
}
