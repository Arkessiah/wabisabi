# Configuración, autenticación y privacidad

> Extraído de `AGENTS.md` el 2026-08-11. Todo lo que decide **con qué credenciales**,
> **contra qué endpoint** y **con cuánta exposición** corre WabiSabi.

## Configuración global: `~/.wabisabi/config.jsonc`

JSONC (admite comentarios) para poder anotar los hosts. Lo crea el asistente de onboarding.

```jsonc
{
  "model": "llama3.2",
  "substratum": "http://localhost:3001",
  "ollama": "http://localhost:11434",
  "apiKey": "...",           // o env WABISABI_API_KEY
  "privacy": "hybrid",
  "defaultAgent": "build",
  "temperature": 0.7,
  "maxTokens": 4096,
  "streaming": true,
  "tools": {
    "allowFileRead": true,
    "allowFileWrite": false,
    "allowBash": false,
    "allowDelegate": true    // la tool task (subagentes de solo lectura)
  },
  "maxSubagentsPerMessage": 4, // 0–16; 0 = ninguno
  "profile": {               // Persiste sombreros/perfiles
    "hat": "black",
    "profile": "security",
    "style": "formal"
  }
}
```

Forma extendida con estrategia de proveedor y nodos de cluster:

```jsonc
{
  "providerStrategy": "hybrid-local-first",
  "model": "llama3.2",
  "providers": {
    "ollama": {
      "enabled": true,
      "url": "http://localhost:11434",
      "nodes": []   // cluster opcional de nodos Ollama
    },
    "substratum": {
      "enabled": true,
      "url": "http://localhost:8080",  // o el gateway de producción
      "apiKey": ""                     // vacío cuando se usa login JWT
    }
  }
}
```

## Configuración por proyecto: `.wabisabi/config.jsonc`

Mismos campos; se mergea con la global y **gana el proyecto**.

VS Code lee del mismo fichero y permite sobrescribir desde los settings
(`wabisabi.substratumUrl`, `wabisabi.ollamaUrl`, etc.).

## Modelo local y nube primero (extensión VS Code)

`wabisabi.localModel` (o `localModel` en `config.jsonc`) es el modelo que se usa **cuando el chat
cae en Ollama**. Vacío = el mismo `wabisabi.model`. Existe porque con `hybrid-cloud-first` el
`model` nombra un modelo de Substratum que el Ollama local no suele tener; sin este ajuste la
extensión cogía el primer modelo de chat que Ollama listara. Tiene que admitir *tool calling*.
«WabiSabi: Switch Model» cambia `localModel` cuando el proveedor activo es Ollama y está puesto.

Con `cloud` o `hybrid-cloud-first`, si Substratum no responde **y** Ollama no está en marcha, la
extensión ya no sigue hasta un «Cannot reach substratum» genérico: avisa de que ninguno está
disponible, por qué falló Substratum, y que hay que arrancar el modelo local y reenviar.

## Temperatura

`temperature` (0–2, **0,7 por defecto**; decisión de Antonio, 2026-12-13) se manda en cada
petición, en el CLI y en la extensión. Antes el CLI la tenía en el esquema pero no la enviaba.

| Rango | Para qué | Qué se pierde |
|---|---|---|
| 0 – 0,3 | Editar código y usar tools: menos tool calls mal formadas y nombres inventados | Puede repetirse o atascarse en un enfoque |
| 0,4 – 0,8 | Explicar, planificar, chat diario | De vez en cuando una tool call o un edit sale mal y hay que reintentar |
| 0,9 – 2 | Lluvia de ideas, nombres | Más fallos en código, tool calls rotas y datos inventados; por encima de 1,2 a menudo pierde el sentido |

Algunos modelos la ignoran o la recortan.

- **CLI:** `wabisabi config --wizard` → *Temperature*, que explica los rangos y la guarda en la
  config global. La del proyecto, si la fija, gana.
- **VS Code:** ajuste `wabisabi.temperature`, con la misma explicación. Si no se ha tocado,
  manda `config.jsonc`; si no, 0,7. Un valor fuera de 0–2 se ignora.

