import type { Metadata } from "next";
import { AccountsComingSoon } from "@/components/accounts-coming-soon";
import { LoginForm } from "@/components/login-form";
import { ACCOUNTS_OPEN } from "@/lib/site";

export const metadata: Metadata = {
  title: ACCOUNTS_OPEN ? "Sign in" : "Accounts are coming soon",
};

export default function LoginPage() {
  return ACCOUNTS_OPEN ? <LoginForm /> : <AccountsComingSoon />;
}
