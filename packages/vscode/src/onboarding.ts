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
  ONBOARDING_MARKER,
  PROVIDER_STRATEGIES,
  type ProviderStrategy,
  SUBSTRATUM_API_URL,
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
      {
        label: "Skip for now",
        description: "Use local Ollama only (no cloud features)",
        id: "skip" as const,
      },
    ],
    { placeHolder: "WabiSabi account" },
  );

  if (!accountChoice) return;

  if (accountChoice.id === "register") {
    vscode.env.openExternal(vscode.Uri.parse("https://wabisabi.dev/register"));
    void vscode.window.showInformationMessage(
      "After registering, run WabiSabi: Run Onboarding again to sign in.",
    );
    return;
  }

  if (accountChoice.id === "password") {
    const ok = await loginWithPassword(config);
    if (!ok) return; // User aborted or login failed; don't mark onboarded.
  } else if (accountChoice.id === "apikey") {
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

async function loginWithPassword(config: WabiSabiConfig): Promise<boolean> {
  // Ask for the server first: the built-in default is rarely the user's own
  // Substratum, and signing in there just fails.
  const entered = await vscode.window.showInputBox({
    prompt: "Substratum server URL",
    value: config.substratumUrl || process.env.SUBSTRATUM_URL || SUBSTRATUM_API_URL,
    placeHolder: "http://localhost or https://your-domain",
    ignoreFocusOut: true,
    validateInput: (v) => (/^https?:\/\/[^\s/]+/.test(v.trim()) ? null : "Start with http:// or https://"),
  });
  if (!entered) return false;
  const substratumUrl = entered.trim().replace(/\/+$/, "");
  await config.setSubstratumUrl(substratumUrl);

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
    const data = (await res.json()) as {
      token: string;
      refreshToken?: string;
      sessionId?: string;
      expiresIn?: number;
      user?: { id: string; email: string };
    };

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

async function pasteApiKey(_config: WabiSabiConfig): Promise<boolean> {
  const key = await vscode.window.showInputBox({
    prompt: "Paste your API key / token",
    password: true,
    ignoreFocusOut: true,
  });
  if (!key || key.length < 10) return false;
  writeStoredAuth({
    provider: "substratum",
    accessToken: key,
  });
  return true;
}
