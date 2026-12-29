# Tools

## Propósito

Framework de definición, registro y ejecución de las herramientas que el agente puede invocar.
Este módulo es la **frontera de seguridad** entre el LLM y la máquina del usuario: todo lo que
el agente puede hacer al sistema pasa por aquí.

## Entrypoints y estructura

- `index.ts` — el framework: `defineTool`, `ToolRegistry`, `TOOL_PERMISSION_MAP`,
  `checkPermission`, `validatePathWithinProject`, `truncateOutput`, `toToolSpecs`.
- Una tool por fichero (`read.ts`, `write.ts`, `edit.ts`, `bash.ts`, `grep.ts`, `glob.ts`,
  `list.ts`, `git.ts`, `web.ts`, `update-plan.ts`, `update-todo.ts`).
- `diff.ts` — helper de renderizado de diffs para `write`/`edit`. **No es una tool** y no se registra.
- `shell.ts` — elige el shell de `bash`. **No es una tool** y no se registra.
- Tests en `__tests__/`.

**El registro NO ocurre aquí**: `packages/terminal/src/index.ts` llama a
`toolRegistry.register(...)` por cada tool. Un fichero en este directorio que no aparezca allí
no existe en runtime.

## Contrato de ejecución

`defineTool` envuelve cada `execute` con un pipeline fijo, en este orden:

1. **Validación de parámetros** con el esquema Zod de la tool.
2. **Comprobación de permiso** (`checkPermission`) → si falla devuelve un `ToolResult` con
   `metadata.error` y `metadata.permission`, sin ejecutar nada.
3. **Comprobación de privacidad** (`localToolProblem`) → con «local», ver abajo.
4. **Comprobación de abort** (`ctx.abort`) → devuelve resultado con `metadata.aborted`.
5. `execute` de la tool.
6. **Truncado de salida** (`truncateOutput`) → añade `metadata.truncated`.

Invariante: **una tool no lanza excepciones hacia fuera**. `ToolRegistry.execute` captura y
convierte a `ToolResult`, pero un error propagado pierde título y contexto. Devuelve el error
como resultado.

## Permisos

`TOOL_PERMISSION_MAP` mapea id de tool → clave de `ToolPermissions`:

| Tool | Permiso | Default |
|---|---|---|
| `read` | `allowFileRead` | `true` |
| `grep` | `allowGrep` | — |
| `glob` | `allowGlob` | — |
| `list` | `allowList` | — |
| `write`, `edit` | `allowFileWrite` | `false` |
| `bash` | `allowBash` | `false` |
| `skill` | `allowFileRead` | `true` |
| `task` | `allowDelegate` | `true` |

`checkPermission` lee la config **mergeada** (global + proyecto) en cada llamada, no cacheada.

### Toda tool registrada está mapeada (y hay un test que lo exige)

`checkPermission` devuelve `true` para cualquier id **que no esté en el mapa**: una tool nueva sin
entrada corre **sin puerta** y nadie se entera. Por eso `__tests__/permissions.test.ts` comprueba
que toda tool registrada tiene entrada, y que toda clave del mapa existe en el esquema.

`git`, `web`, `update_plan` y `update_todo` ya tienen la suya (`allowGit`, `allowWeb`,
`allowPlanWrite`). Sus **defaults son `true`**: ya corrían sin restricción, y apagarlas por sorpresa
rompería configuraciones que hoy funcionan. Lo que aportan las claves es poder apagarlas.

### Una clave ausente es DESCONOCIDA, no denegada

Si el `config.jsonc` del usuario se escribió antes de que existiera una clave, o algo reemplaza el
objeto `tools` entero, la clave no está. Tratar eso como `false` **apaga en silencio una tool que
funcionaba**. Se resuelve al default del esquema.

Pasó de verdad al añadir estas tres: un `configManager.update("tools", {...})` con las seis claves
antiguas dejó `git` denegado y tumbó 9 tests. El fallo no era del test.

### Con el nivel de privacidad «local»

Se comprueba en `defineTool`, así que vale para todos los modos y no solo para el chat:

- `web` se deniega, también hacia `localhost`: una redirección puede llevar fuera.
- `git push` y `git pull` se deniegan. El resto de git corre con `GIT_ALLOW_PROTOCOL` vacío, que corta
  cualquier otra transferencia (`remote update`, submódulos, clones parciales). Los hooks del repo no
  quedan cubiertos: pueden usar la red por su cuenta.
- `bash` solo corre con `ctx.confirmed`, que el chat pone cuando el usuario acepta **esa** llamada, y
  `/approve` no la sustituye. No se analiza el comando: cualquier lista de comandos de red se queda corta.
  En `batch`, `stream` y `collab` no hay a quién preguntar, así que se deniega.

El nivel se lee del proyecto de `ctx.projectRoot`. Quien ejecute las tools en una copia (el worktree de
un objetivo) pasa en `ctx.privacyRoot` el proyecto original: su configuración puede no estar en la copia.

## `task`: subagentes (ARK-483)

