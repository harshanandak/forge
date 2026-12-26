import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

type Permissions = Record<string, string> | "read-all" | "write-all";
type Job = { uses?: string; permissions?: Permissions };
type Workflow = { permissions?: Permissions; jobs: Record<string, Job> };

function workflow(path: string): Workflow {
  return Bun.YAML.parse(readFileSync(path, "utf8")) as Workflow;
}

function level(value?: string): number {
  return value === "write" ? 2 : value === "read" ? 1 : 0;
}

test("local reusable workflows cannot elevate caller permissions", () => {
  const missing: string[] = [];
  for (const file of readdirSync(".github/workflows")) {
    if (!/\.ya?ml$/.test(file)) continue;
    const caller = workflow(`.github/workflows/${file}`);
    for (const [name, job] of Object.entries(caller.jobs)) {
      if (!job.uses?.startsWith("./.github/workflows/")) continue;
      const granted = job.permissions ?? caller.permissions ?? {};
      const called = workflow(job.uses);
      for (const [id, target] of Object.entries(called.jobs)) {
        const required = target.permissions ?? called.permissions ?? {};
        const scopes =
          typeof required === "string"
            ? { "*": required.split("-")[0] }
            : required;
        for (const [scope, need] of Object.entries(scopes)) {
          const have =
            typeof granted === "string"
              ? granted.split("-")[0]
              : granted[scope];
          if (level(have) < level(need))
            missing.push(
              `${file}/${name} -> ${job.uses}/${id}: ${scope}: ${need}`,
            );
        }
      }
    }
  }
  expect(missing).toEqual([]);
}, 5000);
