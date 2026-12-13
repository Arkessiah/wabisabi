/**
 * Account Management Wizard
 *
 * Register, profile, billing, subscriptions, and payment methods.
 * Integrates with Substratum web platform.
 */

import chalk from "chalk";
import { askChoice, askInput, askConfirm } from "./prompts.js";
import type { AccountProfile, AccountReadFailure, BillingInfo } from "../clients/api-client.js";

const WEB_BASE = "https://wabisabi.dev";

// ── Browser Helper ──────────────────────────────────────────

async function openBrowser(url: string): Promise<boolean> {
  const platform = process.platform;
  const cmd = platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : null;

  if (!cmd) {
    console.log(chalk.yellow(`  Cannot open browser. Visit manually:`));
    console.log(chalk.cyan(`  ${url}\n`));
    return false;
  }

  try {
    const proc = Bun.spawn([cmd, url], { stdout: "ignore", stderr: "ignore" });
    proc.unref();
    console.log(chalk.green(`  ✓ Opening ${url}`));
    return true;
  } catch {
    console.log(chalk.yellow(`  Cannot open browser. Visit manually:`));
    console.log(chalk.cyan(`  ${url}\n`));
    return false;
  }
}

// ── Register ────────────────────────────────────────────────

export async function accountRegister(): Promise<void> {
  console.log(chalk.bold("\n  Create WabiSabi Account\n"));

  const method = await askChoice("How would you like to register?", [
    { value: "browser", label: "Open registration page in browser (recommended)" },
    { value: "terminal", label: "Register from terminal (email + password)" },
  ]);

  if (method === "browser") {
    await openBrowser(`${WEB_BASE}/register`);
    console.log(chalk.dim("\n  After registering, run: ") + chalk.bold("wabi login\n"));
    return;
  }

  // Terminal registration
  const email = await askInput("Email");
  if (!email || !email.includes("@")) {
    console.log(chalk.red("  Invalid email."));
    return;
  }

  // Note: Password input should be hidden in production
  const password = await askInput("Password (min 8 chars)");
  if (!password || password.length < 8) {
    console.log(chalk.red("  Password must be at least 8 characters."));
    return;
  }

  const confirmPw = await askInput("Confirm password");
  if (password !== confirmPw) {
    console.log(chalk.red("  Passwords don't match."));
    return;
  }

  console.log(chalk.cyan("\n  Creating account..."));

  try {
    const res = await fetch(`${WEB_BASE}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });

    if (res.ok) {
      console.log(chalk.green("  ✓ Account created!"));
      console.log(chalk.dim("  Run: ") + chalk.bold("wabi login") + chalk.dim(" to authenticate.\n"));
    } else {
      const data = await res.json().catch(() => ({})) as Record<string, string>;
      console.log(chalk.red(`  ✗ Registration failed: ${data.message || res.statusText}`));
    }
  } catch {
    console.log(chalk.red("  ✗ Could not connect to server."));
    console.log(chalk.dim("  Try registering in browser: ") + chalk.cyan(`${WEB_BASE}/register\n`));
  }
}

/** Where the account data is read from (Substratum); index.ts builds it. */
export interface AccountSources {
  billing: () => Promise<BillingInfo | null>;
  profile: () => Promise<AccountProfile | AccountReadFailure>;
}

// ── Profile ─────────────────────────────────────────────────

/** The profile comes from Substratum (GET /me), like the balance. */
export async function accountProfile(sources: AccountSources): Promise<void> {
  console.log(chalk.bold("\n  Account Profile\n"));

  const profile = await sources.profile();
  if (profile === "unauthorized") {
    console.log(chalk.yellow("  Substratum needs a login session to show the profile (an API key is not enough)."));
    console.log(chalk.dim("  Run: wabi login\n"));
    return;
  }
  if (profile === "unavailable") {
    console.log(chalk.yellow("  Could not fetch the profile from Substratum."));
    console.log(chalk.dim("  Check your connection and the Substratum URL in the config.\n"));
    return;
  }

  const show = (v: string | null) => v ?? "—";
  const twoFactor = profile.twoFactorEnabled === null ? "—" : profile.twoFactorEnabled ? "on" : "off";
  console.log(`  ${chalk.bold("Email:")}    ${show(profile.email)}`);
  console.log(`  ${chalk.bold("Role:")}     ${show(profile.role)}`);
  console.log(`  ${chalk.bold("Status:")}   ${show(profile.status)}`);
  console.log(`  ${chalk.bold("2FA:")}      ${twoFactor}`);
  console.log(`  ${chalk.bold("ID:")}       ${show(profile.id)}`);
  console.log();
}

// ── Billing ─────────────────────────────────────────────────

/**
 * The balance comes from Substratum (GET /v1/billing), the same source as
 * `wabisabi billing`: the caller passes the loader so both read one contract.
 * null means the fetch failed — shown as an error, never as an empty account.
 */
async function showBalance(loadBilling: AccountSources["billing"]): Promise<void> {
  const billing = await loadBilling();
  if (!billing) {
    console.log(chalk.yellow("  Could not fetch billing info from Substratum. Are you logged in?"));
    console.log(chalk.dim("  Run: wabi login"));
  } else {
    const show = (v: string | number | null) => (v === null ? "—" : String(v));
    const canUse = billing.canMakeRequests === null ? "—" : billing.canMakeRequests ? "yes" : "no";
    console.log(chalk.dim("  " + "─".repeat(40)));
    console.log(`  ${chalk.bold("Plan:")}              ${show(billing.planId)}`);
    console.log(`  ${chalk.bold("Credit balance:")}    ${chalk.green(show(billing.balance))}`);
    console.log(`  ${chalk.bold("Used this period:")}  ${chalk.yellow(show(billing.tokensUsedThisPeriod))}`);
    console.log(`  ${chalk.bold("Included left:")}     ${show(billing.includedTokensRemaining)}`);
    console.log(`  ${chalk.bold("Can make requests:")} ${canUse}`);
    console.log(chalk.dim("  " + "─".repeat(40)));
  }
  console.log();
}

export async function accountBilling(sources: AccountSources): Promise<void> {
  console.log(chalk.bold("\n  Billing & Tokens\n"));
  await showBalance(sources.billing);

  const action = await askChoice("What would you like to do?", [
    { value: "tokens", label: "Buy extra tokens" },
    { value: "subscribe", label: "Manage subscription" },
    { value: "contribute", label: "Contribute tokens to community pool" },
    { value: "done", label: "Done" },
  ]);

  if (action === "tokens") {
    await openBrowser(`${WEB_BASE}/billing/tokens`);
  } else if (action === "subscribe") {
    await openBrowser(`${WEB_BASE}/billing/subscription`);
  } else if (action === "contribute") {
    await contributeTokens();
  }
}

// ── Contribute Tokens ───────────────────────────────────────

async function contributeTokens(): Promise<void> {
  console.log(chalk.bold("\n  Contribute to Community Pool\n"));
  console.log(chalk.dim("  Your donated tokens help other developers use WabiSabi."));
  console.log(chalk.dim("  Contributors get a badge and priority support.\n"));

  const amount = await askInput("Tokens to contribute", "1000");
  const numAmount = parseInt(amount, 10);

  if (!numAmount || numAmount <= 0) {
    console.log(chalk.red("  Invalid amount."));
    return;
  }

  const confirm = await askConfirm(`Contribute ${numAmount.toLocaleString()} tokens?`, true);
  if (!confirm) return;

  try {
    const { authManager } = await import("../auth/index.js");
    const headers = await authManager.getAuthHeaders();

    const res = await fetch(`${WEB_BASE}/api/v1/billing/contribute`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ amount: numAmount }),
    });

    if (res.ok) {
      console.log(chalk.green(`  ✓ Contributed ${numAmount.toLocaleString()} tokens. Thank you!`));
    } else {
      console.log(chalk.red("  ✗ Contribution failed. Check your balance."));
    }
  } catch {
    console.log(chalk.red("  Connection error."));
  }
}

// ── Subscribe ───────────────────────────────────────────────

export async function accountSubscribe(sources: AccountSources): Promise<void> {
  console.log(chalk.bold("\n  Subscription Management\n"));

  const action = await askChoice("Select option:", [
    { value: "view", label: "View current plan" },
    { value: "upgrade", label: "Upgrade plan (opens browser)" },
    { value: "cards", label: "Manage payment methods (opens browser)" },
    { value: "done", label: "Done" },
  ]);

  if (action === "view") {
    // The plan is in Substratum's billing, not in its profile.
    await showBalance(sources.billing);
  } else if (action === "upgrade") {
    await openBrowser(`${WEB_BASE}/billing/subscription`);
  } else if (action === "cards") {
    await openBrowser(`${WEB_BASE}/billing/payment-methods`);
  }
}

// ── Main Menu ───────────────────────────────────────────────

export async function accountMenu(sources: AccountSources): Promise<void> {
  console.log(chalk.bold("\n  Account Management\n"));

  const action = await askChoice("What would you like to do?", [
    { value: "profile", label: "View profile" },
    { value: "billing", label: "Billing & tokens" },
    { value: "subscribe", label: "Manage subscription" },
    { value: "register", label: "Create new account" },
  ]);

  switch (action) {
    case "profile":
      await accountProfile(sources);
      break;
    case "billing":
      await accountBilling(sources);
      break;
    case "subscribe":
      await accountSubscribe(sources);
      break;
    case "register":
      await accountRegister();
      break;
  }
}