`task` delega un trabajo **de solo lectura** (roles `search`, `summarize`, `review`) en un
subagente, que corre con su propio bucle y solo puede usar `read`, `grep`, `glob` y `list`.
Un subagente no delega otra vez. El contrato (roles, tools, presupuesto de 8 pasos y 4096
tokens, el bucle y el orden en paralelo) vive en **`@wabisabi/core`** (`core/src/subagent.ts`)
y lo comparten el CLI y la extensión; `agents/subagent.ts` solo lo reexporta.

- Contra Substratum pide el modelo `auto` con la cabecera `x-substratum-task: <rol>` y
  Substratum elige un modelo para ese rol; sin Substratum usa el modelo del chat.
- Varias `task` en un mismo turno arrancan **en paralelo**; el resto de tools siguen en orden.
  Los resultados vuelven en el orden del modelo, por posición (no por id).
- Como mucho `maxSubagentsPerMessage` (0–16, 4 por defecto) por mensaje del usuario.

## Validación de rutas

`validatePathWithinProject` normaliza y rechaza cualquier ruta que resuelva **fuera del root del
proyecto**
(comprueba que el relativo no empiece por `..` ni sea absoluto). Toda tool que reciba una ruta
del LLM debe pasar por ella: es la defensa contra path traversal inducido por prompt.

Lo comprueba dos veces: con la ruta tal como se escribe y con el sitio **al que lleva**, siguiendo
los enlaces simbólicos (`realTarget`, en `path-check.ts`). Git guarda los enlaces, así que un repo
clonado puede traer uno hacia la carpeta de claves SSH del usuario.

- Un enlace que se queda dentro del proyecto funciona; uno que sale se deniega al leer y al escribir.
- Un enlace **roto** se deniega: escribir en él crearía el fichero en el sitio al que apunta.
- La tool debe abrir la misma ruta que valida. Se construye con `resolve(ctx.projectRoot, ruta)`,
  también si es absoluta: con `enlace/../x` sin normalizar, el sistema abre otra cosa.
- `goal/autonomous-policy.ts` usa el mismo `realTarget`. La extensión tiene su propia versión en
  `vscode/src/tool-executor.ts`, porque `core` no hace I/O: **un cambio aquí se repite allí**.
- No cubre `bash`. `git` tiene la suya, abajo.

### Argumentos de `git`

`git` se ejecuta **sin pedir confirmación**, así que no puede servir para lo que `read`, `write` y
`bash` tienen vedado. `escapeProblem` (en `git.ts`) deniega, también abreviadas:

- las que leen un fichero cualquiera: `--no-index`, `--pathspec-from-file`, `--file` y `-F` (en `tag` y `merge`);
- la que escribe donde se le diga: `--output`;
- las que ejecutan un programa: `--upload-pack`, `--receive-pack`, `--exec`.

En `diff` deniega además las rutas de fuera: con dos rutas y una fuera, git actúa como `--no-index`
sin que nadie lo pida. No limita lo que git hace por su cuenta: `commit` y `push` ejecutan los hooks
del repo, y en BUILD `push`, `reset` o `checkout` siguen sin confirmación.

PLAN, SEARCH y el modo autónomo solo pueden **consultar** (`git-read-only.ts`, por lista de lo
permitido): `status`, `diff`, `log`, `show` y listar ramas y remotos.

### Qué puede ejecutar cada agente

`ToolRegistry.execute` ejecuta cualquier tool registrada, se le haya ofrecido o no al modelo, y un
modelo puede nombrar una que no se le ofreció. La lista de cada agente la hace cumplir
`agents/tool-gate.ts`, en el chat, en `collab` y en `batch` (el campo `tools` de cada tarea; sin él,
`read`, `write`, `edit`, `bash`, `grep`, `glob` y `list`). En `batch`, `git` no se limita a consultas: la lista la
escribe quien prepara la tarea. `stream` no pasa por ahí.

Cambiar de agente con Tab o con la paleta cambia también sus tools y su prompt, y conserva la
conversación (`followSelectedAgent`, en `agents/base-agent.ts`). Se aplica con el siguiente mensaje;
a mitad de un turno, el cambio solo puede **quitar** tools. `/autofix` pide estar en BUILD.

## Shell de `bash`

En macOS y Linux es `SHELL`, o `/bin/bash` si no está. En Windows es **Git Bash**, que se busca a partir
de la instalación de Git (`findShell`, en `shell.ts`); sin Git para Windows, la tool devuelve un error.

- No se usa PowerShell: la lista de comandos bloqueados está escrita para sintaxis de bash.
- No se usa el `bash` del PATH: `System32\bash.exe` es WSL, otro sistema con sus propios ficheros.
- La extensión tiene su propia tool `bash` (`vscode/src/tool-executor.ts`). En Windows usa el mismo Git Bash;
  en macOS y Linux, `/bin/sh`. La búsqueda es común: `findGitBash`, en `core/src/shell.ts`.

## Truncado

La salida se trunca siempre, por longitud de línea y por bytes totales. Ninguna tool debe
asumir que su output llega entero al modelo; si el resultado importa completo, escríbelo a un
fichero y devuelve la ruta.

## Al añadir o cambiar una tool

Carga la skill `agent-tools-contract`. Resumen: definir con `defineTool` → mapear permiso →
registrar en `index.ts` → decidir si los agentes read-only (PLAN/SEARCH) la ven → test del
**caso denegado** → actualizar este fichero y `DOC/ES/referencia-cli.md`.
