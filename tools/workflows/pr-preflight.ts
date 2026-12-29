import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { bunRevision } from "../bun-builtin.ts";
import lintVersion from "../bun-lint-version.json" with { type: "json" };
import { sourceScans } from "./source-scans.ts";

const USAGE =
  "usage: bun tools/workflows/pr-preflight.ts [--all | --filter <pattern>]";

export type Step = { name: string; args: string[] };

export function preflightSteps(
  argv: readonly string[],
  revision: string | undefined,
): Step[] {
  const { values } = parseArgs({
    args: [...argv],
    options: { all: { type: "boolean" }, filter: { type: "string" } },
  });
  if (values.all && values.filter !== undefined)
    throw new Error("--all and --filter cannot be combined");
  if (values.filter === "") throw new Error("--filter needs a pattern");
  const pinned =
    revision === lintVersion.revision
      ? []
      : ["x", `bun@${lintVersion.package}`];
  const scans = sourceScans();
  const tests: Step[] = values.all
    ? [{ name: "all tests", args: ["run", "test"] }]
    : values.filter === undefined
      ? [
          {
            name: "affected tests",
            args: [
              ...["run", "test:changed"],
              ...scans.flatMap((path) => ["--path-ignore-patterns", path]),
            ],
          },
          {
            name: "source scans",
            args: ["test", "--timeout", "30000", ...scans],
          },
        ]
      : [
          { name: "build", args: ["run", "build"] },
          {
            name: "filtered tests",
            args: ["test", "--timeout", "30000", values.filter],
          },
        ];
  return [
    { name: "typecheck", args: ["run", "check"] },
    { name: "lint", args: [...pinned, "run", "lint"] },
    { name: "format", args: [...pinned, "run", "fmt", "--check"] },
    ...tests,
  ];
}

export function runSteps(
  steps: readonly Step[],
  run: (step: Step) => number | null,
  write: (line: string) => void,
): number {
  for (const [index, step] of steps.entries()) {
    write(`preflight: ${step.name}`);
    const status = run(step);
    if (status === 0) continue;
    const code = status === null || status === 2 ? 2 : 1;
    write(
      `preflight ${code === 2 ? "INCOMPLETE" : "FAIL"}: ${step.name}; do not push`,
    );
    for (const skipped of steps.slice(index + 1))
      write(`preflight INCOMPLETE: ${skipped.name} did not run`);
    return code;
  }
  write("preflight PASS");
  return 0;
}

if (import.meta.main) {
  let steps: Step[];
  try {
    steps = preflightSteps(
      process.argv.slice(2),
      bunRevision(process.execPath),
    );
  } catch (error) {
    console.error(`${String(error)}\n${USAGE}`);
    process.exit(2);
  }
  process.exit(
    runSteps(
      steps,
      (step) =>
        spawnSync(process.execPath, step.args, {
          stdio: "inherit",
          windowsHide: true,
        }).status,
      (line) => console.log(line),
    ),
  );
}
