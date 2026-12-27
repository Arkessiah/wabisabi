/**
 * Why a path cannot be searched, in words the model can act on.
 *
 * A folder that is missing or unreadable must not look like an empty one: the
 * agent reads "empty" or "no matches" as proof that the file does not exist.
 */

import { readdirSync, statSync } from "fs";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/** Null when the path is a readable directory, or a file. */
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
