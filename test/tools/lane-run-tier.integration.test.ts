import { acceptanceTable } from "../blocks/l7-work/lane-brief-fixture.ts";
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { laneRun, runClaude, runCodex } from "../../tools/lane-run.ts";
import { scriptFixture } from "../script-fixture.ts";
import { RepositoryFixtures } from "./lane-fixture.ts";
import { FixtureChildren } from "../fixture-children.ts";
import { cleanupAttribution } from "./cleanup-attribution.ts";
import { executablesUnder } from "./fixture-executables.ts";

setDefaultTimeout(60_000);
const repositories = new RepositoryFixtures<boolean>();
const script = resolve(import.meta.dirname, "../../tools/lane.ts");
const template = resolve(import.meta.dirname, "../../tools/lane-brief.md");
const tiers = `    tiers:
      security: ["src/core/trust/**", "src/core/state/**", "src/adapters/store-sqlite/**", "src/adapters/fs/**", "src/adapters/process/**", "templates/delivery/harness/**", ".github/workflows/**", "package.json", "bun.lock", "migrations/**"]
      code: ["src/**", "tools/**", "templates/**", "bin/**", "schemas/**"]
`;
const sections = [
  "Goal",
  "Acceptance test",
  "Files",
  "Forbidden actions",
  "Stop point",
  "Prior art",
];
const roots: string[] = [];
const children = new FixtureChildren();
let childLaunches = 0;
let avoidedIssueChildren = 0;
async function withEnvironment<T>(
  env: NodeJS.ProcessEnv,
  task: () => Promise<T>,
) {
  const before = childLaunches;
  const prior = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const result = await task();
    expect(childLaunches - before).toBe(0);
    return result;
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
afterEach(async () => {
  await children.cleanup(() => {
    const executables: string[] = [];
    for (const root of roots.splice(0)) {
      const calls = join(root, "issue-calls");
      if (existsSync(calls))
        avoidedIssueChildren += readFileSync(calls, "utf8")
          .trim()
          .split("\n").length;
      executables.push(
        ...executablesUnder(root).map((path) => join(root, path)),
      );
      cleanupAttribution(root, () =>
        rmSync(root, { recursive: true, force: true }),
      );
    }
    if (executables.length)
      throw new Error(
        `A per-test root held an executable (a runner scan can hold it and fail the removal with EBUSY): ${executables.join(", ")}`,
      );
  });
});
let sharedClaude: string | undefined;
afterAll(() => {
  try {
    if (sharedClaude) {
      const dir = sharedClaude;
      sharedClaude = undefined;
      cleanupAttribution(dir, () =>
        rmSync(dir, { recursive: true, force: true }),
      );
    }
  } finally {
    console.info(
      `lane-run fixture: avoided ${avoidedIssueChildren} issue CLI children`,
    );
  }
});
type Verdict = {
  verdict: string;
  role: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  session: string | null;
  reply: string | null;
  log: string | null;
  folder: string | null;
  exit: number | null;
  next: string;
  retries: number;
  stoppedAfterReply: boolean;
  worktree?: string;
  tier?: string;
  because?: string;
  reviews?: string[];
};
type Attempt = { args: string[]; cwd: string; prompt: string };
function fixture(trustedPolicy = `values:\n  lanes:\n${tiers}`) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-lane-run-")),
  );
  roots.push(root);
  const main = join(root, "main"),
    caller = join(root, "caller"),
    bin = join(root, "bin");
  const cached = repositories.restore(trustedPolicy, root);
  if (!cached) {
    mkdirSync(main);
    writeFileSync(
      join(main, "package.json"),
      '{"name":"lane-run-fixture","private":true}',
    );
    writeFileSync(join(main, ".gitignore"), ".worktrees/\n");
    mkdirSync(join(main, ".forge"));
    writeFileSync(join(main, ".forge", "config.yaml"), trustedPolicy);
  }
  mkdirSync(bin);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE)$/i.test(
        key,
      ),
    ),
  );
  const pathKey =
    Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = bin + delimiter + (env[pathKey] ?? "");
  env.FORGE_DEVICE_ROOT = join(root, "device");
  env.LANE_FIXTURE = root;
  const forge = join(root, "fake-forge.mjs"),
    codex = join(root, "fake-codex.mjs");
  writeFileSync(
    forge,
    `const args=process.argv.slice(2);const input=JSON.parse(args[args.indexOf('--input')+1]);console.log(JSON.stringify({ok:true,result:{id:input.id,title:'Fixture issue title',body:'Fixture issue body: implement the requested lane.'}}));`,
  );
  writeFileSync(
    codex,
    String.raw`import {existsSync,readFileSync,renameSync,watch,writeFileSync} from 'node:fs';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
const root=process.env.LANE_FIXTURE,args=process.argv.slice(2),file=join(root,'attempts.jsonl');
const prompt=readFileSync(0,'utf8');const count=existsSync(file)?readFileSync(file,'utf8').trim().split('\n').length:0;
const pending=file+'.'+process.pid+'.tmp';writeFileSync(pending,(existsSync(file)?readFileSync(file,'utf8'):'')+JSON.stringify({args,cwd:process.cwd(),prompt})+'\n');renameSync(pending,file);
const mode=readFileSync(join(root,'mode'),'utf8');
const pidFile=join(root,'harness-pid'),pidPending=pidFile+'.'+process.pid+'.tmp';
writeFileSync(pidPending,String(process.pid));
renameSync(pidPending,pidFile);
if(mode==='capacity'||mode==='limit')console.log('session id: fake-session');else console.log(JSON.stringify({type:'thread.started',thread_id:'fake-session'}));
if(mode==='limit'||(mode==='capacity'&&count===0)){console.log('Selected model is at capacity');process.exit(1)}
if(mode==='auto-slow')await new Promise(ready=>{const watcher=watch(root,(_event,name)=>{if(name==='finish'){watcher.close();ready();}});if(existsSync(join(root,'finish'))){watcher.close();ready();}});
if(mode==='auto-hold'&&args[args.indexOf('-m')+1]==='tester')await new Promise(()=>setInterval(()=>{},1000));
const flag=args.findIndex(a=>a==='--output-last-message'||a==='-o');if(flag<0)process.exit(8);
if(mode.startsWith('auto')){
 const role=args[args.indexOf('-m')+1],prior=readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line));
 if((role==='builder'&&mode!=='auto-no-commit')||role==='fixer'||(mode==='auto-move-'+role&&prior.filter(a=>a.args[a.args.indexOf('-m')+1]===role).length===1)||mode==='auto-move-always-'+role){
  writeFileSync('lane-change.md',String(count));
  for(const a of [['add','lane-change.md'],['-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-m','fixture lane change']]){if(spawnSync('git',a).status!==0)process.exit(9)}
 }
 const round=prior.filter(a=>a.args[a.args.indexOf('-m')+1]==='tester').length;
 const verdict=role==='tester'?(mode==='auto-missing'?'No verdict.':mode==='auto-fail'||(mode==='auto-chain'&&round===1)?'Verdict: FAIL':'Verdict: PASS'):role==='reviewer'?((mode==='auto-act'||mode==='auto-handoff')?'Verdict: ACT':mode==='auto-review-missing'?'No verdict.':'Verdict: CLEAN'):'Committed.';
 let reply=verdict+'\nFixture reply.';
 if(mode==='auto-empty-'+role)reply='';
 if(mode==='auto-handoff'&&role==='tester'&&round>1){
  const review=prior.find(a=>a.args[a.args.indexOf('-m')+1]==='reviewer');
  if(prompt.includes(review.args[review.args.indexOf('-o')+1].replaceAll('\\','/')))reply='Verdict: FAIL\nReviewer P1 remains unfixed.';
 }
 writeFileSync(args[flag+1],reply);process.exit(0);
}
if(mode==='no-reply')process.exit(0);
writeFileSync(args[flag+1],mode==='empty'?'':'Fixture final reply.');
if(mode==='hold'){watch(root,(_event,name)=>{if(name==='finish')process.exit(0)});if(existsSync(join(root,'finish')))process.exit(0);}
else if(mode==='hang'){setInterval(()=>{},1000)}else process.exit(mode==='timeout'?124:mode==='fail'?1:0);`,
  );
  writeFileSync(join(root, "mode"), "ok");
  const claude = join(root, "fake-claude.mjs");
  writeFileSync(
    claude,
    String.raw`import {existsSync,readFileSync,appendFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';
const root=process.env.LANE_FIXTURE,args=process.argv.slice(2),file=join(root,'attempts.jsonl'),prompt=readFileSync(0,'utf8');
const count=existsSync(file)?readFileSync(file,'utf8').trim().split('\n').length:0;
appendFileSync(file,JSON.stringify({args,cwd:process.cwd(),prompt})+'\n');
const mode=readFileSync(join(root,'mode'),'utf8');
writeFileSync(join(root,'harness-pid'),String(process.pid));
console.log(JSON.stringify({type:'system',subtype:'init',session_id:'claude-session'}));
console.error('fixture stderr');
if(mode==='rate-event'&&count===0){console.log(JSON.stringify({type:'rate_limit_event',rate_limit_info:{status:'rejected'}}));process.exit(1)}
if(mode==='limit'||((mode==='capacity'||mode==='rate-limit')&&count===0)){
 console.log(JSON.stringify({type:'result',is_error:true,session_id:'claude-session',errors:[mode==='rate-limit'?'rate_limit_error':'overloaded_error']}));process.exit(1);
}
if(mode==='no-reply')process.exit(0);
if(mode==='error-result'){console.log(JSON.stringify({type:'result',is_error:true,result:'Failed'}));process.exit(1)}
console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'Not the final reply'}]}}));
const result=JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'claude-session',result:'Verdict: PASS\nClaude final reply.'});
process.stdout.write(result.slice(0,20));setImmediate(()=>{process.stdout.write(result.slice(20)+'\n');
 if(mode==='hang')setInterval(()=>{},1000);else process.exit(0);
},10);`,
  );
  for (const [name, file] of [
    ["forge", forge],
    ["codex", codex],
    ["claude", claude],
  ]) {
    const shim = join(bin, name!);
    writeFileSync(
      shim,
      `#!/bin/sh\nexec node "${file!.replaceAll("\\", "/")}" "$@"\n`,
    );
    chmodSync(shim, 0o755);
  }
  let pristine = false;
  function git(args: string[], cwd = main) {
    pristine = false;
    childLaunches++;
    const result = spawnSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    if (result.status !== 0)
      throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  }
  if (!cached) {
    git(["init", "--initial-branch=main"]);
    git(["add", "package.json", ".gitignore", ".forge/config.yaml"]);
    git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "fixture",
    ]);
    git(["init", "--bare", "--initial-branch=main", join(root, "remote.git")]);
    git(["remote", "add", "origin", join(root, "remote.git")]);
    git(["push", "origin", "main"]);
    git(["fetch", "origin", "main"]);
    git(["worktree", "add", "--detach", caller, "origin/main"]);
    repositories.save(trustedPolicy, root, true);
  }
  const config = join(caller, ".forge", "config.yaml");
  function roles(model = "gpt-6.1-sol", harness = "codex") {
    pristine = false;
    writeFileSync(
      config,
      `values:\n  lanes:\n${tiers}    roles:\n      builder:\n        harness: ${harness}\n        model: ${model}\n        effort: high\n`,
    );
  }
  roles();
  const brief = join(root, "brief.md");
  writeFileSync(
    brief,
    sections
      .map(
        (section) =>
          `## ${section}\nConcrete ${section.toLowerCase()} evidence.\n${section === "Acceptance test" ? acceptanceTable : ""}\n`,
      )
      .join("\n"),
  );
  const autoScript = join(root, "auto-fixture.ts");
  writeFileSync(
    autoScript,
    String.raw`import {mock} from 'bun:test';
import {runCommand} from ${JSON.stringify(resolve(import.meta.dirname, "../../tools/run-command.ts"))};
import {scriptFixture} from ${JSON.stringify(resolve(import.meta.dirname, "../script-fixture.ts"))};
import {appendFileSync} from 'node:fs';
const issue=scriptFixture(${JSON.stringify(forge)}),nativeRunCommand=runCommand;
mock.module(${JSON.stringify(resolve(import.meta.dirname, "../../tools/run-command.ts"))},()=>({runCommand:(command,args,options)=>{
 if(command!=='forge')return nativeRunCommand(command,args,options);
 const result=issue('',args,options.env??process.env,options.cwd??process.cwd());
 appendFileSync(${JSON.stringify(join(root, "issue-calls"))},'lookup\n');
 return result;
}}));
const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  function run(args: string[], cwd = caller, entry = script) {
    childLaunches++;
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    const lines = result.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    if (args[0] !== "auto") expect(lines).toHaveLength(1);
    return {
      code: result.status,
      output: lines.at(-1) as unknown as Verdict,
      lines,
      stderr: result.stderr,
    };
  }
  function start() {
    const reuse = pristine;
    pristine = false;
    const key = `started:${trustedPolicy}`;
    if (reuse && repositories.restore(key, root))
      return join(main, ".worktrees", "one");
    const lane = join(main, ".worktrees", "one");
    git(["worktree", "add", "-b", "lane/one", lane, "origin/main"]);
    writeFileSync(
      join(main, ".git/forge-lanes.json"),
      JSON.stringify([
        { issue: "one", worktree: lane, branch: "lane/one", brief },
      ]),
    );
    if (reuse) repositories.save(key, root, true);
    return lane;
  }
  function trust(policy: string) {
    writeFileSync(join(main, ".forge", "config.yaml"), policy);
    git(["add", ".forge/config.yaml"]);
    git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "trusted policy",
    ]);
    git(["push", "origin", "main"]);
    git(["fetch", "origin", "main"]);
  }
  function launch(
    entry = script,
    allowEmpty = false,
    args = ["run", "one", "--role", "builder"],
    owned = false,
  ) {
    childLaunches++;
    const detached = args.includes("--detach");
    const options = { cwd: caller, env, windowsHide: true, timeout: 20_000 };
    const child = owned
      ? children.spawn(process.execPath, [entry, ...args], {
          ...options,
          detached: detached && process.platform !== "win32",
        })
      : children.own(
          spawn(process.execPath, [entry, ...args], { ...options, detached }),
        );
    child.stderr.resume();
    return Object.assign(
      new Promise<{ code: number | null; output: Verdict }>((done, fail) => {
        let stdout = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.once("error", fail);
        child.once("close", (code) => {
          try {
            done({
              code,
              output: JSON.parse(stdout || (allowEmpty ? "{}" : "")) as Verdict,
            });
          } catch (error) {
            fail(
              error instanceof Error
                ? error
                : new Error("invalid verdict", { cause: error }),
            );
          }
        });
      }),
      { child },
    );
  }
  const attempts = () =>
    existsSync(join(root, "attempts.jsonl"))
      ? readFileSync(join(root, "attempts.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Attempt)
      : [];
  async function direct(
    worktree: string,
    mode: string,
    resume?: string,
    harness = "codex",
    beforeSpawn?: () => Promise<void>,
    started?: (pid: number) => void,
  ): Promise<
    Pick<
      Verdict,
      "session" | "reply" | "log" | "exit" | "retries" | "stoppedAfterReply"
    >
  > {
    writeFileSync(join(root, "mode"), mode);
    const folder = join(root, "direct-output");
    mkdirSync(folder);
    return withEnvironment(env, () =>
      (harness === "claude" ? runClaude : runCodex)(
        {
          worktree,
          folder,
          model: harness === "claude" ? "claude-sonnet-5-5" : "gpt-6.1-sol",
          effort: "high",
          prompt: "Direct fixture prompt",
          ...(resume ? { resume } : {}),
          ...(beforeSpawn ? { beforeSpawn } : {}),
          ...(started ? { started } : {}),
        },
        { replyGraceMs: 100, pollMs: 10, retryDelayMs: 1 },
      ),
    );
  }
  pristine = true;
  return {
    root,
    main,
    caller,
    config,
    brief,
    roles,
    run,
    start,
    trust,
    launch,
    attempts,
    direct,
    git,
    env,
    autoScript,
  };
}
function expectModel(attempt: Attempt, model: string) {
  const modelFlag = attempt.args.findIndex(
    (arg) => arg === "--model" || arg === "-m",
  );
  expect(attempt.args[modelFlag + 1]).toBe(model);
  expect(attempt.args.join(" ")).toMatch(/model_reasoning_effort[^ ]*high/);
}

function roleFixture() {
  const f = fixture();
  f.start();
  writeFileSync(
    f.config,
    `values:
  lanes:
${tiers}    roles:
${["builder", "fixer", "tester", "reviewer"]
  .map(
    (role) => `      ${role}:
        harness: codex
        model: fixture-model
        effort: high
`,
  )
  .join("")}`,
  );
  const runs = join(f.main, ".git", "forge-lane-runs", "one");
  let clock = 0;
  function seed(
    role: string,
    round: number | null,
    verdict = "completed",
    reply = "Prior reply.",
  ) {
    const folder = join(runs, `arbitrary-${randomUUID()}`);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, "reply.md");
    writeFileSync(path, reply);
    const record = {
      role,
      round,
      model: "fixture-model",
      effort: "high",
      start: new Date(++clock * 1000).toISOString(),
      end: new Date(clock * 1000 + 1).toISOString(),
      verdict,
      session: "fixture-session",
      reply: path,
    };
    writeFileSync(join(folder, "run.json"), JSON.stringify(record));
    return record;
  }
  const issue = scriptFixture(join(f.root, "fake-forge.mjs"));
  const runRole = async (role: string, extra: string[] = []) => {
    const lines: Record<string, unknown>[] = [];
    return withEnvironment(f.env, async () => {
      const code = await laneRun(["one", "--role", role, ...extra], {
        common: join(f.main, ".git"),
        configRoot: f.caller,
        lanes: [
          {
            issue: "one",
            worktree: join(f.main, ".worktrees", "one"),
            branch: "lane/one",
            brief: f.brief,
          },
        ],
        issue: (id) =>
          issue(
            "",
            ["issue", "show", "--input", JSON.stringify({ id })],
            f.env,
            f.caller,
          ).stdout,
        lock: () => () => {},
        report: (json) =>
          lines.push(JSON.parse(json) as Record<string, unknown>),
      });
      expect(lines).toHaveLength(1);
      return {
        code,
        output: lines[0] as unknown as Verdict,
        lines,
        stderr: "",
      };
    });
  };
  const prompt = () => f.attempts().at(-1)!.prompt;
  return { ...f, runs, seed, runRole, prompt };
}

function change(
  f: ReturnType<typeof fixture>,
  files: string[],
  lane = join(f.main, ".worktrees", "one"),
) {
  for (const file of files) {
    mkdirSync(resolve(lane, file, ".."), { recursive: true });
    writeFileSync(join(lane, file), `Changed ${file}.\n`);
  }
  f.git(["add", "--", ...files], lane);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "fixture changes",
    ],
    lane,
  );
}

for (const [files, tier, because, reviews] of [
  [[], "light", "no changes", ["tester", "github-codex"]],
  [["docs/guide.md"], "light", "docs/guide.md", ["tester", "github-codex"]],
  [["test/a.test.ts"], "light", "test/a.test.ts", ["tester", "github-codex"]],
  [
    ["tools/a.ts"],
    "code",
    "tools/a.ts",
    ["tester", "reviewer", "github-codex"],
  ],
  [
    ["src/core/trust/a.ts"],
    "security",
    "src/core/trust/a.ts",
    ["tester", "reviewer", "security-reviewer", "github-codex"],
  ],
  [
    ["docs/a.md", "tools/a.ts", "src/core/trust/z.ts", "src/core/trust/a.ts"],
    "security",
    "src/core/trust/a.ts",
    ["tester", "reviewer", "security-reviewer", "github-codex"],
  ],
] as const)
  test(`tier CLI classifies ${files.join(", ") || "no changes"} from the existing lane registry`, () => {
    const f = fixture();
    f.start();
    if (files.length) change(f, [...files]);
    const registry = JSON.parse(
      readFileSync(join(f.main, ".git", "forge-lanes.json"), "utf8"),
    ) as Record<string, unknown>[];
    expect(Object.hasOwn(registry[0]!, "tier")).toBe(false);
    const result = f.run(["tier", "one"]);
    expect(result.output as unknown).toEqual({
      tier,
      because,
      reviews: [...reviews],
    });
    expect(result.code).toBe(0);
    expect(f.attempts()).toEqual([]);
  });

test("tier CLI uses trusted origin/main policy and committed merge-base diff, including dotfiles", () => {
  const f = fixture();
  f.trust(
    `values:\n  lanes:\n    tiers:\n      security: ["docs/**", ".github/**"]\n      code: ["tools/**"]\n`,
  );
  const lane = f.start();
  change(f, ["docs/policy.md", "tools/a.ts", ".github/check.yml"]);
  writeFileSync(join(lane, "package.json"), "uncommitted security change");
  mkdirSync(join(f.main, ".github"));
  writeFileSync(join(f.main, ".github", "aaa.yml"), "Upstream.");
  f.git(["add", ".github/aaa.yml"]);
  f.git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "upstream",
  ]);
  f.git(["push", "origin", "main"]);
  f.git(["fetch", "origin", "main"]);
  const result = f.run(["tier", "one"]);
  expect(result.output).toMatchObject({
    tier: "security",
    because: ".github/check.yml",
  });
  expect(result.code).toBe(0);
});

for (const policy of [
  "",
  "    tiers: {}\n",
  "    tiers: {security: [], code: [], typo: []}\n",
  "    tiers: {security: [42], code: []}\n",
  "    tiers: {security: ['[broken'], code: []}\n",
  "    tiers: {security: ['{broken'], code: []}\n",
  "    tiers: {security: [''], code: []}\n",
])
  test(`tier policy refusal prevents launch: ${policy.trim() || "missing tiers"}`, () => {
    const f = fixture();
    f.start();
    f.trust(`values:\n  lanes:\n${policy}`);
    const result = f.run(["run", "one", "--role", "builder"]);
    expect(result.output.verdict).toBe("refused");
    expect(result.code).toBe(1);
    expect(result.output.next).toContain("tiers");
    expect(f.attempts()).toEqual([]);
    const inspection = f.run(["tier", "one"]);
    expect(inspection.output.verdict).toBe("refused");
    expect(inspection.code).not.toBe(0);
  });

for (const [from, to, because] of [
  ["src/core/trust/access.ts", "docs/access.ts", "src/core/trust/access.ts"],
  ["docs/access.ts", "src/core/trust/access.ts", "src/core/trust/access.ts"],
] as const)
  test(`tier rename counts both endpoints: ${from} to ${to}`, () => {
    const f = fixture();
    change(f, [from], f.main);
    f.git(["push", "origin", "main"]);
    f.git(["fetch", "origin", "main"]);
    const lane = f.start();
    mkdirSync(resolve(lane, to, ".."), { recursive: true });
    f.git(["mv", from, to], lane);
    f.git(
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        "rename fixture",
      ],
      lane,
    );
    const result = f.run(["tier", "one"]);
    expect(result.output).toMatchObject({ tier: "security", because });
    expect(result.code).toBe(0);
  });

test("tier ordinary edit keeps its security classification", () => {
  const f = fixture();
  change(f, ["src/core/trust/access.ts"], f.main);
  f.git(["push", "origin", "main"]);
  f.git(["fetch", "origin", "main"]);
  const lane = f.start();
  writeFileSync(join(lane, "src/core/trust/access.ts"), "Ordinary edit.\n");
  f.git(["add", "src/core/trust/access.ts"], lane);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "ordinary edit",
    ],
    lane,
  );
  const result = f.run(["tier", "one"]);
  expect(result.output).toMatchObject({
    tier: "security",
    because: "src/core/trust/access.ts",
  });
  expect(result.code).toBe(0);
});

function weakenedPolicyFixture() {
  const f = roleFixture();
  const lane = join(f.main, ".worktrees", "one");
  const weakened = readFileSync(f.config, "utf8").replace(
    tiers,
    "    tiers: {security: [], code: []}\n",
  );
  writeFileSync(join(lane, ".forge", "config.yaml"), weakened);
  change(f, ["src/core/trust/access.ts"]);
  f.git(["add", ".forge/config.yaml"], lane);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "weaken lane policy",
    ],
    lane,
  );
  writeFileSync(join(f.main, ".forge", "config.yaml"), weakened);
  writeFileSync(
    f.config,
    weakened.replaceAll("fixture-model", "caller-review-model"),
  );
  return { ...f, lane };
}

test("tier ignores weakened local policy from main and lane invocation directories", () => {
  const f = weakenedPolicyFixture();
  const lane = f.lane;
  for (const cwd of [f.main, lane]) {
    const result = f.run(["tier", "one"], cwd);
    expect(result.output).toMatchObject({
      tier: "security",
      because: "src/core/trust/access.ts",
    });
    expect(result.code).toBe(0);
  }
});

test("tier reviewer uses trusted policy while preserving caller role model", async () => {
  const f = weakenedPolicyFixture();
  const reviewed = await f.runRole("reviewer");
  expect(reviewed.output).toMatchObject({
    tier: "security",
    model: "caller-review-model",
  });
  expect(f.prompt()).toContain(
    "Tier: security (because src/core/trust/access.ts).",
  );
  expect(f.prompt()).toContain("First write a three-line threat model");
  expectModel(f.attempts()[0]!, "caller-review-model");
  expect(reviewed.code).toBe(0);
});

for (const missing of ["origin/main", "trusted config"])
  test(`tier refuses missing ${missing} before launch`, () => {
    const f = fixture();
    f.start();
    if (missing === "origin/main")
      f.git(["update-ref", "-d", "refs/remotes/origin/main"]);
    else {
      f.git(["rm", ".forge/config.yaml"]);
      f.git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        "remove trusted config",
      ]);
      f.git(["push", "origin", "main"]);
      f.git(["fetch", "origin", "main"]);
    }
    const result = f.run(["run", "one", "--role", "builder"]);
    expect(result.output.verdict).toBe("refused");
    expect(result.code).toBe(1);
    expect(f.attempts()).toEqual([]);
    const inspection = f.run(["tier", "one"]);
    expect(inspection.output.verdict).toBe("refused");
    expect(inspection.code).toBe(1);
  });

test("tier repository default policy makes a policy-only change security", () => {
  const f = fixture(
    readFileSync(
      resolve(import.meta.dirname, "../../.forge/config.yaml"),
      "utf8",
    ),
  );
  const lane = f.start();
  writeFileSync(
    join(lane, ".forge", "config.yaml"),
    `${readFileSync(join(lane, ".forge", "config.yaml"), "utf8")}\n# policy change\n`,
  );
  f.git(["add", ".forge/config.yaml"], lane);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "policy-only change",
    ],
    lane,
  );
  const result = f.run(["tier", "one"]);
  expect(result.output).toMatchObject({
    tier: "security",
    because: ".forge/config.yaml",
  });
  expect(result.code).toBe(0);
});

