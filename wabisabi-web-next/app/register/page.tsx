import type { Metadata } from "next";
import { AccountsComingSoon } from "@/components/accounts-coming-soon";
import { RegisterForm } from "@/components/register-form";
import { PRIVACY_URL, REGISTRATION_OPEN } from "@/lib/site";

export const metadata: Metadata = {
  title: REGISTRATION_OPEN ? "Create your account" : "Accounts are coming soon",
  robots: { index: false, follow: false },
};

export default function RegisterPage() {
  return REGISTRATION_OPEN ? <RegisterForm privacyUrl={PRIVACY_URL} /> : <AccountsComingSoon />;
}
