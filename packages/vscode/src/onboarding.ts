/**
 * VS Code Onboarding
 *
 * Mirrors the CLI onboarding flow using VS Code native UI. Auth tokens are
 * written to ~/.wabisabi/auth.json (encrypted) so the CLI and the extension
 * share a single session — log in once, work in either surface.
 */

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import {
  checkAccountToken,
  ONBOARDING_MARKER,
  PROVIDER_STRATEGIES,
  type ProviderStrategy,
  REGISTER_URL,
} from "@wabisabi/core";
import type { WabiSabiConfig } from "./config";
import { readStoredAuth, writeStoredAuth, jwtExp, AUTH_FILE } from "./auth-store";

export async function checkFirstRun(
  _context: vscode.ExtensionContext,
  _config: WabiSabiConfig,
  paths: { marker: string; authFile: string } = { marker: ONBOARDING_MARKER, authFile: AUTH_FILE },
): Promise<void> {
  if (fs.existsSync(paths.marker)) return;
  // Signed in already (an earlier run stopped before the marker, or the CLI
  // did it): don't ask again, just record it.
  if (readStoredAuth(paths.authFile)) {
    markOnboarded(paths.marker);
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    "Welcome to WabiSabi! Set up your account and providers to get started.",
    "Run Setup",
    "Later",
  );
  if (choice === "Run Setup") {
    await vscode.commands.executeCommand("wabisabi.onboarding");
  }
}

/**
 * Whether the chat may start: WabiSabi needs an account, also with local models. Once
 * it has been checked the marker stays, so Ollama keeps working offline.
 */
export function hasAccount(
  paths: { marker: string; authFile: string } = { marker: ONBOARDING_MARKER, authFile: AUTH_FILE },
): boolean {
  return fs.existsSync(paths.marker) || readStoredAuth(paths.authFile) !== null;
}

export async function offerAccountSetup(): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    "WabiSabi needs an account, also with local models.",
    "Set up account",
  );
  if (choice) await vscode.commands.executeCommand("wabisabi.onboarding");
}

export async function runOnboardingVSCode(config: WabiSabiConfig): Promise<void> {
  // ── Step 1: Account ────────────────────────────────────────────
  const accountChoice = await vscode.window.showQuickPick(
    [
      {
        label: "Sign in with email + password",
        description: "Direct login against your Substratum backend",
        id: "password" as const,
      },
      {
        label: "I have an API key",
        description: "Paste an existing API key / bearer token",
        id: "apikey" as const,
      },
      {
        label: "Register in browser",
        description: "Open the WabiSabi web app to create an account",
        id: "register" as const,
      },
    ],
    { placeHolder: "WabiSabi account (also needed with local models)", ignoreFocusOut: true },
  );

  if (!accountChoice) return;

  if (accountChoice.id === "register") {
    vscode.env.openExternal(vscode.Uri.parse(REGISTER_URL));
    void vscode.window.showInformationMessage(
      "After registering, run WabiSabi: Run Onboarding again to sign in.",
    );
    return;
  }

  if (accountChoice.id === "password") {
    const ok = await loginWithPassword(config);
    if (!ok) return; // User aborted or login failed; don't mark onboarded.
  } else {
    const ok = await pasteApiKey(config);
    if (!ok) return;
  }

  // The account is what matters: mark it now, so closing VS Code during the
  // optional steps below doesn't bring the whole wizard back next time.
  markOnboarded();

  // ── Step 2: Provider strategy ──────────────────────────────────
  const strategyItems = PROVIDER_STRATEGIES.map((s: ProviderStrategy) => ({
    label: s.label,
    description: s.desc,
    id: s.id,
  }));

  const strategy = await vscode.window.showQuickPick(strategyItems, {
    placeHolder: "Select provider strategy",
    ignoreFocusOut: true,
  });

  if (strategy) {
    config.setStrategy((strategy as any).id);
  }

  // ── Step 3: Default model ──────────────────────────────────────
  const model = await vscode.window.showInputBox({
    prompt: "Default AI model",
    value: config.model,
    placeHolder: "llama3.2",
    ignoreFocusOut: true,
  });
  if (model) config.setModel(model);

  void vscode.window.showInformationMessage("WabiSabi setup complete!");
}

function markOnboarded(marker = ONBOARDING_MARKER): void {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, new Date().toISOString(), "utf-8");
}

// ── Helpers ──────────────────────────────────────────────────────

/** There is no default server: ask for it and keep it as the user's. */
async function askServer(config: WabiSabiConfig): Promise<string | undefined> {
  const entered = await vscode.window.showInputBox({
    prompt: "Substratum server URL",
    value: config.substratumUrl || process.env.SUBSTRATUM_URL || "",
    placeHolder: "http://localhost or https://your-domain",
    ignoreFocusOut: true,
    validateInput: (v) => (/^https?:\/\/[^\s/]+/.test(v.trim()) ? null : "Start with http:// or https://"),
  });
  if (!entered) return undefined;
  const substratumUrl = entered.trim().replace(/\/+$/, "");
  await config.setSubstratumUrl(substratumUrl);
  return substratumUrl;
}

