/**
 * @purpose Cross-platform config/state path resolution and symlink-safe filesystem inspection helpers.
 * @rationale Honors XDG/OS/OpenCode multi-profile conventions while rejecting symlink attacks on config and state files.
 * @invariants Pure path resolvers never touch disk; `inspectPath` uses `lstat` and `readRegularFileBounded` opens with `O_NOFOLLOW` + `fstat` + bounded reads.
 */

import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  CONFIG_FILE_ENV,
  CONFIG_FILENAME,
  OPENCODE_DIRNAME,
  SESSIONS_SUBDIR,
  STATE_DIR_ENV,
  STATE_SUBDIR,
} from "./constants.js";
import type { ConfigSource, EnvContext } from "./types.js";

export interface ConfigCandidate {
  readonly source: Extract<ConfigSource, "env" | "project" | "global">;
  readonly path: string;
}

export type PathInspection =
  | { readonly kind: "missing" }
  | { readonly kind: "symlink" }
  | { readonly kind: "file"; readonly stat: Stats }
  | { readonly kind: "dir"; readonly stat: Stats }
  | { readonly kind: "other"; readonly stat: Stats };

/**
 * @purpose Capture the current process environment once for injectable path resolution.
 * @returns Immutable snapshot of platform, env, and home directory.
 */
export function defaultEnvContext(): EnvContext {
  return {
    platform: process.platform,
    env: process.env,
    home: homedir(),
  };
}

/**
 * @purpose Resolve OpenCode's user config directory matching OS/XDG layout.
 * @param envCtx Platform, env, and home snapshot.
 * @returns Absolute path ending in `opencode`.
 */
export function resolveConfigDir(envCtx: EnvContext): string {
  let base: string;
  if (envCtx.platform === "win32") {
    base = envCtx.env.APPDATA || join(envCtx.home, "AppData", "Roaming");
  } else if (envCtx.platform === "darwin") {
    base = join(envCtx.home, "Library", "Application Support");
  } else {
    base = envCtx.env.XDG_CONFIG_HOME || join(envCtx.home, ".config");
  }
  return join(base, OPENCODE_DIRNAME);
}

/**
 * @purpose Resolve the isolated runtime state directory for per-session history files.
 * @rationale Keeps state outside `.opencode/plugins/` and project repos to prevent hot-reload loops and dirty git trees.
 * @param envCtx Platform, env, and home snapshot.
 * @param overrideDir Optional injected directory (must be absolute if provided).
 * @returns Absolute path to the `sessions` directory inside plugin state.
 */
export function resolveSessionsDir(envCtx: EnvContext, overrideDir?: string): string {
  const explicit = overrideDir?.trim() || envCtx.env[STATE_DIR_ENV]?.trim();
  if (explicit && isAbsolute(explicit)) {
    return join(explicit, SESSIONS_SUBDIR);
  }
  let base: string;
  if (envCtx.platform === "win32") {
    base = envCtx.env.LOCALAPPDATA || join(envCtx.home, "AppData", "Local");
  } else if (envCtx.platform === "darwin") {
    base = join(envCtx.home, "Library", "Application Support");
  } else {
    base = envCtx.env.XDG_STATE_HOME || join(envCtx.home, ".local", "state");
  }
  return join(base, OPENCODE_DIRNAME, STATE_SUBDIR, SESSIONS_SUBDIR);
}

/**
 * @purpose Return ordered config lookup candidates (`env` -> `project` -> `global`).
 * @param envCtx Platform, env, and home snapshot.
 * @param projectDir Optional workspace root from `ctx.location.directory`.
 * @returns Ordered candidate descriptors and any warning triggered by invalid env override.
 */
export function resolveConfigCandidates(
  envCtx: EnvContext,
  projectDir?: string
): { readonly candidates: readonly ConfigCandidate[]; readonly warning: string | null } {
  const candidates: ConfigCandidate[] = [];
  let warning: string | null = null;

  const envPath = envCtx.env[CONFIG_FILE_ENV]?.trim();
  if (envPath) {
    if (isAbsolute(envPath)) {
      candidates.push({ source: "env", path: envPath });
    } else {
      warning = `${CONFIG_FILE_ENV} must be an absolute path; ignoring override`;
    }
  }

  const trimmedProject = projectDir?.trim();
  if (trimmedProject && isAbsolute(trimmedProject)) {
    candidates.push({
      source: "project",
      path: join(trimmedProject, CONFIG_FILENAME),
    });
  }

  candidates.push({
    source: "global",
    path: join(resolveConfigDir(envCtx), CONFIG_FILENAME),
  });

  return { candidates, warning };
}

/**
 * @purpose Inspect a filesystem path without following symlinks.
 * @param target Path to inspect.
 * @returns Discriminated inspection result (`missing`, `symlink`, `file`, `dir`, `other`).
 */
export async function inspectPath(target: string): Promise<PathInspection> {
  try {
    const stat = await lstat(target);
    if (stat.isSymbolicLink()) return { kind: "symlink" };
    if (stat.isFile()) return { kind: "file", stat };
    if (stat.isDirectory()) return { kind: "dir", stat };
    return { kind: "other", stat };
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") {
      return { kind: "missing" };
    }
    throw err;
  }
}

/**
 * @purpose Read a regular non-symlink UTF-8 file safely with fd-level `O_NOFOLLOW` + `fstat` and strict byte ceiling.
 * @rationale Closes the `lstat`-then-`readFile` TOCTOU swap window and prevents unbounded reads if a file grows mid-read.
 * @param filePath Target file path.
 * @param maxBytes Maximum allowed byte size.
 * @returns Discriminated result (`ok`, `missing`, `refused`, or `oversized`).
 */
export async function readRegularFileBounded(
  filePath: string,
  maxBytes: number
): Promise<
  | { readonly kind: "ok"; readonly text: string; readonly stat: Stats }
  | { readonly kind: "missing" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "oversized" }
> {
  const preCheck = await inspectPath(filePath);
  if (preCheck.kind === "missing") return { kind: "missing" };
  if (preCheck.kind !== "file") return { kind: "refused", reason: preCheck.kind };
  if (preCheck.stat.size > maxBytes) return { kind: "oversized" };

  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | noFollow);
    const stat = await handle.stat();
    if (!stat.isFile()) return { kind: "refused", reason: "not_regular_file" };
    if (stat.size > maxBytes) return { kind: "oversized" };

    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        buffer.length - totalRead,
        totalRead
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > maxBytes) return { kind: "oversized" };
    return {
      kind: "ok",
      text: buffer.subarray(0, totalRead).toString("utf8"),
      stat,
    };
  } catch (err) {
    if (isErrnoException(err)) {
      if (err.code === "ENOENT") return { kind: "missing" };
      if (err.code === "ELOOP") return { kind: "refused", reason: "symlink" };
    }
    throw err;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * @purpose Type guard for Node.js `ErrnoException` errors with a string `code`.
 * @param err Unknown caught value.
 * @returns True when `err` carries a string `code` property.
 */
export function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
  );
}
