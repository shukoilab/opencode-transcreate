/**
 * @purpose Filesystem bootstrap, TOCTOU-safe bounded reading, and precedence loading for `opencode-transcreate.json`.
 * @rationale Separated from pure schema validation so concurrent daemon creation (`O_CREAT|O_EXCL|O_NOFOLLOW`) and fd-level `fstat` reads live in one cohesive I/O module.
 * @invariants `loadOrBootstrapConfig` never throws on bad/unreadable/symlinked/oversized user config; template created with mode `0o600`.
 */

import { constants as fsConstants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { cloneDefaultConfig, validateConfigText } from "./config-validate.js";
import {
  CONFIG_FILENAME,
  DEFAULT_CONFIG_TEMPLATE,
  DIR_MODE_PRIVATE,
  FILE_MODE_PRIVATE,
  MAX_CONFIG_BYTES,
} from "./constants.js";
import {
  defaultEnvContext,
  inspectPath,
  isErrnoException,
  readRegularFileBounded,
  resolveConfigCandidates,
  resolveConfigDir,
} from "./paths.js";
import type { ConfigSource, EnvContext, LoadedConfigResult } from "./types.js";

function inactiveConfigResult(
  source: ConfigSource,
  path: string,
  warnings: string[]
): LoadedConfigResult {
  return {
    config: cloneDefaultConfig(),
    source,
    path,
    created: false,
    active: false,
    warnings,
  };
}

async function readAndValidateCandidate(
  source: Extract<ConfigSource, "env" | "project" | "global">,
  filePath: string,
  baseWarnings: readonly string[]
): Promise<LoadedConfigResult | "missing"> {
  let readResult: Awaited<ReturnType<typeof readRegularFileBounded>>;
  try {
    readResult = await readRegularFileBounded(filePath, MAX_CONFIG_BYTES);
  } catch (err) {
    return inactiveConfigResult(source, filePath, [
      ...baseWarnings,
      `Failed to read config "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }

  if (readResult.kind === "missing") return "missing";
  if (readResult.kind === "refused") {
    return inactiveConfigResult(source, filePath, [
      ...baseWarnings,
      `Refusing non-regular or symlink config at "${filePath}"`,
    ]);
  }
  if (readResult.kind === "oversized") {
    return inactiveConfigResult(source, filePath, [
      ...baseWarnings,
      `Refusing oversized config at "${filePath}" (exceeds ${MAX_CONFIG_BYTES} bytes)`,
    ]);
  }

  const validated = validateConfigText(readResult.text);
  return {
    config: validated.config,
    source,
    path: filePath,
    created: false,
    active: validated.active,
    warnings: [...baseWarnings, ...validated.warnings],
  };
}

/**
 * @purpose Atomically create the template `opencode-transcreate.json` with `O_CREAT | O_EXCL` and mode `0o600`.
 * @param targetPath Destination absolute file path.
 * @param force When true, allows truncating an existing regular (non-symlink) file (used only by explicit CLI `--force`).
 * @returns `"created"` if written, `"exists"` if another process/user already created it, or `"refused"` if symlink/non-file.
 */
export async function writeConfigTemplateAtomic(
  targetPath: string,
  force = false
): Promise<"created" | "exists" | "refused"> {
  const existing = await inspectPath(targetPath);
  if (existing.kind === "symlink" || existing.kind === "dir" || existing.kind === "other") {
    return "refused";
  }
  if (existing.kind === "file" && !force) {
    return "exists";
  }

  await mkdir(dirname(targetPath), { recursive: true, mode: DIR_MODE_PRIVATE });
  const content = `${JSON.stringify(DEFAULT_CONFIG_TEMPLATE, null, 2)}\n`;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = force
    ? fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow
    : fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(targetPath, flags, FILE_MODE_PRIVATE);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.chmod(FILE_MODE_PRIVATE).catch(() => {});
    return "created";
  } catch (err) {
    if (isErrnoException(err)) {
      if (err.code === "EEXIST") return "exists";
      if (err.code === "ELOOP") return "refused";
    }
    throw err;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * @purpose Load configuration using deterministic precedence (`env` -> `project` -> `global`), or lazily bootstrap global template.
 * @rationale Safe across concurrent daemons (`O_CREAT | O_EXCL`); uses fd-level `O_NOFOLLOW` + `fstat` reads and never throws on invalid user config.
 * @param envCtx Platform, env, and home snapshot.
 * @param projectDir Optional workspace directory from `ctx.location.directory`.
 * @returns Loaded config result with active flag, provenance, and redacted warnings.
 */
export async function loadOrBootstrapConfig(
  envCtx: EnvContext = defaultEnvContext(),
  projectDir?: string
): Promise<LoadedConfigResult> {
  const warnings: string[] = [];
  const { candidates, warning } = resolveConfigCandidates(envCtx, projectDir);
  if (warning) warnings.push(warning);

  for (const candidate of candidates) {
    const result = await readAndValidateCandidate(candidate.source, candidate.path, warnings);
    if (result !== "missing") return result;
  }

  // No candidate existed: atomically bootstrap global config template.
  const globalPath = join(resolveConfigDir(envCtx), CONFIG_FILENAME);
  try {
    const result = await writeConfigTemplateAtomic(globalPath, false);
    if (result === "created") {
      return {
        config: cloneDefaultConfig(),
        source: "bootstrap",
        path: globalPath,
        created: true,
        active: false,
        warnings,
      };
    }
    if (result === "exists") {
      // Another daemon won the bootstrap race: re-read atomically via fd-level checks.
      const reread = await readAndValidateCandidate("global", globalPath, warnings);
      if (reread !== "missing") return reread;
      warnings.push(`Concurrent bootstrap produced unreadable config at "${globalPath}"`);
    } else {
      warnings.push(`Refusing to bootstrap non-regular or symlink path "${globalPath}"`);
    }
  } catch (err) {
    warnings.push(
      `Failed to bootstrap config at "${globalPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return inactiveConfigResult("none", globalPath, warnings);
}