async function loginWithPassword(config: WabiSabiConfig): Promise<boolean> {
  const substratumUrl = await askServer(config);
  if (!substratumUrl) return false;

  const email = await vscode.window.showInputBox({
    prompt: `Email to sign in at ${substratumUrl}`,
    placeHolder: "you@example.com",
    ignoreFocusOut: true,
  });
  if (!email) return false;

  const password = await vscode.window.showInputBox({
    prompt: "Password",
    password: true,
    ignoreFocusOut: true,
  });
  if (!password) return false;

  try {
    const res = await fetch(`${substratumUrl}/terminal/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password,
        cliVersion: "vscode-0.1.0",
      }),
    });
    if (!res.ok) {
      void vscode.window.showErrorMessage(
        `Sign-in failed: ${res.status} ${res.statusText}`,
      );
      return false;
    }
    let data = (await res.json()) as {
      token: string;
      refreshToken?: string;
      sessionId?: string;
      expiresIn?: number;
      user?: { id: string; email: string };
      mfaRequired?: boolean;
      mfaMethods?: string[];
      emailCodesAvailable?: boolean;
    };

    // Second factor (D84). The token here is only a half-token: storing it as
    // the session made every later call fail. Finish the sign-in first.
    if (data.mfaRequired) {
      const full = await completeMfa(substratumUrl, data);
      if (!full) return false;
      data = { ...data, token: full.accessToken, refreshToken: full.refreshToken, sessionId: undefined };
    }

    writeStoredAuth({
      provider: "substratum",
      accessToken: data.token,
      refreshToken: data.refreshToken,
      sessionId: data.sessionId,
      expiresAt: jwtExp(data.token),
      userId: data.user?.id,
      email: data.user?.email ?? email,
    });

    void vscode.window.showInformationMessage(
      `Signed in as ${data.user?.email ?? email}`,
    );
    return true;
  } catch (e: any) {
    void vscode.window.showErrorMessage(
      `Sign-in failed: ${e?.message ?? "network error"}`,
    );
    return false;
  }
}

/** Ask for the second factor and exchange the half-token for a session. */
async function completeMfa(
  baseUrl: string,
  login: { token: string; mfaMethods?: string[]; emailCodesAvailable?: boolean },
): Promise<{ accessToken: string; refreshToken?: string } | null> {
  const post = (path: string, body: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${login.token}` },
      body: JSON.stringify(body),
    });
  const methods = Array.isArray(login.mfaMethods) ? login.mfaMethods : ["totp"];
  const usable = methods.filter((m) => m === "totp" || (m === "email" && login.emailCodesAvailable === true));
  // A recovery code (D88): 16 letters/digits, typed as XXXX-XXXX-XXXX-XXXX.
  const isRecovery = (v: string) => /^[A-Z2-9]{16}$/.test(v.toUpperCase().replace(/[\s-]/g, ""));
  let method = usable.includes("totp") ? "totp" : usable.length ? "email" : "recovery";
  if (usable.length > 1) {
    const pick = await vscode.window.showQuickPick(
      [
        { label: "Authenticator app", method: "totp" },
        { label: "E-mail code", method: "email" },
      ],
      { placeHolder: "Second step: how do you want to confirm it's you?", ignoreFocusOut: true },
    );
    if (!pick) return null;
    method = pick.method;
  }
  if (method === "recovery") {
    void vscode.window.showWarningMessage(
      "This account uses e-mail codes and this server cannot send e-mail. Use a recovery code, or ask your administrator to reset your second factor.",
    );
  }
  if (method === "email") {
    const r = await post("/auth/mfa/send", { method: "email" });
    const ok = r.ok && ((await r.json()) as { success?: boolean }).success === true;
    if (!ok) {
      void vscode.window.showErrorMessage("The code could not be sent.");
      return null;
    }
  }
  const code = await vscode.window.showInputBox({
    prompt:
      method === "recovery"
        ? "Recovery code (XXXX-XXXX-XXXX-XXXX)"
        : method === "totp"
          ? "6-digit code from your authenticator app, or a recovery code"
          : "6-digit code from your e-mail, or a recovery code",
    ignoreFocusOut: true,
    validateInput: (v) =>
      isRecovery(v) || (method !== "recovery" && /^\d{6}$/.test(v.trim()))
        ? null
        : method === "recovery"
          ? "Enter a recovery code"
          : "Enter the 6-digit code or a recovery code",
  });
  if (!code) return null;
  const v = await post("/auth/mfa/verify", { method: isRecovery(code) ? "recovery" : method, code: code.trim() });
  if (!v.ok) {
    void vscode.window.showErrorMessage("Invalid code. Please sign in again.");
    return null;
  }
  const done = (await v.json()) as { accessToken?: string; refreshToken?: string };
  return typeof done.accessToken === "string" ? { accessToken: done.accessToken, refreshToken: done.refreshToken } : null;
}

async function pasteApiKey(config: WabiSabiConfig): Promise<boolean> {
  const substratumUrl = await askServer(config);
  if (!substratumUrl) return false;
  const key = await vscode.window.showInputBox({
    prompt: "Paste your API key / token",
    password: true,
    ignoreFocusOut: true,
  });
  const token = key?.trim();
  if (!token) return false;
  const check = await checkAccountToken(substratumUrl, token);
  if (check !== "ok") {
    void vscode.window.showErrorMessage(
      check === "rejected"
        ? `${substratumUrl} does not recognise this key. Nothing was saved.`
        : `The account could not be checked at ${substratumUrl}. Nothing was saved; try again later.`,
    );
    return false;
  }
  writeStoredAuth({
    provider: "substratum",
    accessToken: token,
  });
  return true;
}