for (const role of ["tester", "reviewer"])
  test(`tier is in ${role} brief, verdict and durable record`, async () => {
    const f = roleFixture();
    change(f, ["src/core/trust/access.ts"]);
    const result = await f.runRole(role);
    const prompt = f.prompt();
    expect(prompt).toContain(
      "Tier: security (because src/core/trust/access.ts). Reviews: tester, reviewer, security-reviewer, github-codex.",
    );
    expect(result.output.tier).toBe("security");
    expect(
      JSON.parse(readFileSync(join(result.output.folder!, "run.json"), "utf8")),
    ).toMatchObject({ tier: "security" });
    expect(result.code).toBe(0);
    if (role === "reviewer") {
      expect(prompt).toContain("First write a three-line threat model");
      expect(prompt).toContain("threat, cause, out of scope");
      expect(prompt).toContain("Review against that threat model");
      expect(f.attempts()[0]!.args).toContain('sandbox_mode="read-only"');
    }
  });

test("tier run keeps complete builder and fixer prompts identical", async () => {
  const f = roleFixture();
  change(f, ["tools/changed.ts"]);
  const expected = [
    readFileSync(template, "utf8"),
    "\nIssue:\n",
    JSON.stringify({
      ok: true,
      result: {
        id: "one",
        title: "Fixture issue title",
        body: "Fixture issue body: implement the requested lane.",
      },
    }),
    "\nLane contract (takes precedence):\n",
    readFileSync(f.brief, "utf8"),
  ].join("\n");
  for (const role of ["builder", "fixer"]) {
    const result = await f.runRole(role);
    expect(f.prompt()).toBe(expected);
    expect(result.output.tier).toBe("code");
    expect(result.code).toBe(0);
    expect(existsSync(join(result.output.folder!, "run.json"))).toBe(true);
    const record = JSON.parse(
      readFileSync(join(result.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record.start).toMatch(/^\d{4}-/);
    expect(record.end).toMatch(/^\d{4}-/);
    expect(record.verdict).toBe("completed");
  }
});
