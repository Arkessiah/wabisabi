/** Checks on a path before a tool touches the disk. */

import { lstatSync, readdirSync, realpathSync, statSync } from "fs";
import { basename, dirname, join } from "path";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Where a path really leads, following symlinks. It need not exist yet.
 *
 * Throws on a broken link. It must not count as "does not exist yet": writing to
 * it creates the file wherever it points.
 *
 * Goes one segment at a time because Bun's realpath, unlike Node's, fails on a
 * folder without read permission, and that is not a reason to deny the path.
 */
export function realTarget(path: string): string {
  const parent = dirname(path);
  if (parent === path) return path;
  return isSymlink(path) ? realpathSync(path) : join(realTarget(parent), basename(path));
}

/**
 * Why a path cannot be searched, in words the model can act on. Null when it is
 * a readable directory, or a file.
 *
 * A folder that is missing or unreadable must not look like an empty one: the
 * agent reads "empty" or "no matches" as proof that the file does not exist.
 */
export function unreadablePathReason(path: string): string | null {
  try {
    if (statSync(path).isDirectory()) readdirSync(path);
    return null;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return `Path does not exist: ${path}. Nothing was searched. Use "list" without a path to see the project.`;
    }
    return `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}. Nothing was searched.`;
  }
}
