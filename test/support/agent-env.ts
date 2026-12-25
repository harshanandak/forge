import { AGENT_MARKERS } from "../../src/assembly/identity.ts";

export async function withoutAgentEnv<T>(run: () => Promise<T>): Promise<T> {
  const saved = [...AGENT_MARKERS, "FORGE_HARNESS"].map(
    (key) => [key, process.env[key]] as const,
  );
  for (const [key] of saved) delete process.env[key];
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
