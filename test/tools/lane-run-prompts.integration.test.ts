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

test("tester round one uses its template, issue, contract, builder reply and durable metadata", async () => {
  const f = roleFixture();
  const builder = await f.runRole("builder");
  const result = await f.runRole("tester");
  expect(result.code).toBe(0);
  expect(f.prompt()).toContain("You are the local tester");
  expect(f.prompt()).toContain("This is test round 1.");
  expect(f.prompt()).toContain(builder.output.reply!.replaceAll("\\", "/"));
  expect(f.prompt()).toContain("Fixture issue title");
  expect(f.prompt()).toContain(readFileSync(f.brief, "utf8"));
  expect(f.prompt()).toContain("FORGE_CANARY_BUN_DIR");
  expect(f.prompt()).toContain("FORGE_GH_USER");
  expect(f.prompt()).not.toContain("bun run test:changed");
  expect(f.prompt()).toContain(
    "Run lint, format check, typecheck and build only",
  );
  expect(f.prompt()).toContain("CI is the test gate");
  expect(f.prompt()).toContain("run no test suites locally");
  expect(f.prompt()).toContain("spec's acceptance commands");
  expect(f.prompt()).not.toContain("Run what CI runs");
  expect(f.prompt()).not.toMatch(
    /Personal-Projects|harshanandak|\{\{[A-Z]+\}\}/,
  );
  expect(
    JSON.parse(readFileSync(join(result.output.folder!, "run.json"), "utf8")),
  ).toMatchObject({
    role: "tester",
    round: 1,
    model: "fixture-model",
    effort: "high",
    verdict: "completed",
    session: "fake-session",
    reply: result.output.reply,
  });
});

test("tester round two names previous tester and only the subsequent newest fix", async () => {
  const f = roleFixture();
  f.seed("builder", null);
  const previous = f.seed("tester", 1);
  const fix = f.seed("fixer", null);
  await f.runRole("tester");
  expect(f.prompt()).toContain(
    `This is test round 2. The previous report is ${previous.reply.replaceAll("\\", "/")} and the builder's fix reply is ${fix.reply.replaceAll("\\", "/")}.`,
  );
  expect(f.prompt()).toContain(
    "First re-run every earlier repro and say for each finding whether it is fixed. Then re-run the checks and look for regressions the fixes introduced. New findings are welcome.",
  );
});

test("third tester round refuses before launch, explicit caps permit three and reject bounds", async () => {
  const f = roleFixture();
  f.seed("tester", 1);
  f.seed("tester", 2);
  const result = await f.runRole("tester");
  expect(result.output.verdict).toBe("refused");
  expect(result.output.next).toBe(
    "Test round 3 exceeds the cap (2). Write a three-line threat model, then choose ship, simplify or park.",
  );
  expect(f.attempts()).toHaveLength(0);
  expect((await f.runRole("tester", ["--round-cap", "3"])).code).toBe(0);
  expect(f.prompt()).toContain("This is test round 3.");
  expect(f.prompt()).toContain(
    "No completed builder or fixer reply is available",
  );
  for (const cap of ["0", "11", "1.5"])
    expect(
      (await f.runRole("tester", ["--round-cap", cap])).output.next,
    ).toContain("integer from 1 to 10");
  expect(f.attempts()).toHaveLength(1);
});

test("review uses read-only template, exact lane diff and optional PR", async () => {
  const f = roleFixture();
  const laneDir = join(f.main, ".worktrees", "one");
  writeFileSync(join(laneDir, "review-change.txt"), "Lane change.");
  f.git(["add", "review-change.txt"], laneDir);
  f.git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "lane change",
    ],
    laneDir,
  );
  writeFileSync(join(f.main, "upstream-change.txt"), "Upstream change.");
  f.git(["add", "upstream-change.txt"]);
  f.git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "upstream change",
  ]);
  f.git(["push", "origin", "main"]);
  f.git(["fetch", "origin", "main"]);
  const result = await f.runRole("reviewer", ["--pr", "42"]);
  expect(result.code).toBe(0);
  expect(f.prompt()).toContain("You are an independent code reviewer.");
  const lane = f.git(["rev-parse", "--show-toplevel"], f.attempts()[0]!.cwd);
  const base = f.git(["merge-base", "origin/main", "HEAD"], lane);
  const head = f.git(["rev-parse", "HEAD"], lane);
  expect(base).not.toBe(head);
  expect(base).not.toBe(f.git(["rev-parse", "origin/main"], lane));
  expect(f.prompt()).toContain(`git diff ${base}...${head}`);
  expect(f.prompt()).toContain("PR #42");
  expect(f.prompt()).toContain("at most 300 words");
  expect(f.prompt()).toContain("act on (P0/P1), consider and noted");
  expect(f.prompt()).toContain(readFileSync(f.brief, "utf8"));
  expect(f.attempts()[0]!.args).toContain('sandbox_mode="read-only"');
  expect(f.attempts()[0]!.args).not.toContain(
    "--dangerously-bypass-approvals-and-sandbox",
  );
  for (const pr of ["0", "-1", "1.5"])
    expect((await f.runRole("reviewer", ["--pr", pr])).code).toBe(1);
  expect((await f.runRole("reviewer")).code).toBe(0);
  expect(f.prompt()).toContain("You are an independent code reviewer.");
  expect(f.prompt()).not.toContain("PR #");
});

