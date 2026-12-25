import { AGENT_MARKERS } from "../../src/assembly/identity.ts";

export function attendedSession() {
  const previous = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
    (key) => [key, process.env[key]] as const,
  );
  for (const [key] of previous) delete process.env[key];
  return {
    [Symbol.dispose]() {
      for (const [key, value] of previous)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    },
  };
}
