"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";

/** Commands to run in order, with a button that copies them all. */
export function CommandBlock({ label, commands }: { label: string; commands: string[] }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(commands.join("\n"));
    } catch {
      return; // Clipboard blocked by the browser: do not claim it was copied.
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex items-start gap-2 bg-[#0f172a] rounded-lg px-4 py-3 border border-slate-700">
      <pre className="flex-1 min-w-0 text-slate-300 text-sm font-mono whitespace-pre-wrap break-words">
        <code>{commands.join("\n")}</code>
      </pre>
      <button
        type="button"
        onClick={copy}
        aria-label={`Copy ${label}`}
        className="p-1 rounded text-slate-400 hover:text-[#F97316] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#F97316] transition-colors flex-shrink-0"
      >
        {copied ? <Check className="w-4 h-4 text-[#22c55e]" aria-hidden /> : <Copy className="w-4 h-4" aria-hidden />}
      </button>
      <span className="sr-only" role="status">{copied ? "Copied" : ""}</span>
    </div>
  );
}