## Permisos de write, edit y bash en VS Code

La extensión lee `tools.allowFileWrite` y `tools.allowBash` **solo de la config global**, y en
cada llamada, así que un cambio se aplica sin recargar. Nunca de la del proyecto, porque esa llega
con el repo: un repo clonado no debe poder desactivar la pregunta.

| Valor | CLI | VS Code |
|---|---|---|
| `false` o ausente | **deniega** la tool | **pregunta** en un modal: *Allow once* / *Allow for this session* / cerrar = denegar |
| `true` | pregunta igualmente, salvo `/approve` | ejecuta sin preguntar |

La diferencia es **intencionada** (Antonio, 2026-12-13) y está comentada en `ToolGate`
(`packages/vscode/src/tool-executor.ts`). En las dos superficies, si se deniega, el modelo
recibe «Tool call was rejected by the user.».

- *Allow for this session* vale para ese permiso (ficheros **o** bash, no los dos) hasta que se
  limpia el chat.
- Un comando que parece destructivo (`rm -rf`, `dd`, `mkfs`, `format`, `drop`, `delete from`)
  **pregunta siempre**, aunque `allowBash` sea `true`, y solo ofrece *Allow once*.

## Subagentes (`task`)

El chat puede delegar trabajo **de solo lectura** (buscar, resumir, revisar) en subagentes con la
tool `task`. Solo leen (`read`, `grep`, `glob`, `list`), así que nunca preguntan nada.

- `tools.allowDelegate` (por defecto `true`): con `false` la tool no se ofrece y, si el modelo la
  pide igualmente, se deniega.
- `maxSubagentsPerMessage` (0–16, por defecto 4): cuántos subagentes como mucho por mensaje.
- Contra Substratum cada subagente pide `auto` con su rol y Substratum elige un modelo más barato
  para ese rol; con Ollama usan el mismo modelo del chat. Cada uno deja una línea con rol, modelo,
  tokens y pasos (CLI en el chat, VS Code en la traza).
- **VS Code lee los dos ajustes solo de la config global**, como los permisos de arriba; el CLI los
  lee de la config combinada (global + proyecto).

## Autenticación

### Estrategias (en orden)

1. **JWT Bearer** — tokens en `~/.wabisabi/auth.json`, cifrado **AES-256-GCM**.
2. **OAuth Device Code** — flujo interactivo de login (substratum / github).
3. **API Key fallback** — desde `WABISABI_API_KEY` o `SUBSTRATUM_API_KEY`.

### Comandos

```bash
wabisabi login substratum    # OAuth device-code flow
wabisabi login github        # GitHub OAuth
wabisabi logout              # Eliminar credenciales
```

### Sesión compartida CLI ↔ VS Code

El CLI es el **dueño** de `~/.wabisabi/auth.json`. La extensión de VS Code lee el mismo
fichero y replica el orden de descifrado (OS Keychain → fallback derivado de la máquina),
de modo que **se firma una vez y ambas superficies quedan autenticadas**.
Invariantes en `packages/auth/src/DOCUMENTATION.md`.

## Niveles de privacidad

| Nivel | Red | Modelos | Skills | Telemetría |
|-------|-----|---------|--------|------------|
| `LOCAL_ONLY` | Deshabilitada | Solo Ollama | Solo locales | Deshabilitada |
| `HYBRID` (default) | Solo Substratum | Local + fallback | Local + aprobados | Anónima |
| `SEMI_REMOTE` | Substratum + APIs | Local + Substratum + cloud | Local + compartidos | Stats de uso |
| `FULL_REMOTE` | Sin restricción | Cualquiera | Cualquiera | Completa |

El nivel se consulta con `wabisabi privacy --show` y se gestiona con `wabisabi privacy`.
El `PrivacyManager` es **autoridad de ejecución, no un aviso**: un nivel más restrictivo
debe impedir la llamada, no solo advertir en la UI.
