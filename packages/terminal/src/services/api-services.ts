/**
 * Services the user pays with their own API key: any OpenAI-compatible one.
 *
 * Name and address live in `~/.wabisabi/api-services.json`; the key, only in the
 * system keychain. Not in the config on purpose: a cloned project's config
 * overrides the user's, and could send a key to another address.
 */

import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { platform } from "os";
import { dirname, join } from "path";
import { z } from "zod";
import { configManager } from "../config/index.js";
import { atomicWriteFileSync } from "../utils/atomic-write.js";
import { deleteKeychainPassword, getKeychainPassword, isKeychainAvailable } from "../utils/keychain.js";
import { tr } from "./language.js";
import { ModelRouteError } from "./model-route.js";

/** Shown as it is, like any other choice that cannot be followed. */
export class ApiServiceError extends ModelRouteError {
  constructor(message: string) {
    super(message);
    this.name = "ApiServiceError";
  }
}

const ServiceSchema = z.object({ name: z.string(), url: z.string() });
export type ApiService = z.infer<typeof ServiceSchema>;

const RESERVED = ["ollama", "substratum", "api", "auto"];
/** What real keys are made of. It also keeps them from being read as a command by `security`. */
const KEY_FORMAT = /^[A-Za-z0-9._~+/=:-]{8,512}$/;

const file = () => join(dirname(configManager.getGlobalConfigPath()), "api-services.json");

/** Read every time: the daemon and open sessions see what is added or removed. */
export function listServices(): ApiService[] {
  if (!existsSync(file())) return [];
  try {
    const services = z.array(ServiceSchema).parse(JSON.parse(readFileSync(file(), "utf-8")));
    for (const { name, url } of services) {
      if (checkName(name) !== name || checkUrl(url) !== url) throw new Error("not written by us");
    }
    return services;
  } catch {
    throw new ApiServiceError(tr(`No se entiende ${file()}`, `Cannot read ${file()}`));
  }
}

/** Models are written `service/model`: two services may have one with the same name. */
export function serviceOf(model: string): ApiService | undefined {
  return listServices().find((s) => model.startsWith(`${s.name}/`));
}

/**
 * A service's model needs API keys enabled. Without this, a request would send the
 * code to Ollama or Substratum under a name that is not theirs.
 */
export function assertServiceEnabled(model: string, sources: readonly string[]): void {
  const service = sources.includes("api") ? undefined : serviceOf(model);
  if (service) {
    throw new ApiServiceError(tr(
      `"${model}" es de tu servicio ${service.name}, y las API keys no están marcadas. Márcalas en la sesión con /sources api.`,
      `"${model}" is from your service ${service.name}, and API keys are not enabled. Enable them in the session with /sources api.`,
    ));
  }
}

function checkName(name: string): string {
  const id = name.toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || RESERVED.includes(id)) {
    throw new ApiServiceError(tr(
      `Nombre no válido: "${name}". Usa letras, números y guiones; no valen ${RESERVED.join(", ")}.`,
      `Invalid name: "${name}". Use letters, numbers and dashes; ${RESERVED.join(", ")} are taken.`,
    ));
  }
  return id;
}

/** Where http is accepted: this machine, the local network, or Tailscale, which encrypts on its own. */
function isPrivateHost(host: string): boolean {
  return (
    host.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(\.\d+){2}$/.test(host) || host.startsWith("[fd7a:115c:a1e0:") ||
    host === "localhost" || host === "[::1]" || host.endsWith(".local") ||
    /^(127|10)(\.\d+){3}$/.test(host) || /^192\.168(\.\d+){2}$/.test(host) || /^172\.(1[6-9]|2\d|3[01])(\.\d+){2}$/.test(host)
  );
}

