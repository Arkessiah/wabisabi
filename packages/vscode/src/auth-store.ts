/**
 * ~/.wabisabi/auth.json, shared with the CLI.
 *
 * The CLI's AuthManager (packages/terminal/src/auth/index.ts) writes the blob
 * encrypted with the OS keychain key when there is one, and a machine-derived
 * PBKDF2 key otherwise. This module mirrors that order, or the extension could
 * not read what the CLI wrote and the user would look logged out.
 *
 * No `vscode` import: the token refresh and its tests use this outside VS Code.
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import { execFileSync } from "child_process";

const AUTH_ALGO = "aes-256-gcm";
const AUTH_SALT = "wabisabi-auth-v1";
const KEYCHAIN_SERVICE = "com.wabisabi.terminal";
const KEYCHAIN_ACCOUNT = "encryption-key";

export const WABISABI_DIR = path.join(os.homedir(), ".wabisabi");
export const AUTH_FILE = path.join(WABISABI_DIR, "auth.json");

/** What the file holds. Fields the CLI adds are kept when the extension rewrites it. */
export interface StoredAuth {
  provider: string;
  accessToken: string;
  refreshToken?: string;
  sessionId?: string;
  /** JWT `exp`, in seconds. */
  expiresAt?: number;
  userId?: string;
  email?: string;
  [extra: string]: unknown;
}

function legacyMachineKey(): Buffer {
  const seed = `${os.hostname()}:${os.homedir()}:${process.getuid?.() ?? 0}`;
  return crypto.pbkdf2Sync(seed, AUTH_SALT, 100_000, 32, "sha512");
}

function readKeychainKey(): Buffer | null {
  try {
    const platform = os.platform();
    let out: Buffer | null = null;
    if (platform === "darwin") {
      out = execFileSync(
        "security",
        ["find-generic-password", "-a", KEYCHAIN_ACCOUNT, "-s", KEYCHAIN_SERVICE, "-w"],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
    } else if (platform === "linux") {
      out = execFileSync(
        "secret-tool",
        ["lookup", "service", KEYCHAIN_SERVICE, "account", KEYCHAIN_ACCOUNT],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
    } else if (platform === "win32") {
      const cmd = `[System.Text.Encoding]::UTF8.GetString((Get-StoredCredential -Target '${KEYCHAIN_SERVICE}\\${KEYCHAIN_ACCOUNT}').Password)`;
      out = execFileSync("powershell", ["-NoProfile", "-Command", cmd], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    }
    const hex = out?.toString().trim();
    return hex ? Buffer.from(hex, "hex") : null;
  } catch {
    // Keychain absent or not authorised: the caller falls back.
    return null;
  }
}

let cachedKey: Buffer | null = null;

function getKey(): Buffer {
  cachedKey ??= readKeychainKey() ?? legacyMachineKey();
  return cachedKey;
}

function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(AUTH_ALGO, getKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf-8"), cipher.final()]);
  return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${enc.toString("hex")}`;
}

function decrypt(packed: string): string | null {
  try {
    const [ivHex, tagHex, dataHex] = packed.split(":");
    const decipher = crypto.createDecipheriv(AUTH_ALGO, getKey(), Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf-8");
  } catch {
    return null;
  }
}

export function readStoredAuth(file = AUTH_FILE): StoredAuth | null {
  try {
    const raw = fs.readFileSync(file, "utf-8").trim();
    if (!raw) return null;
    const plain = decrypt(raw);
    if (!plain) return null;
    const parsed = JSON.parse(plain);
    return parsed?.accessToken ? (parsed as StoredAuth) : null;
  } catch {
    return null;
  }
}

export function writeStoredAuth(auth: StoredAuth, file = AUTH_FILE): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encrypt(JSON.stringify(auth)), { encoding: "utf-8", mode: 0o600 });
}

/** The `exp` claim of a JWT, in seconds; undefined for anything else. */
export function jwtExp(token: string): number | undefined {
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const obj = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as { exp?: number };
    return typeof obj.exp === "number" ? obj.exp : undefined;
  } catch {
    return undefined;
  }
}

/** Same rule as the CLI: refresh 5 minutes before expiry. Opaque keys never expire. */
export function needsRefresh(token: string, bufferSeconds = 300, nowMs = Date.now()): boolean {
  const exp = jwtExp(token);
  return exp !== undefined && Math.floor(nowMs / 1000) >= exp - bufferSeconds;
}
