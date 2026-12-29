/** Texts of the source and model selectors, shared by the palette and the plain commands. */

import type { SourceModels } from "../clients/api-client.js";
import { tr } from "../services/language.js";
import { activeSources, SOURCE_NAMES, SOURCES, type Source } from "../services/model-route.js";
import type { PaletteItem } from "./types.js";

/** Kept short: the palette is 60 columns wide. */
function explain(source: Source): string {
  return {
    ollama: tr("en tu equipo, gratis", "on your machine, free"),
    substratum: tr("en la nube, gasta tu saldo", "in the cloud, uses your credit"),
  }[source];
}

/** What a set of sources means, in one line. */
export function summary(sources: Source[]): string {
  if (sources.length > 1) {
    const names = sources.map((s) => SOURCE_NAMES[s]).join(" + ");
    return tr(
      `Puedes usar ${names}. El modelo que elijas decide a dónde va.`,
      `You can use ${names}. The model you pick decides where it goes.`,
    );
  }
  return sources[0] === "ollama"
    ? tr("Solo Ollama: tu código no va a ningún modelo en la nube.", "Only Ollama: your code goes to no cloud model.")
    : tr(`Solo ${SOURCE_NAMES[sources[0]]}: tu código va a la nube.`, `Only ${SOURCE_NAMES[sources[0]]}: your code goes to the cloud.`);
}

export function sourceItems(): PaletteItem[] {
  const active = activeSources();
  return SOURCES.map((source) => ({
    id: source,
    label: SOURCE_NAMES[source],
    description: explain(source),
    icon: active.includes(source) ? "☑" : "☐",
    section: "sources" as const,
    sectionTitle: tr("De dónde vienen los modelos (Enter marca o quita)", "Where models come from (Enter ticks or unticks)"),
  }));
}

/** Opens the list: loading it takes a request to each source, too slow for Ctrl+P itself. */
export function modelsItem(current: string): PaletteItem {
  return {
    id: "pick",
    label: tr("Elegir modelo...", "Pick a model..."),
    description: tr(`ahora: ${current}`, `now: ${current}`),
    section: "models",
    sectionTitle: tr("Modelo", "Model"),
  };
}

export function modelItems(
  lists: Array<{ source: Source; list: SourceModels }>,
  current: string,
  currentSource?: Source,
): PaletteItem[] {
  return lists.flatMap(({ source, list }) =>
    (list.ok ? list.models : []).map((model) => ({
      id: `${source}|${model}`,
      label: model,
      description: model === "auto" ? tr("Substratum elige por ti", "Substratum picks for you") : SOURCE_NAMES[source],
      active: model === current && (!currentSource || currentSource === source),
      section: "models" as const,
      sectionTitle: tr("Elige modelo (escribe para buscar)", "Pick a model (type to search)"),
    })),
  );
}

export function sourcesText(): string {
  const rows = sourceItems().map((i) => `  ${i.icon} ${i.id.padEnd(11)} ${i.description}`);
  return [
    "",
    `  ${tr("De dónde vienen los modelos", "Where models come from")}`,
    ...rows,
    `  ${tr("Cámbialo con las que quieras:", "Change it with the ones you want:")} /sources ollama substratum`,
    "",
  ].join("\n");
}

export function modelsText(items: PaletteItem[]): string {
  const rows = items.map((i) => {
    const source = i.id.slice(0, i.id.indexOf("|"));
    return `  ${i.active ? "✓" : " "} ${i.label.padEnd(32)} ${source}`;
  });
  return [
    ...rows,
    `  ${tr("Elige con: /model <modelo> <fuente>", "Pick with: /model <model> <source>")}`,
    "",
  ].join("\n");
}
