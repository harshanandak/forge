import { execFileSync } from "node:child_process";

const repo = "harshanandak/forge";
type Gh = (args: string[]) => string;
type Run = {
  databaseId: number;
  headSha: string;
  headBranch: string;
  event: string;
  status: string;
  conclusion: string;
};
type Job = { databaseId: number; name: string; conclusion: string };

const realGh: Gh = (args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    windowsHide: true,
  });

export function findPackage(commit: string, gh: Gh = realGh): string {
  if (!/^[0-9a-f]{40}$/.test(commit))
    throw new Error("Pass a full commit hash");
  const fields = "databaseId,headSha,headBranch,event,status,conclusion";
  const list = `run list -R ${repo} --workflow ci.yml --branch main --commit ${commit} -L 100 --json ${fields}`;
  const runs = (JSON.parse(gh(list.split(" "))) as Run[]).filter(
    (run) =>
      run.headSha === commit &&
      run.headBranch === "main" &&
      ["push", "schedule", "workflow_dispatch"].includes(run.event) &&
      run.status === "completed" &&
      run.conclusion === "success",
  );
  for (const { databaseId } of runs) {
    const view = `run view ${databaseId} -R ${repo} --json jobs`;
    const { jobs } = JSON.parse(gh(view.split(" "))) as { jobs: Job[] };
    const pack = jobs.find(
      (job) => job.name === "Pack artifact" && job.conclusion === "success",
    );
    if (!pack) continue;
    const log = gh(
      `run view -R ${repo} --job ${pack.databaseId} --log`.split(" "),
    );
    const found = log.matchAll(/\b([0-9a-f]{64}) {2}southbrick-forge\.tgz/g);
    const [digest, ...others] = new Set([...found].map((match) => match[1]));
    if (!digest || others.length)
      throw new Error("The CI log does not show one digest");
    return `gh run download ${databaseId} -R ${repo} -n packed-package -D forge-package\nsha256 ${digest}`;
  }
  throw new Error(`No completed, successful CI run of main packed ${commit}`);
}

if (import.meta.main)
  try {
    console.log(findPackage(process.argv[2] ?? ""));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
