import { spyOn } from "bun:test";

export function watchAgentAudit() {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((value: unknown) => {
    lines.push(String(value));
  });
  return {
    rows: () =>
      lines.flatMap((line) => {
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          return row.audit === "agent-session" ? [row] : [];
        } catch {
          return [];
        }
      }),
    restore: () => spy.mockRestore(),
  };
}