function checkUrl(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  // A quote or a space would end the address early inside a `security` command.
  const odd = !url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash;
  if (odd || !/^[A-Za-z0-9._~:/[\]%-]+$/.test(url.href)) {
    throw new ApiServiceError(tr(
      "Dirección no válida. Ejemplo: https://api.openai.com/v1",
      "Invalid address. Example: https://api.openai.com/v1",
    ));
  }
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
    throw new ApiServiceError(tr(
      "La dirección tiene que empezar por https: con http cualquiera en el camino vería la clave.",
      "The address must start with https: over http anyone on the way could read the key.",
    ));
  }
  return url.href.replace(/\/+$/, "");
}

// ── Keys ───────────────────────────────────────────────────────

/** The address is part of the entry: if it changes in the file, there is no key to send there. */
const entry = ({ name, url }: ApiService) => ({ service: `com.wabisabi.api.${name}`, account: url });

/** Encrypted for this Windows user (DPAPI), apart from the session's own key. */
function windowsPath({ name, url }: ApiService): string {
  const id = createHash("sha256").update(url).digest("hex").slice(0, 16);
  return join(process.env.LOCALAPPDATA ?? "", "wabisabi-keys", `${name}-${id}.cred`);
}

/**
 * Values go in the environment: arguments show up in the process list. Only .NET
 * calls, no cmdlets: opened from PowerShell 7, this one inherits its modules and
 * cannot load the ones that encrypt.
 */
function powershell(script: string, values: Record<string, string>): string {
  return execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::LoadWithPartialName('System.Security'); ${script}`], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, ...values },
  }).trim();
}

/** The system keychain. An object so tests can replace it. */
export const keyStore = {
  get(service: ApiService): string | null {
    if (platform() !== "win32") return getKeychainPassword(entry(service)) || null;
    const path = windowsPath(service);
    if (!existsSync(path)) return null;
    try {
      return powershell(
        "$b = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($env:WABI_PATH), $null, 'CurrentUser'); " +
          "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($b))",
        { WABI_PATH: path },
      ) || null;
    } catch {
      return null;
    }
  },

  /** True only if it can be read back. */
  set(service: ApiService, key: string): boolean {
    if (!isKeychainAvailable()) return false;
    const { service: name, account } = entry(service);
    try {
      if (platform() === "darwin") {
        // -i reads the command from stdin, so the key is not in the process list.
        execFileSync("security", ["-i"], {
          input: `add-generic-password -a "${account}" -s "${name}" -w "${key}" -U\n`,
          stdio: ["pipe", "ignore", "ignore"],
        });
      } else if (platform() === "win32") {
        mkdirSync(dirname(windowsPath(service)), { recursive: true });
        powershell(
          "$b = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($env:WABI_KEY), $null, 'CurrentUser'); " +
            "[IO.File]::WriteAllBytes($env:WABI_PATH, $b)",
          { WABI_KEY: key, WABI_PATH: windowsPath(service) },
        );
      } else {
        execFileSync("secret-tool", ["store", "--label", name, "service", name, "account", account], {
          input: key,
          stdio: ["pipe", "ignore", "ignore"],
        });
      }
    } catch {
      return false;
    }
    return keyStore.get(service) === key;
  },

  delete(service: ApiService): boolean {
    if (platform() !== "win32") {
      deleteKeychainPassword(entry(service));
      return keyStore.get(service) === null;
    }
    rmSync(windowsPath(service), { force: true });
    return !existsSync(windowsPath(service));
  },
};

function keyOf(service: ApiService): string {
  const key = keyStore.get(service);
  if (!key) {
    throw new ApiServiceError(tr(
      `No se puede leer la clave de ${service.name} en el llavero del sistema. Añádela otra vez: wabisabi keys add ${service.name} ${service.url}`,
      `Cannot read the key of ${service.name} from the system keychain. Add it again: wabisabi keys add ${service.name} ${service.url}`,
    ));
  }
  return key;
}

// ── Requests ───────────────────────────────────────────────────

/** With `withKey`, the only way a key gets into a request: always to its own service's address. */
export function serviceFetch(service: ApiService, path: string, init: RequestInit = {}): Promise<Response> {
  return withKey(service, keyOf(service), path, init);
}

async function withKey(service: ApiService, key: string, path: string, init: RequestInit): Promise<Response> {
  const response = await fetch(`${service.url}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    // A redirect would take the code, and maybe the key, to another address.
    redirect: "manual",
  });
  if (response.ok) return response;
  // Some services repeat the key in the error, and errors end up on screen and in sessions.
  const text = (await response.text().catch(() => "")).split(key).join("***");
  const redirected = response.status < 400;
  const retryAfter = response.headers.get("retry-after");
  return new Response(redirected ? tr(`${service.name} manda a otra dirección, y no se sigue`, `${service.name} redirects to another address, which is not followed`) : text, {
    status: redirected ? 421 : response.status,
    statusText: response.statusText,
    headers: retryAfter ? { "Retry-After": retryAfter } : {},
  });
}

