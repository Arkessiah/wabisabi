"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { register } from "@/lib/api";
import { FriendlyBot } from "@/components/ui/logo";

const focusRing =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#c2410c]";
const link = `rounded font-medium text-[#c2410c] underline underline-offset-4 hover:text-[#9a3412] ${focusRing}`;
// 16px text: below that, iOS zooms the page when the field gets focus.
const input =
  "w-full rounded-lg border border-slate-400 bg-white px-4 py-3 text-base text-slate-900 focus:border-[#c2410c] focus:outline-none focus:ring-2 focus:ring-[#c2410c]/30";
const label = "mb-2 block text-sm font-medium text-slate-700";

interface Problem {
  text: string;
  details?: string[];
  emailTaken?: boolean;
}

function problemFrom(err: any): Problem {
  const status: number | undefined = err.response?.status;
  const data = err.response?.data;
  if (!status) return { text: "We can't reach the server right now. Nothing was created; try again in a few minutes." };
  if (status === 409) return { text: "There is already an account with this email.", emailTaken: true };
  if (status === 429) return { text: "Too many attempts from your connection. Wait a while and try again." };
  if (status >= 500) return { text: "The server could not create the account. Try again in a few minutes." };
  return {
    text: typeof data?.error === "string" ? data.error : "The account could not be created. Check the form.",
    details: Array.isArray(data?.feedback) ? data.feedback : undefined,
  };
}

export function RegisterForm({ privacyUrl }: { privacyUrl: string }) {
  const [sending, setSending] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [createdFor, setCreatedFor] = useState("");
  const alert = useRef<HTMLDivElement>(null);
  const done = useRef<HTMLHeadingElement>(null);

  // Keyboard and screen reader users are taken to the outcome.
  useEffect(() => {
    if (problem) alert.current?.focus();
  }, [problem]);
  useEffect(() => {
    if (createdFor) done.current?.focus();
  }, [createdFor]);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "");
    const email = text("email").trim();
    setSending(true);
    setProblem(null);
    try {
      await register({
        email,
        password: text("password"),
        name: text("name").trim() || undefined,
        acceptPrivacy: form.get("acceptPrivacy") === "on",
        website: text("website"),
      });
      setCreatedFor(email);
    } catch (err) {
      setProblem(problemFrom(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#f8f9fc] px-6 py-8">
      <div className="mx-auto max-w-md">
        <Link href="/" className={`inline-flex items-center gap-3 rounded-lg ${focusRing}`}>
          <FriendlyBot size="md" />
          <span className="text-2xl font-bold text-slate-800">Wabi-Sabi</span>
        </Link>

        {createdFor ? (
          <section className="mt-16">
            <h1 ref={done} tabIndex={-1} className="text-3xl font-bold text-slate-800 text-balance focus:outline-none">
              Your account is ready
            </h1>
            <p className="mt-4 text-slate-600">
              Go back to your terminal and sign in as{" "}
              <strong className="break-words font-medium text-slate-800">{createdFor}</strong>:
            </p>
            <pre className="mt-6 overflow-x-auto rounded-lg bg-slate-900 px-4 py-3 text-sm text-slate-100">
              <code>wabisabi login</code>
            </pre>
            <p className="mt-4 text-slate-600">
              If the setup wizard is still open, choose &ldquo;Sign in with email + password&rdquo;.
            </p>
            <p className="mt-8">
              <Link href="/dashboard" className={link}>Open your dashboard</Link>
            </p>
          </section>
        ) : (
          <>
            <h1 className="mt-16 text-3xl font-bold text-slate-800 text-balance">Create your WabiSabi account</h1>
            <p className="mt-4 text-slate-600">
              One account for the terminal and VS Code. You need it even if you only use local models with Ollama.
            </p>

            {problem && (
              <div
                ref={alert}
                role="alert"
                tabIndex={-1}
                className="mt-6 rounded-lg border border-red-300 bg-red-50 p-4 text-red-800 focus:outline-none"
              >
                {problem.text}{" "}
                {problem.emailTaken && <Link href="/login" className={link}>Sign in</Link>}
                {problem.details && (
                  <ul className="mt-2 list-disc pl-5">
                    {problem.details.map((d) => <li key={d}>{d}</li>)}
                  </ul>
                )}
              </div>
            )}

            <form onSubmit={onSubmit} className="mt-8 space-y-6">
              <div>
                <label htmlFor="email" className={label}>Email</label>
                <input id="email" name="email" type="email" autoComplete="email" spellCheck={false} maxLength={254} required className={input} />
              </div>

              <div>
                <div className="flex items-baseline justify-between">
                  <label htmlFor="password" className={label}>Password</label>
                  <button
                    type="button"
                    aria-pressed={showPassword}
                    aria-controls="password"
                    onClick={() => setShowPassword(!showPassword)}
                    className={`rounded px-1 text-sm font-medium text-slate-600 hover:text-slate-900 ${focusRing}`}
                  >
                    {showPassword ? "Hide" : "Show"}
                    <span className="sr-only"> password</span>
                  </button>
                </div>
                <input
                  id="password"
                  name="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  minLength={8}
                  maxLength={128}
                  required
                  aria-describedby="password-help"
                  className={input}
                />
                <p id="password-help" className="mt-2 text-sm text-slate-600">
                  At least 8 characters. Mix upper and lower case, numbers or symbols.
                </p>
              </div>

              <div>
                <label htmlFor="name" className={label}>
                  Name <span className="font-normal text-slate-600">(optional)</span>
                </label>
                <input id="name" name="name" type="text" autoComplete="name" maxLength={100} className={input} />
              </div>

              {/* Honeypot: people never see it. Substratum discards the sign-up if it is filled. */}
              <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
                <label htmlFor="website">Website</label>
                <input id="website" name="website" type="text" tabIndex={-1} autoComplete="off" />
              </div>

              <div className="flex items-start gap-3">
                <input
                  id="acceptPrivacy"
                  name="acceptPrivacy"
                  type="checkbox"
                  required
                  className={`mt-0.5 h-5 w-5 shrink-0 accent-[#c2410c] ${focusRing}`}
                />
                <label htmlFor="acceptPrivacy" className="text-sm leading-relaxed text-slate-700">
                  I have read and accept the{" "}
                  <a href={privacyUrl} target="_blank" rel="noopener" className={link}>privacy policy</a>
                </label>
              </div>

              <button
                type="submit"
                disabled={sending}
                className={`w-full rounded-lg bg-[#c2410c] px-6 py-3 font-medium text-white transition-colors hover:bg-[#9a3412] disabled:cursor-wait disabled:opacity-70 ${focusRing}`}
              >
                {sending ? "Creating account…" : "Create account"}
              </button>
            </form>

            <p className="mt-8 text-slate-600">
              Already have an account? <Link href="/login" className={link}>Sign in</Link>
            </p>
          </>
        )}
      </div>
    </main>
  );
}
