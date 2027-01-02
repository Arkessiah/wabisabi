import Link from "next/link";
import { FriendlyBot } from "@/components/ui/logo";

const focusRing =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#c2410c]";

export function AccountsComingSoon() {
  return (
    <main className="min-h-screen bg-[#f8f9fc] px-6 py-8">
      <div className="mx-auto max-w-2xl">
        <Link
          href="/"
          className={`inline-flex items-center gap-3 rounded-lg ${focusRing}`}
        >
          <FriendlyBot size="md" />
          <span className="text-2xl font-bold text-slate-800">Wabi-Sabi</span>
        </Link>

        <h1 className="mt-24 text-4xl sm:text-5xl font-bold text-slate-800 text-balance">
          Accounts are coming soon
        </h1>
        <p className="mt-6 text-lg leading-relaxed text-slate-600">
          Sign-in and sign-up are not open yet. WabiSabi needs an account, also
          with local models through Ollama, so you can try it as soon as they
          open.
        </p>

        <div className="mt-10 flex flex-wrap items-center gap-x-8 gap-y-4">
          <Link
            href="/#install"
            className={`rounded-lg bg-[#c2410c] px-6 py-3 font-medium text-white transition-colors hover:bg-[#9a3412] ${focusRing}`}
          >
            Install from source
          </Link>
          <Link
            href="/"
            className={`rounded-lg py-3 font-medium text-slate-700 underline underline-offset-4 hover:text-slate-900 ${focusRing}`}
          >
            Back to home
          </Link>
        </div>
      </div>
    </main>
  );
}
