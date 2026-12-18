import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const { jobs } = parse(
  readFileSync(
    new URL("../../.github/workflows/release.yml", import.meta.url),
    "utf8",
  ),
) as {
  jobs: Record<
    string,
    { steps: { env?: Record<string, string>; run?: string }[] }
  >;
};

const stubCommands = String.raw`
bun() {
  if [[ "$1" == tools/release/source.ts ]]; then
    printf 'main proof\n'
    return "$proof_status"
  fi
  if [[ "$1" == tools/release/platform-packages.ts ]]; then
    [[ -z "$GH_TOKEN" ]] || return 91
    printf 'platform %s\n' "$2"
    return "$platform_status"
  fi
  [[ "$1 $2" == 'run -' ]] || return 90
  [[ -z "$GH_TOKEN" ]] || return 91
  cat >/dev/null
  printf 'registry %s\n' "$READ_MODE"
  if [[ "$READ_MODE" == before ]]; then proof_status="$after_registry"; fi
}
npm() {
  printf 'registry write\n'
  [[ -z "$GH_TOKEN" ]]
}
`;

function executeWrite(
  job: string,
  mutation: string,
  before: number,
  after: number,
  platform = 0,
) {
  const step = jobs[job]!.steps.find((s) => s.run?.includes(mutation))!;
  const result = Bun.spawnSync(
    [
      "bash",
      "--noprofile",
      "--norc",
      "-eo",
      "pipefail",
      "-c",
      `proof_status=${before}\nafter_registry=${after}\nplatform_status=${platform}\n${stubCommands}\n${step.run}`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        VERSION: "1.2.3",
        TARBALL: "candidate.tgz",
        GH_TOKEN: step.env?.GH_TOKEN ? "fixture" : "",
      },
      timeout: 5_000,
    },
  );
  return {
    exit: result.exitCode,
    log: result.stdout.toString() + result.stderr.toString(),
  };
}

test("publish refuses an expired main proof before npm writes", () => {
  const rejected = executeWrite("publish", "npm publish", 1, 1);
  expect(rejected).toEqual({ exit: 1, log: "main proof\n" });
  const accepted = executeWrite("publish", "npm publish", 0, 0);
  expect(accepted).toEqual({
    exit: 0,
    log: "main proof\nplatform publish\nregistry write\n",
  });
}, 10_000);

test("a failed platform publish leaves @southbrick/forge unpublished", () => {
  const rejected = executeWrite("publish", "npm publish", 0, 0, 1);
  expect(rejected).toEqual({
    exit: 1,
    log: "main proof\nplatform publish\n",
  });
}, 10_000);

test("promotion refuses main advancing during the registry preflight", () => {
  const rejected = executeWrite("promote", "npm dist-tag add", 0, 1);
  expect(rejected.exit).toBe(1);
  expect(rejected.log).toMatch(/registry before\n[^]*main proof\n$/);
  const accepted = executeWrite("promote", "npm dist-tag add", 0, 0);
  expect(accepted.exit).toBe(0);
  expect(accepted.log).toMatch(
    /registry before\n[^]*main proof\nplatform promote\nregistry write\nregistry after\n$/,
  );
}, 10_000);

test("tagging checks the remote, refuses collisions and verifies a new ref", () => {
  const source = "a".repeat(40);
  const expected = "commit:" + source;
  const run = jobs.tag!.steps.find((s) => s.env?.TAG_MODE === "create")!.run!;
  const execute = (mode: string, current: string, after = expected) => {
    const result = Bun.spawnSync(
      [
        "bash",
        "--noprofile",
        "--norc",
        "-eo",
        "pipefail",
        "-c",
        `
        gh() {
          if [[ "$2" == "--method" ]]; then
            [[ "$*" == "api --method POST repos/owner/repo/git/refs -f ref=refs/tags/v1.2.3 -f sha=$SOURCE_SHA --silent" ]] || return 90
            echo created
            CURRENT="$AFTER"
          else
            [[ "$2" == "repos/owner/repo/git/matching-refs/tags/v1.2.3" ]] || return 91
            echo "$CURRENT"
          fi
        }
        ${run}`,
      ],
      {
        env: {
          PATH: process.env.PATH,
          VERSION: "1.2.3",
          GITHUB_REPOSITORY: "owner/repo",
          SOURCE_SHA: source,
          CURRENT: current,
          AFTER: after,
          TAG_MODE: mode,
        },
        timeout: 5000,
      },
    );
    return [result.exitCode, result.stdout.toString().includes("created")];
  };
  expect(execute("check", "")).toEqual([0, false]);
  expect(execute("check", "commit:other")).toEqual([1, false]);
  expect(execute("create", "")).toEqual([0, true]);
  expect(execute("create", expected)).toEqual([0, false]);
  expect(execute("create", "commit:other")).toEqual([1, false]);
  expect(execute("create", "", "")).toEqual([1, true]);
}, 15_000);
