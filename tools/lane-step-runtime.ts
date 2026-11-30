import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { resolveOutside } from "../src/assembly/providers.ts";
import checkEntry from "../src/blocks/check/entry.cts";
import type {
  PullIdentity,
  PullRequestAddress,
} from "../src/blocks/check/types.ts";
import { validateResultEnvelope } from "../src/generated/validators.ts";
import type { ProcessPort } from "../src/ports/process.ts";
import { record } from "../src/surface/dispatch.ts";
import type { EvidenceStep, LaneStepContext } from "./lane-step-contract.ts";

type Native =
  "issue.show" | "lane.show" | "lane.evidence" | "pr.state" | "check.gate";
type Git = (cwd: string, ...args: string[]) => Promise<string>;
const { matchPullIdentity } = checkEntry as unknown as {
  matchPullIdentity: (
    address: PullRequestAddress,
    value: unknown,
    expected: { head: string; branch: string },
  ) => PullIdentity | undefined;
};

export class StepFailure extends Error {
  readonly field: string;
  constructor(field: string, code: string) {
    super(code);
    this.field = field;
  }
}

export async function openStepRuntime(
  { workspace, branch, head }: LaneStepContext,
  { address, generation, kind }: EvidenceStep,
  port: ProcessPort,
  git: Git,
  host: Record<string, string>,
  main: string,
) {
  const { repository, number } = address;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const config = process.env.GH_CONFIG_DIR;
  const env = {
    ...host,
    GH_HOST: "github.com",
    GH_REPO: repository,
    ...(token ? { GH_TOKEN: token } : {}),
    ...(config ? { GH_CONFIG_DIR: config } : {}),
  };
  const resolveGithub = () =>
    resolveOutside(port, "gh", host, [main, workspace], {
      rejectRepositories: true,
    });
  const gateGithubPaths = new Set<string>();
  const scopedProcess: ProcessPort = {
    ...port,
    resolve(name, environment) {
      if (name === "gh") {
        const executable = resolveGithub();
        if (kind === "gate" && executable.kind === "resolved")
          gateGithubPaths.add(executable.path);
        return executable;
      }
      const executable = port.resolve(name, environment);
      if (executable.kind !== "resolved" || gateGithubPaths.size === 0)
        return executable;
      let canonical: string;
      try {
        canonical = realpathSync(executable.path);
      } catch {
        return {
          kind: "unavailable",
          reason: "Cannot canonicalize executable after resolving GitHub CLI",
          remedy: "Restore access to the executable.",
        };
      }
      for (const gatePath of gateGithubPaths) {
        if (relative(gatePath, canonical) === "")
          return {
            kind: "unavailable",
            reason: "Executable shares the gate GitHub CLI path",
            remedy: "Configure Git and GitHub CLI to use separate executables.",
          };
      }
      return executable;
    },
    run(executable, argv, options) {
      return port.run(
        executable,
        argv,
        gateGithubPaths.has(executable.path)
          ? {
              ...options,
              env: {
                ...options.env,
                GH_REPO: repository,
                ...(config ? { GH_CONFIG_DIR: config } : {}),
              },
            }
          : options,
      );
    },
  };
  const { createAssembly, localCall } = await import("#built-assembly");
  const { dispatch } = await import("#built-dispatch");
  const assembly = await createAssembly({
    root: workspace,
    deviceRoot: process.env.FORGE_DEVICE_ROOT ?? join(homedir(), ".forge"),
    oneShot: true,
    providers: { env, gitEnv: host, processPort: scopedProcess },
  });
  const catalog = assembly.catalog;
  const local = localCall(assembly);
  const evidenceOptions = {
    ...local,
    context: { ...local.context, leaseGeneration: generation },
  };
  return {
    number,
    actor: local.context?.actor,
    close: () => assembly.close(),
    async call(declared: Native, input: object) {
      const block =
        declared === "pr.state" || declared === "check.gate"
          ? "forge/check"
          : "forge/work";
      const matches = catalog
        .list()
        .filter(
          ({ admitted, builtin, blockId, declaredOp }) =>
            admitted && builtin && blockId === block && declaredOp === declared,
        );
      const [operation] = matches;
      if (!operation || matches.length !== 1)
        throw new StepFailure(declared, "UNAVAILABLE");
      const result = validateResultEnvelope(
        await dispatch(
          catalog,
          operation.op,
          input,
          declared === "lane.evidence" ? evidenceOptions : local,
        ),
      );
      if (!result.ok || result.value.op !== operation.op)
        throw new Error("Incomplete native reply");
      const { value } = result;
      if (value.ok) return value.result;
      if (
        declared === "check.gate" &&
        value.error.code === "CHECK_GATE_REFUSED" &&
        record(value.result)?.verdict === "REFUSED"
      )
        return value.result;
      throw new StepFailure(declared, value.error.code);
    },
    async checkPr() {
      for (const flags of [[], ["--push"]]) {
        const argv = ["remote", "get-url", ...flags, "--all", "origin"];
        const url = await git(workspace, ...argv);
        const remote =
          /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(
            url.trimEnd(),
          )?.[1];
        if (remote?.toLowerCase() !== repository)
          throw new StepFailure("pr.origin", "PR_IDENTITY_MISMATCH");
      }
      const executable = resolveGithub();
      if (executable.kind !== "resolved")
        throw new StepFailure("pr", "UNAVAILABLE");
      const reply = await port.run(executable, address.argv, {
        cwd: workspace,
        env,
        timeoutMs: 10_000,
        maxOutputBytes: 262_144,
      });
      if (
        reply.exitCode !== 0 ||
        reply.signal ||
        reply.timedOut ||
        reply.truncated ||
        Object.values(reply.outputEvidence ?? {}).some((item) => !item.complete)
      )
        throw new StepFailure("pr", "UNAVAILABLE");
      const value: unknown = JSON.parse(reply.stdout);
      const identity = matchPullIdentity(address, value, { head, branch });
      if (identity?.state !== "OPEN" || identity.draft)
        throw new StepFailure("pr", "PR_IDENTITY_MISMATCH");
    },
  };
}
