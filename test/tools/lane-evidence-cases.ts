export type LaneEvidenceRefusalTransport = "cli" | "hook";

export interface LaneEvidenceRefusalCase {
  name: string;
  patch: Record<string, unknown>;
  transport: LaneEvidenceRefusalTransport;
  scenario?: string;
}

export interface LaneEvidenceRefusalGroup {
  name: string;
  cases: LaneEvidenceRefusalCase[];
}

export interface LaneEvidenceRefusalContext {
  id: string;
  pr: string;
}

function cli(
  name: string,
  patch: Record<string, unknown>,
  scenario?: string,
): LaneEvidenceRefusalCase {
  return scenario === undefined
    ? { name, patch, transport: "cli" }
    : { name, patch, transport: "cli", scenario };
}

export function laneEvidenceRefusalGroups(
  context: LaneEvidenceRefusalContext,
  executable: string,
): LaneEvidenceRefusalGroup[] {
  const action = {
    lane: context.id,
    step: "rebuild",
    n: 1,
    kind: "run",
    why: "Read the runtime version",
    expect: "A version string",
    budget: { actions: 1, records: 0 },
    argv: [executable, "--version"],
  };
  const dot = (repo: string): string => context.pr.replace("project", repo);
  const forbidden = ["holder", "command", "argv", "env", "prompt"].map(
    (field) =>
      cli(`forbidden-${field}`, {
        [field === "prompt" ? "command" : field]: {},
      }),
  );
  return [
    {
      name: "forbidden-fields",
      cases: forbidden,
    },
    {
      name: "required-shape-url",
      cases: [
        cli("missing-head", { head: undefined }),
        cli("missing-id", { id: undefined }),
        cli("short-head", { head: "short" }),
        cli("short-digest", { digest: "sha256:short" }),
        cli("relative-workspace", { workspace: "relative" }),
        cli("head-branch", { branch: "HEAD" }),
        cli("external-pr-host", { pr: "https://example.com/a/b/pull/1" }),
        cli("dot-repository", { pr: dot(".") }),
        cli("dot-dot-repository", { pr: dot("..") }),
      ],
    },
    {
      name: "revision-transition-action",
      cases: [
        cli("zero-generation", { generation: 0 }),
        cli("unsafe-revision", {
          expectRevision: Number.MAX_SAFE_INTEGER + 1,
        }),
        cli("run-transition", { transition: "run" }),
        cli("harness-kind", { kind: "harness" }),
        cli("premature-reservation", { reservation: 1 }),
        cli("premature-result", { result: "PASS" }),
        cli("invalid-settle-reservation", {
          transition: "settle",
          reservation: 1,
        }),
        cli("invalid-settle-observed", {
          transition: "settle",
          reservation: 1,
          result: "observed",
        }),
        cli("arbitrary-action", { action }),
      ],
    },
    {
      name: "hook-size-settlement",
      cases: [
        {
          name: "oversized-hook-pr",
          patch: { pr: context.pr.replace("project", "a".repeat(300_000)) },
          transport: "hook",
          scenario: "oversized-hook",
        },
        cli(
          "settlement-missing-reservation",
          { transition: "settle", expectRevision: 1, result: "PASS" },
          "missing-reservation",
        ),
      ],
    },
  ];
}
