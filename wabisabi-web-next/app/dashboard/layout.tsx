import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ACCOUNTS_OPEN } from "@/lib/site";

// Página privada: fuera del índice. No se bloquea en robots.txt para que el
// crawler pueda leer este noindex.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  if (!ACCOUNTS_OPEN) redirect("/login");
  return children;
}
