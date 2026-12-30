import { join } from "node:path";
import { runWithin } from "./bounded.ts";

export function homeStartPlan(
  platform: NodeJS.Platform,
  job: string | undefined,
  root: string,
  consumer: string,
) {
  if (platform !== "win32" || job !== "verify-packed") return;
  const cloud = join(root, "cloud");
  return {
    cloud,
    generate: ["run", "gen"],
    install: ["install", "--frozen-lockfile"],
    args: [
      join(root, "test", "serve", "home-start.conformance.ts"),
      join(cloud, "node_modules", "wrangler", "bin", "wrangler.js"),
    ],
    bin: join(consumer, "node_modules", ".bin", "forge.cmd"),
  };
}

export async function runHomeStart(
  root: string,
  consumer: string,
  bun: string,
  node: string,
  env: NodeJS.ProcessEnv,
) {
  const plan = homeStartPlan(
    process.platform,
    process.env.GITHUB_JOB,
    root,
    consumer,
  );
  if (!plan) return;
  const timeout = 240_000;
  const cwd = plan.cloud;
  await runWithin("Home schemas", bun, plan.generate, { cwd: root }, timeout);
  await runWithin(
    "Home fixture dependencies",
    bun,
    plan.install,
    { cwd },
    timeout,
  );
  await runWithin(
    "packed Home start",
    node,
    plan.args,
    {
      cwd,
      env: { ...env, FORGE_BIN: plan.bin, WRANGLER_SEND_METRICS: "false" },
    },
    timeout,
  );
}
