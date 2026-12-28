import { REPO_URL } from "./site";

/**
 * Installing from source is the only way that works today: there is no npm,
 * Homebrew or Marketplace package yet. One command per line, because Windows
 * PowerShell 5 does not accept `&&`.
 */
export const CLI_INSTALL = [
  `git clone ${REPO_URL}.git`,
  "cd wabisabi",
  "bun install",
  "cd packages/terminal",
  "bun run build",
  "bun dist/index.js interactive",
];

/** Run from the root of the repo, after `bun install`. */
export const EXTENSION_INSTALL = [
  "cd packages/core",
  "bun run build",
  "cd ../vscode",
  "bun run package",
  "code --install-extension wabisabi-ai.vsix",
];

export const EXTENSION_GUIDE_URL = `${REPO_URL}#build-locally-from-source`;
