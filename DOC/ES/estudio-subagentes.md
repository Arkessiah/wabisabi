# Estudio: subagentes que el chat lanza solo, con modelos que aporta Substratum

2026-12-13. Propuesta de Antonio: si el chat detecta que una tarea se divide en subtareas, lanza
subagentes, recoge lo que devuelven y lo usa para responder. Substratum aporta modelos más
baratos o más especializados para cada tipo de trabajo. **Decidido por Antonio el mismo día (D7 en TREE.md):** opción A; el modelo de cada rol lo elige Substratum (`auto` + pista de rol); al principio los subagentes solo leen; sin Substratum hay subagentes con el modelo local. Quedan abiertas las decisiones 5 y 6.

## Qué hay hoy

| Pieza | Estado |
|---|---|
| `wabisabi collab` (`terminal/src/agents/coordinator.ts`) | **Funciona, pero aparte del chat.** Pide un plan JSON (search/plan/build con dependencias) y ejecuta cada tarea con su propio bucle de tools. Solo va en paralelo si el modelo devuelve `strategy: "parallel"`. Usa **el mismo modelo** para todo. No sintetiza: imprime OK/FAIL. No tiene tests |
| Tool para delegar desde el chat | **No existe.** No hay tool `task`/`agent` |
| `ApiClient.agentsList` / `agentRun` | Existen, pero nadie los llama |
| `cortex` (Ollama `qwen2.5:0.5b`) | Clasifica, resume y compacta en local. No delega |
| Extensión VS Code | Nada parecido: build/plan/search son solo personalidades |
| Substratum `packages/subagents` y `packages/agents` | **Código muerto:** stubs, nadie los importa, no llaman a ningún modelo |
| Substratum `/v1/agents/:id/run` | Conectado y facturado, pero es una sola llamada **sin tools** |
| Substratum `/v1/oracle` | Conectado: varios modelos y un agregador (D75) |
| Catálogo de modelos con precio | **Existe:** `theoracle/src/services/model-router.ts` (coste por token, tamaño, calidad, velocidad, capacidades; locales a 0) |
| Routing `auto` | El gateway siempre manda `taskType: "general"` y la complejidad sale **solo del largo del texto**. Nunca elige un modelo "small" |
| Facturación | Chat, agents/run y oracle cobran al mismo usuario por llamada |

Decisiones que condicionan el diseño: **D3/D54 de Substratum** (el gateway no ejecuta tools, las
ejecuta el cliente) y **D1 de wabisabi** (el routing es de Substratum, con `auto`).

## Opciones

### A. Orquesta el cliente y Substratum elige el modelo de cada rol (recomendada)
- wabisabi añade una tool **`task`** (delegar). El modelo principal la llama con un objetivo y
  un rol: `search` (leer y buscar), `summarize`, `review`, `plan`…
- El subagente corre **en el cliente** su propio bucle, con las tools de su rol y un
  presupuesto (iteraciones y tokens). Devuelve un resumen, que entra en el chat como resultado
  de la tool, y el modelo principal sintetiza.
- Pide a Substratum `model: "auto"` con una **pista de rol** (cabecera o campo). Substratum la usa
  como `taskType` y tope de tamaño en el router que ya tiene precios, y devuelve el modelo
  elegido y el coste.
- Encaja con D3 (tools en el cliente) y D1 (Substratum elige el modelo). Reutiliza parte del
  `AgentCoordinator`.
- Contras: cada subagente es una sesión más que se cobra. Los modelos pequeños hacen peor las
  tool calls (es lo que vimos con qwen). Varios subagentes que escriben a la vez se pisarían.

### B. Orquesta Substratum (agent-runner en el servidor)
- Es lo que plantea `substratum/DOC/ES/plan-hacer-real-punto2.md`.
- Choca con D3/D54: los ficheros están en la máquina del usuario. Haría falta subir el código a
  un sandbox (D27, gVisor). Es mucho más grande, y en modo `LOCAL_ONLY` no se puede usar.
- Tiene sentido más adelante para agentes sin repo local (web, investigación).

### C. Ampliar `collab` (planificar primero, comando explícito)
- Es lo más barato, pero no hace lo que pides: no lo decide el chat, lo pides tú.

## Rebanadas propuestas para A
1. **Substratum:** que `auto` acepte la pista de rol y pase de `"general"` fijo a un `taskType`
   real con tope de tamaño. Devolver modelo y coste en cabeceras. Tests de cada rol.
2. **CLI:** tool `task` solo con roles de **lectura** (`search`, `summarize`, `review`), con
   presupuesto, en el mapa de permisos, con test del caso denegado. El chat muestra qué
   subagente corrió, con qué modelo y cuánto costó.
3. Subagentes de lectura **en paralelo**.
4. Roles que escriben (`build`), siempre de uno en uno y por la misma puerta de permisos.
5. Extensión VS Code: el mismo contrato, que pasaría a `core`.

## Decisiones de Antonio
1. ¿Opción A, B o C?
2. ¿Quién elige el modelo de cada rol: Substratum con `auto` y la pista (D1), o una tabla
   rol→modelo fija en la config?
3. ¿Los subagentes empiezan solo leyendo, o pueden escribir y ejecutar desde el principio?
4. Sin Substratum (solo Ollama local): ¿hay subagentes, con el mismo modelo local o con cortex?
5. Topes de coste: ¿límite de subagentes y de tokens por mensaje?
6. ¿Empezamos por el CLI y luego la extensión, o por las dos a la vez?
