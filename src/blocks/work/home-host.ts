import entry from "./entry.cts";

type HomeOperation = "issue.tree" | "issue.lint" | "issue.resume";
export function readHomeIssue(
  op: HomeOperation,
  call: unknown,
): Record<string, unknown> {
  const handlers = entry as unknown as Record<
    HomeOperation,
    (call: unknown) => Record<string, unknown>
  >;
  return handlers[op](call);
}
