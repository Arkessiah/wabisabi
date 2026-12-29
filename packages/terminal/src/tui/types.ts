/**
 * TUI Types & Interfaces
 *
 * Abstracts all terminal I/O so BaseAgent is UI-agnostic.
 * Two implementations: LegacyTerminalIO (readline) and TuiTerminalIO (panels).
 */

import type { ActiveTask, PinnedItem } from "../ram/schema.js";
import type { AgentType } from "../services/agent-switcher.js";

// ── Header Info ──────────────────────────────────────────────

export interface HeaderInfo {
  agent: AgentType;
  agentLabel: string;
  model: string;
  provider: string;
  sessionId: string;
  tokens: { prompt: number; completion: number; total: number };
  contextUsage: number; // 0-1 percentage
}

// ── Spinner Handle ───────────────────────────────────────────

export interface SpinnerHandle {
  stop(finalText?: string): void;
  update(text: string): void;
}

// ── Command Palette ──────────────────────────────────────────

export type PaletteSection = "agents" | "sources" | "models" | "tokens" | "providers" | "sessions" | "profiles" | "strategies" | "settings";

export interface PaletteItem {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  active?: boolean;
  section: PaletteSection;
  /** Heading of the section, when its id is not clear enough. */
  sectionTitle?: string;
}

/** The part of the palette that belongs to the running agent. */
export interface PaletteChoices {
  items(): PaletteItem[];
  /** Returns false when the item is not one of its own. */
  choose(result: PaletteResult): Promise<boolean>;
}

export interface PaletteResult {
  section: PaletteSection;
  itemId: string;
}

// ── Terminal I/O Interface ───────────────────────────────────

export interface TerminalIO {
  // Lifecycle
  init(): Promise<void>;
  destroy(): void;

  // Output
  writeOutput(text: string): void;
  writeStreamToken(chunk: string): void;
  writeToolResult(toolName: string, title: string, success: boolean): void;
  writeStatus(text: string): void;
  writeError(text: string): void;

  // Input
  readInput(prompt: string): Promise<string>;
  confirm(message: string): Promise<boolean>;

  // UI State
  updateHeader(info: Partial<HeaderInfo>): void;
  updateTaskQueue(tasks: ActiveTask[]): void;
  updatePins(pins: PinnedItem[]): void;

  // Spinner
  showSpinner(text: string): SpinnerHandle;

  // Overlays
  openCommandPalette(items: PaletteItem[]): Promise<PaletteResult | null>;
  /** What Ctrl+P shows and does about sources and models. */
  setPaletteChoices?(choices: PaletteChoices): void;

  // Screen
  clearOutput(): void;

  // Capabilities
  readonly isTui: boolean;
}

// ── Panel Bounds ─────────────────────────────────────────────

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// ── Key Event ────────────────────────────────────────────────

export interface KeyEvent {
  raw: string;
  name: string;
  ctrl: boolean;
  shift: boolean;
  meta: boolean;
  sequence: string;
}

// ── Layout Config ────────────────────────────────────────────

export interface LayoutConfig {
  headerHeight: number;
  inputHeight: number;
  taskPanelWidth: number;
  taskPanelVisible: boolean;
  minWidth: number;
  minHeight: number;
}

export const DEFAULT_LAYOUT: LayoutConfig = {
  headerHeight: 3,
  inputHeight: 2,
  taskPanelWidth: 28,
  taskPanelVisible: true,
  minWidth: 80,
  minHeight: 24,
};