test("failed and empty tester records do not count, explicit prompts override templates", async () => {
  const f = roleFixture();
  const builder = f.seed("builder", null);
  const failedFix = f.seed("fixer", null, "failed");
  const emptyFix = f.seed("fixer", null, "completed", "  ");
  f.seed("tester", 1, "failed");
  f.seed("tester", 1, "completed", "  ");
  for (const mode of ["empty", "fail"]) {
    writeFileSync(join(f.root, "mode"), mode);
    const failed = await f.runRole("tester");
    expect(failed.output.verdict).toBe("failed");
    const record = JSON.parse(
      readFileSync(join(failed.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record).toMatchObject({
      role: "tester",
      round: 1,
      verdict: "failed",
      session: "fake-session",
    });
    expect(record.end).toMatch(/^\d{4}-/);
  }
  writeFileSync(join(f.root, "mode"), "ok");
  await f.runRole("tester");
  expect(f.prompt()).toContain("This is test round 1.");
  expect(f.prompt()).toContain(builder.reply.replaceAll("\\", "/"));
  expect(f.prompt()).not.toContain(failedFix.reply.replaceAll("\\", "/"));
  expect(f.prompt()).not.toContain(emptyFix.reply.replaceAll("\\", "/"));
  const custom = join(f.root, "custom-role.md");
  writeFileSync(custom, "Exact tester override.\n");
  expect((await f.runRole("tester", ["--prompt", custom])).code).toBe(0);
  expect(f.prompt()).toBe("Exact tester override.\n");
});

test("list reports per-lane durable role, round, verdict and reply history", () => {
  const f = roleFixture();
  const record = f.seed("tester", 7);
  const result = f.run(["list"]);
  expect(result.output).toMatchObject({
    lanes: [
      {
        issue: "one",
        runs: [
          {
            role: "tester",
            round: 7,
            verdict: "completed",
            reply: record.reply,
          },
        ],
      },
    ],
  });
  const file = join(f.main, ".git/forge-lanes.json");
  const rows = JSON.parse(readFileSync(file, "utf8")) as object[];
  writeFileSync(
    file,
    JSON.stringify([{ ...rows[0], attempt: "attempt-1" }, ...rows]),
  );
  expect(
    (f.run(["list"]).output as unknown as { lanes: object[] }).lanes,
  ).toHaveLength(1);
  expect(f.run(["tier", "one"]).code).toBe(0);
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

function unknownRun(
  f: ReturnType<typeof roleFixture>,
  name: string,
  contents?: string,
) {
  const folder = join(f.runs, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "reply.md"),
    "Unclassified reply must never be trusted.",
  );
  if (contents !== undefined) writeFileSync(join(folder, "run.json"), contents);
  return folder;
}
function unknownRows(f: ReturnType<typeof roleFixture>) {
  const result = f.run(["list"]);
  expect(result.code).toBe(0);
  return (
    result.output as unknown as {
      lanes: { runs: { role: string; folder?: string }[] }[];
    }
  ).lanes[0]!.runs.filter((run) => run.role === "unknown");
}

test("unknown history legacy-count fails closed, allows explicit cap and never invents prior replies", async () => {
  const f = roleFixture();
  const folders = [unknownRun(f, "old-builder"), unknownRun(f, "old-tester")];
  const refused = await f.runRole("tester");
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toBe(
    "Test round 3 exceeds the cap (2). Write a three-line threat model, then choose ship, simplify or park.",
  );
  for (const folder of folders)
    expect(JSON.stringify(refused.output)).toContain(
      folder.replaceAll("\\", "\\\\"),
    );
  expect(f.attempts()).toHaveLength(0);
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual(folders.sort());
  const override = await f.runRole("tester", ["--round-cap", "3"]);
  expect(override.code).toBe(0);
  expect(f.prompt()).toContain("This is test round 3.");
  expect(f.prompt()).toContain(
    "No completed builder or fixer reply is available",
  );
  expect(f.prompt()).not.toContain("The previous report is");
  for (const folder of folders)
    expect(f.prompt()).not.toContain(
      join(folder, "reply.md").replaceAll("\\", "/"),
    );
});

test("unknown history truncated and unreadable records list without blocking other roles", async () => {
  const f = roleFixture();
  const truncated = unknownRun(f, "truncated", "{");
  const unreadable = unknownRun(f, "unreadable");
  mkdirSync(join(unreadable, "run.json"));
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual([truncated, unreadable].sort());
  for (const role of ["builder", "fixer", "reviewer"])
    expect((await f.runRole(role)).code).toBe(0);
  const refused = await f.runRole("tester");
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toContain("Test round 3 exceeds the cap (2).");
  expect(f.attempts()).toHaveLength(3);
});

test("unknown history missing record counts alongside classified testers and custom prompts", async () => {
  const f = roleFixture();
  f.seed("tester", 1);
  const missing = unknownRun(f, "missing");
  const custom = join(f.root, "custom-unknown.md");
  writeFileSync(custom, "Exact unknown-history override.\n");
  const refused = await f.runRole("tester", ["--prompt", custom]);
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toContain("Test round 3 exceeds the cap (2).");
  expect(unknownRows(f)).toEqual([{ role: "unknown", folder: missing }]);
  const override = await f.runRole("tester", [
    "--round-cap",
    "3",
    "--prompt",
    custom,
  ]);
  expect(override.code).toBe(0);
  expect(f.prompt()).toBe("Exact unknown-history override.\n");
  expect(
    JSON.parse(
      readFileSync(join(override.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>,
  ).toMatchObject({ role: "tester", round: 3 });
});

test("unknown history noninteger and missing tester rounds never classify as completed testers", async () => {
  const f = roleFixture();
  const rounds: unknown[] = [1.5, 0, 11, null, undefined, "1"];
  const folders = rounds.map((round) => {
    const record = f.seed("tester", 1);
    const folder = join(record.reply, "..");
    writeFileSync(
      join(folder, "run.json"),
      JSON.stringify({ ...record, round }),
    );
    return resolve(folder);
  });
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual(folders.sort());
  const refused = await f.runRole("tester");
  expect(refused.output.verdict).toBe("refused");
  expect(refused.output.next).toContain("Test round 7 exceeds the cap (2).");
  expect(f.attempts()).toHaveLength(0);
});

test("unknown history wrongrole rejects unknown roles and non-tester rounds", async () => {
  const f = roleFixture();
  const roles = ["builder", "fixer", "reviewer", "unrecognized"];
  const folders = roles.map((role) => {
    const record = f.seed(role, role === "unrecognized" ? null : 1);
    return resolve(record.reply, "..");
  });
  expect(
    unknownRows(f)
      .map((run) => run.folder)
      .sort(),
  ).toEqual(folders.sort());
  const allowed = await f.runRole("tester", ["--round-cap", "5"]);
  expect(allowed.code).toBe(0);
  expect(f.prompt()).toContain("This is test round 5.");
  expect(f.prompt()).toContain(
    "No completed builder or fixer reply is available",
  );
  expect(f.prompt()).not.toContain("The previous report is");
  for (const folder of folders)
    expect(f.prompt()).not.toContain(
      join(folder, "reply.md").replaceAll("\\", "/"),
    );
});

test("run records retain the old complete JSON when atomic publication is interrupted", () => {
  const f = roleFixture();
  const before = join(f.root, "before-publication.json");
  const helper = join(f.root, "interrupted-publish.ts");
  writeFileSync(
    helper,
    `import {mock} from 'bun:test';import fs from 'node:fs';const native={...fs};let injected=false;mock.module('node:fs',()=>({...native,renameSync:(from,to)=>{if(String(to).endsWith('run.json')&&native.existsSync(to)&&!injected){injected=true;native.writeFileSync(${JSON.stringify(before)},native.readFileSync(to));throw new Error('injected publication interruption');}return native.renameSync(from,to);}}));const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  const result = f.run(["run", "one", "--role", "builder"], f.caller, helper);
  expect(existsSync(before)).toBe(true);
  expect(
    JSON.parse(readFileSync(before, "utf8")) as Record<string, unknown>,
  ).toMatchObject({ verdict: "started", end: null });
  expect(result.code).toBe(1);
  expect(
    JSON.parse(
      readFileSync(join(result.output.folder!, "run.json"), "utf8"),
    ) as Record<string, unknown>,
  ).toMatchObject({ verdict: "failed" });
});
