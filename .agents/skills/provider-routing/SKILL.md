---
name: provider-routing
description: Use when changing WabiSabi provider clients, model routing, provider strategies, fallback behavior, SSE streaming, Substratum/Ollama endpoints, or the Ollama cluster.
triggers: provider, proveedor, routing, enrutado, modelo, model, fallback, streaming, sse, ollama, substratum, cluster, estrategia, strategy, cortex
---

# Routing de modelos y clientes de proveedor

## Dónde vive

- `packages/terminal/src/clients/api-client.ts` — cliente OpenAI-compatible con SSE.
- `packages/terminal/src/clients/ollama-cluster.ts` — cluster de nodos Ollama.
- `packages/terminal/src/config/schema.ts` — esquema de proveedores y estrategia.
- `packages/terminal/src/cortex/` — el **modelo pequeño** local (tareas auxiliares).
  Lee `cortex/DOCUMENTATION.md`: su `CortexResult` distingue `unavailable` / `timeout` /
  `empty-output` / `invalid-output`, y **no** se debe colapsar a `null` en llamantes que actuen
  sobre la respuesta.

## Qué modelo responde (no lo alteres sin pedirlo)

- wabisabi **no enruta**: usa el modelo configurado (`--model` > config > `llama3.2`).
- El routing es de **Substratum**: con `model: "auto"` elige él en cada petición y devuelve el
  elegido en `x-routed-model`. El CLI lo anuncia y la extensión lo traza.
- `"auto"` solo vale contra Substratum: el CLI lo rechaza con un mensaje claro si la petición
  iría a Ollama, y la extensión lo acepta con Substratum aunque no salga en `/v1/models`.
- Decidido por el usuario el 2026-12-12: se retiró el `ModelRouter` local, que nunca estuvo
  conectado al CLI, y su llamada a `/v1/route`, que Substratum no tiene.

La estrategia (`providerStrategy`: `local` / `cluster` / `cloud` / `hybrid-*`) decide **qué
proveedor** atiende; el modelo dentro de Substratum lo decide Substratum.

## Reglas duras

- **El nivel de privacidad manda sobre la estrategia.** En `LOCAL_ONLY` no se contacta con
  Substratum ni con APIs cloud, aunque la estrategia lo pida y aunque el modelo local sea peor.
  La comprobación va **antes** de construir la petición, no en el manejo del error.
- **Un proveedor caído no es un proveedor sin modelos.** Un fallo de red al listar modelos debe
  propagarse como fallo, no degradar a "este nodo no tiene nada" y sacarlo del pool en silencio.
- **El fallback es explícito y visible**: si se cae a otro proveedor o modelo, el usuario tiene
  que poder saber con qué se respondió. Un fallback silencioso convierte un problema de
  conectividad en "el agente se ha vuelto tonto".
- No cachees la URL base ni el cliente entre cambios de endpoint o de estrategia.
- Timeouts y reintentos ya existen (backoff exponencial, 3 reintentos, 120 s). No añadas un
  segundo mecanismo de reintento por encima.

## Streaming SSE

- El parseo de SSE es el punto donde más se rompe la compatibilidad entre proveedores: valida
  contra Ollama **y** contra un endpoint OpenAI-compatible antes de dar por bueno un cambio.
- Una respuesta cortada a mitad de stream debe cerrar la sesión de forma limpia y dejar el
  contenido parcial, no descartarlo.

## Cluster de Ollama

- Los nodos se configuran en `providers.ollama.nodes`. Un nodo que no responde se salta;
  que **todos** fallen es un error del usuario final, no un silencio.
- No asumas que todos los nodos tienen los mismos modelos cargados.

## Validación

- Test de clasificación de tarea con ejemplos de cada categoría.
- Test del caso `LOCAL_ONLY` intentando salir a la red → debe **denegar**.
- Prueba manual contra Ollama local; el type-check no prueba el wire format.