async function fetchModels(service: ApiService, key: string): Promise<string[]> {
  let response: Response;
  try {
    response = await withKey(service, key, "/models", { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new ApiServiceError(tr(`${service.name} no responde (${service.url})`, `${service.name} is not responding (${service.url})`));
  }
  if (response.status === 401 || response.status === 403) {
    throw new ApiServiceError(tr(`${service.name} no acepta la clave`, `${service.name} does not accept the key`));
  }
  const data = response.ok ? ((await response.json().catch(() => null)) as { data?: Array<{ id: string }> } | null) : null;
  if (!Array.isArray(data?.data)) {
    throw new ApiServiceError(tr(
      `${service.name} no da su lista de modelos en ${service.url}/models (HTTP ${response.status})`,
      `${service.name} does not give its models at ${service.url}/models (HTTP ${response.status})`,
    ));
  }
  return data.data.map((m) => `${service.name}/${m.id}`);
}

export async function serviceModels(service: ApiService): Promise<string[]> {
  return fetchModels(service, keyOf(service));
}

// ── Changes ────────────────────────────────────────────────────

function save(services: ApiService[]): void {
  mkdirSync(dirname(file()), { recursive: true });
  atomicWriteFileSync(file(), JSON.stringify(services, null, 2), { mode: 0o600 });
}

/** Saves nothing unless the service accepts the key. Returns how many models it has. */
export async function addService(rawName: string, rawUrl: string, rawKey: string): Promise<{ service: ApiService; models: number }> {
  const service = { name: checkName(rawName), url: checkUrl(rawUrl) };
  const key = rawKey.trim();
  if (!KEY_FORMAT.test(key)) {
    throw new ApiServiceError(tr(
      "Eso no parece una API key: está vacía, es muy corta o tiene caracteres raros.",
      "That does not look like an API key: it is empty, too short or has odd characters.",
    ));
  }
  const services = listServices();
  const models = await fetchModels(service, key);
  if (!keyStore.set(service, key)) {
    throw new ApiServiceError(tr(
      "No se pudo guardar la clave en el llavero del sistema. No se ha guardado en ningún otro sitio.",
      "The key could not be saved in the system keychain. It has not been saved anywhere else.",
    ));
  }
  const old = services.find((s) => s.name === service.name);
  save([...services.filter((s) => s !== old), service]);
  if (old && old.url !== service.url) keyStore.delete(old);
  return { service, models: models.length };
}

/** Checked before asking for the key, so a typo does not cost typing it twice. */
export function checkService(name: string, url: string): void {
  checkName(name);
  checkUrl(url);
}

export function removeService(name: string): ApiService {
  const services = listServices();
  const service = services.find((s) => s.name === name.toLowerCase());
  if (!service) throw new ApiServiceError(tr(`No hay ningún servicio "${name}".`, `There is no service "${name}".`));
  if (!keyStore.delete(service)) {
    throw new ApiServiceError(tr("No se pudo borrar la clave del llavero del sistema.", "The key could not be deleted from the system keychain."));
  }
  save(services.filter((s) => s !== service));
  return service;
}
