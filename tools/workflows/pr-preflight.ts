import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { bunRevision } from "../bun-builtin.ts";
import lintVersion from "../bun-lint-version.json" with { type: "json" };
import { errorRetryTest, repositoryRoot, sourceScans } from "./source-scans.ts";

const USAGE =
  "usage: bun tools/workflows/pr-preflight.ts [--affected | --all | --filter <pattern>]";

export type Step = { name: string; args: string[]; requiresPass?: boolean };

export function preflightSteps(
  argv: readonly string[],
  revision: string | undefined,
): Step[] {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      affected: { type: "boolean" },
      all: { type: "boolean" },
      filter: { type: "string" },
    },
  });
  if (Object.keys(values).length > 1)
    throw new Error("choose only one of --affected, --all or --filter");
  if (values.filter === "") throw new Error("--filter needs a pattern");
  const pinned =
    revision === lintVersion.revision
      ? []
      : ["x", `bun@${lintVersion.package}`];
  const steps: Step[] = [
    { name: "typecheck", args: ["run", "check"] },
    { name: "lint", args: [...pinned, "run", "lint"] },
    { name: "format", args: [...pinned, "run", "fmt", "--check"] },
  ];
  if (values.all) {
    steps.push({
      name: "all tests",
      args: ["run", "test"],
      requiresPass: true,
    });
  } else if (values.filter !== undefined) {
    steps.push(
      { name: "error codes", args: ["test", errorRetryTest] },
      { name: "build", args: ["run", "build"], requiresPass: true },
      {
        name: "filtered tests",
        args: ["test", "--timeout", "30000", values.filter],
        requiresPass: true,
      },
    );
  } else {
    const scans = sourceScans();
    steps.push(
      { name: "build", args: ["run", "build"] },
      {
        name: "source scans",
        args: ["test", "--timeout", "30000", ...scans],
      },
    );
    if (values.affected)
      steps.push({
        name: "affected tests",
        args: [
          "run",
          "test:changed",
          ...scans.flatMap((path) => ["--path-ignore-patterns", path]),
        ],
        requiresPass: true,
      });
  }
  return steps;
}

export function runSteps(
  steps: readonly Step[],
  run: (step: Step, cwd: string) => number | null,
  write: (line: string) => void,
): number {
  let result = 0;
  for (const step of steps) {
    if (result !== 0 && step.requiresPass) {
      write(`preflight INCOMPLETE: ${step.name} did not run`);
      continue;
    }
    write(`preflight: ${step.name}`);
    const status = run(step, repositoryRoot);
    if (status === 0) continue;
    const code = status === null || status === 2 ? 2 : 1;
    write(
      `preflight ${code === 2 ? "INCOMPLETE" : "FAIL"}: ${step.name}; do not push`,
    );
    if (result !== 1) result = code;
  }
  if (result === 0) write("preflight PASS");
  return result;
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
      (step, cwd) =>
        spawnSync(process.execPath, step.args, {
          cwd,
          stdio: "inherit",
          windowsHide: true,
        }).status,
      (line) => console.log(line),
    ),
  );
}
