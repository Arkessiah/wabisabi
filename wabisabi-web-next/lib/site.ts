/**
 * URL base del sitio para metadata, robots, sitemap y JSON-LD.
 * Prioridad: NEXT_PUBLIC_SITE_URL > VERCEL_PROJECT_PRODUCTION_URL > placeholder.
 * Así el dominio correcto sale sin configurar nada en un deploy de Vercel.
 */
export const SITE_URL: string = (() => {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (vercel) return `https://${vercel}`;
  return "https://wabisabi.example.com";
})();

export const SITE_NAME = "Wabi-Sabi";

/** Descripción factual (answer-first) para máquinas: JSON-LD y llms.txt. */
export const SITE_DESCRIPTION =
  "Wabi-Sabi is an AI development platform with autonomous coding agents for the terminal (CLI) and VS Code, and a planned token economy.";

/**
 * Las cuentas dependen de un Substratum accesible desde el navegador. Sin
 * NEXT_PUBLIC_API_URL la web publicada llamaría al localhost del visitante, así
 * que acceso, registro y panel muestran el aviso de próximamente.
 */
export const ACCOUNTS_OPEN = Boolean(process.env.NEXT_PUBLIC_API_URL?.trim());

/** Where the privacy policy is published. Without one nobody can accept it, so sign-up stays closed. */
export const PRIVACY_URL = process.env.NEXT_PUBLIC_PRIVACY_URL?.trim() ?? "";
export const REGISTRATION_OPEN = ACCOUNTS_OPEN && Boolean(PRIVACY_URL);

/** Autor/creador: proyecto PERSONAL, no una empresa (schema.org Person). */
export const CREATOR_NAME = "Arkessiah";
export const CREATOR_URL = "https://github.com/Arkessiah";
export const REPO_URL = "https://github.com/Arkessiah/wabisabi";
