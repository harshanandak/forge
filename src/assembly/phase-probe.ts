export type Phase = { name: string; ms: number; depth: number };
const key = Symbol.for("forge-phase-probe");
const owner = globalThis as typeof globalThis & {
  [key]?: { phases: Phase[]; depth: number };
};
const state = (owner[key] ??= { phases: [], depth: 0 });

export function phase<T>(name: string, run: () => T): T {
  const start = performance.now();
  const depth = state.depth++;
  try {
    return run();
  } finally {
    state.depth--;
    state.phases.push({ name, ms: performance.now() - start, depth });
  }
}

export function record(name: string, ms: number): void {
  state.phases.push({ name, ms, depth: state.depth });
}

export function takePhases(): Phase[] {
  return state.phases.splice(0);
}
