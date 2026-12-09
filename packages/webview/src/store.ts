import { create } from "zustand";
import { registry } from "@covise/blocks";
import {
  emptySystem,
  lint,
  normalize,
  parseSystem,
  type Diagnostic,
  type GenerateSummary,
  type NormalizedSystem,
  type Op,
  type RunState,
  type SystemModel,
} from "@covise/core";
import { getBridge } from "./bridge";

export type Selection = { kind: "node"; id: string } | { kind: "edge"; index: number } | null;

export interface Toast {
  id: number;
  tone: "error" | "info";
  message: string;
}

interface State {
  ready: boolean;
  text: string;
  model: SystemModel;
  system: NormalizedSystem;
  diagnostics: Diagnostic[];
  parseError?: { message: string; line?: number };
  selection: Selection;
  generate?: GenerateSummary;
  generating: boolean;
  runState: RunState;
  toasts: Toast[];
  focusRequest: number;
  setDocument(text: string): void;
  select(selection: Selection): void;
  dispatch(ops: Op[], label?: string): void;
  requestGenerate(force?: boolean): void;
  setGenerated(summary: GenerateSummary): void;
  setRunState(state: RunState): void;
  pushToast(tone: Toast["tone"], message: string): void;
  dismissToast(id: number): void;
  focus(selection: Selection): void;
}

const empty = emptySystem();
let toastId = 0;

function analyse(model: SystemModel) {
  const system = normalize(model, registry);
  return { system, diagnostics: lint(system) };
}

function stillValid(selection: Selection, model: SystemModel): Selection {
  if (!selection) return null;
  if (selection.kind === "node") return model.nodes[selection.id] ? selection : null;
  return selection.index < model.edges.length ? selection : null;
}

export const useStore = create<State>((set, get) => ({
  ready: false,
  text: "",
  model: empty,
  ...analyse(empty),
  selection: null,
  generating: false,
  runState: "unknown",
  toasts: [],
  focusRequest: 0,

  setDocument(text) {
    const parsed = parseSystem(text);
    if (!parsed.ok) {
      set({ ready: true, text, parseError: { message: parsed.error, line: parsed.line } });
      return;
    }
    set({
      ready: true,
      text,
      parseError: undefined,
      model: parsed.model,
      ...analyse(parsed.model),
      selection: stillValid(get().selection, parsed.model),
    });
  },

  select(selection) {
    set({ selection });
  },

  focus(selection) {
    set({ selection, focusRequest: get().focusRequest + 1 });
  },

  dispatch(ops, label) {
    if (!ops.length) return;
    if (get().parseError) {
      get().pushToast("error", "Fix the YAML error in system.yaml before editing the diagram.");
      return;
    }
    getBridge().post({ type: "ops", ops, label });
  },

  requestGenerate(force) {
    set({ generating: true });
    getBridge().post({ type: "generate", force });
  },

  setGenerated(summary) {
    set({ generate: summary, generating: false });
  },

  setRunState(runState) {
    set({ runState });
  },

  pushToast(tone, message) {
    const id = ++toastId;
    set({ toasts: [...get().toasts.slice(-2), { id, tone, message }] });
    window.setTimeout(() => get().dismissToast(id), tone === "error" ? 8000 : 4000);
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
}));

export function diagnosticsFor(diagnostics: Diagnostic[], selection: NonNullable<Selection> | { kind: "system" }): Diagnostic[] {
  return diagnostics.filter((d) => {
    if (selection.kind === "system") return d.target.kind === "system";
    if (selection.kind === "node") return d.target.kind === "node" && d.target.id === selection.id;
    return d.target.kind === "edge" && d.target.index === selection.index;
  });
}

export function worstSeverity(diagnostics: Diagnostic[]): Diagnostic["severity"] | undefined {
  if (diagnostics.some((d) => d.severity === "error")) return "error";
  if (diagnostics.some((d) => d.severity === "warning")) return "warning";
  if (diagnostics.some((d) => d.severity === "info")) return "info";
  return undefined;
}
