import { acceptanceTable } from "../blocks/l7-work/lane-brief-fixture.ts";
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createGitScope } from "../../src/assembly/providers.ts";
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
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { laneRun, runClaude, runCodex } from "../../tools/lane-run.ts";
import { boundDispatch, openBoundRunner } from "../../tools/lane-control.ts";
import {
  boundLaneProgress,
  type BoundCommand,
  type BoundProgressInput,
} from "../../src/blocks/work/bound-lane.ts";
import type { BoundLaneRecord } from "../../src/blocks/work/bound-lane-state.ts";
import type { StateRecord } from "../../src/generated/types.ts";
import { bindingFor } from "../assembly/cloud-fixture.ts";
import { scriptFixture } from "../script-fixture.ts";
import { spawnBudget } from "../spawn-budget.ts";
import { RepositoryFixtures } from "./lane-fixture.ts";
import { FixtureChildren } from "../fixture-children.ts";
import { cleanupAttribution } from "./cleanup-attribution.ts";
import { executablesUnder } from "./fixture-executables.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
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

test("run uses the caller role table, lane cwd, complete prompt, and typed verdict", () => {
  const f = fixture(),
    lane = f.start();
  const nested = join(f.caller, "nested");
  mkdirSync(nested);
  const result = f.run(["run", "one", "--role", "builder"], nested);
  expect(result.code).toBe(0);
  expect(result.output.verdict).toBe("completed");
  expect(Object.keys(result.output).sort()).toEqual([
    "effort",
    "exit",
    "folder",
    "harness",
    "log",
    "model",
    "next",
    "reply",
    "retries",
    "role",
    "session",
    "stoppedAfterReply",
    "tier",
    "verdict",
  ]);
  expect(result.output).toMatchObject({
    role: "builder",
    harness: "codex",
    model: "gpt-6.1-sol",
    effort: "high",
    session: "fake-session",
    exit: 0,
    retries: 0,
    stoppedAfterReply: false,
  });
  expect(f.attempts()).toHaveLength(1);
  const attempt = f.attempts()[0]!;
  expectModel(attempt, "gpt-6.1-sol");
  expect(attempt.cwd).toBe(lane);
  const replyFlag = attempt.args.findIndex(
    (arg) => arg === "--output-last-message" || arg === "-o",
  );
  expect(attempt.args[replyFlag + 1]).toBe(result.output.reply!);
  expect(readFileSync(result.output.reply!, "utf8")).toBe(
    "Fixture final reply.",
  );
  expect(result.output.reply).toBe(join(result.output.folder!, "reply.md"));
  expect(result.output.log).toBe(join(result.output.folder!, "log.txt"));
  for (const file of ["log.txt", "start.txt", "end.txt"])
    expect(existsSync(join(result.output.folder!, file))).toBe(true);
  const prompt = readFileSync(join(result.output.folder!, "brief.md"), "utf8");
  expect(attempt.prompt).toBe(prompt);
  expect(prompt).toContain("Fixture issue title");
  expect(prompt).toContain("Fixture issue body");
  for (const section of sections) expect(prompt).toContain(`## ${section}`);
  const rules = readFileSync(template, "utf8").trim();
  expect(prompt).toContain(rules);
  const premise = prompt.indexOf("premise holds: <evidence>");
  expect(premise).toBeGreaterThanOrEqual(0);
  expect(premise).toBeLessThan(prompt.indexOf("Tests first:"));
  expect(prompt).toContain("premise does not hold: <evidence>");
  expect(prompt).toContain(
    `forge issue comment --input '{"id":"<slice>","body":"premise holds: <evidence>"}'`,
  );
  expect(prompt).toContain(
    "through the installed `forge`, before any code change",
  );
  for (const text of [rules, readFileSync(f.brief, "utf8")])
    expect(text).not.toMatch(/[A-Z]:[\\/]|\/Users\/|\/home\//);
});

test("concurrent builders are refused until the active lane run finishes", async () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "hold");
  const first = f.launch();
  let second: ReturnType<typeof f.launch> | undefined;
  try {
    await waitForProcess(
      "first builder attempt",
      () => f.attempts().length === 1,
      [f.root],
      undefined,
      10_000,
    );
    const runs = join(f.main, ".git", "forge-lane-runs", "one");
    const started = JSON.parse(
      readFileSync(join(runs, readdirSync(runs)[0]!, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(started).toMatchObject({
      role: "builder",
      round: null,
      verdict: "started",
      end: null,
    });
    second = f.launch();
    const refused = await second;
    expect(refused.code).toBe(1);
    expect(refused.output.verdict).toBe("refused");
    expect(refused.output.next).toMatch(/wait|finish/i);
    expect(f.attempts()).toHaveLength(1);
  } finally {
    writeFileSync(join(f.root, "finish"), "finish");
    await Promise.all([first, second]);
  }
  expect((await first).code).toBe(0);
  expect(f.attempts()).toHaveLength(1);
  writeFileSync(join(f.root, "mode"), "ok");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

async function waitForProcess(
  step: string,
  ready: () => boolean,
  dirs: string[] = [],
  signal?: AbortSignal,
  timeoutMs = 8_000,
) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const settled = () => {
    try {
      return ready();
    } catch {
      return false;
    }
  };
  const rest = async (): Promise<void> => {
    if (settled() || signal?.aborted || Date.now() >= deadline) return;
    const watchers = [];
    for (const dir of dirs) {
      try {
        watchers.push(watch(nearestExisting(dir)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (watchers.length === 0 && !signal) return;
    try {
      if (settled()) return;
      const timeout = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      const wakes = watchers.map((watcher) =>
        once(watcher, "change", { signal: timeout }).then(
          () => true,
          () => false,
        ),
      );
      if (signal) wakes.push(once(signal, "abort").then(() => false));
      await Promise.race(wakes);
    } finally {
      for (const watcher of watchers) watcher.close();
    }
    return rest();
  };
  await rest();
  if (signal?.aborted) return;
  expect(settled(), `waiting for ${step} after ${Date.now() - started}ms`).toBe(
    true,
  );
}
function nearestExisting(dir: string): string {
  let current = resolve(dir);
  while (!existsSync(current) && dirname(current) !== current)
    current = dirname(current);
  return current;
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const EXIT_CONFIRM_STEP_MS = 20;
function confirmProcessExit(step: string, pid: number) {
  const started = Date.now();
  const deadline = started + 8_000;
  const pace = new Int32Array(new SharedArrayBuffer(4));
  while (alive(pid) && Date.now() < deadline)
    Atomics.wait(pace, 0, 0, EXIT_CONFIRM_STEP_MS);
  expect(
    alive(pid),
    `waiting for ${step} after ${Date.now() - started}ms`,
  ).toBe(false);
}

test("hard-killed runner retains the harness lock until the harness exits", async () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "hold");
  const first = f.launch(script, true);
  let pid = 0;
  let second: ReturnType<typeof f.run> | undefined;
  try {
    await waitForProcess(
      "harness startup",
      () => existsSync(join(f.root, "harness-pid")),
      [f.root],
    );
    pid = Number(readFileSync(join(f.root, "harness-pid"), "utf8"));
    expect(first.child.kill("SIGKILL")).toBe(true);
    await first;
    expect(alive(pid)).toBe(true);
    const runs = join(f.main, ".git", "forge-lane-runs", "one");
    const record = join(runs, readdirSync(runs)[0]!, "run.json");
    const before = readFileSync(record, "utf8");
    f.run(["list"]);
    expect(readFileSync(record, "utf8")).toBe(before);
    writeFileSync(join(f.root, "mode"), "ok");
    second = f.run(["run", "one", "--role", "builder"]);
  } finally {
    writeFileSync(join(f.root, "finish"), "finish");
    await first;
    if (pid) confirmProcessExit("harness exit", pid);
  }
  const reclaimed = f.run(["run", "one", "--role", "builder"]);
  expect(second?.code).toBe(1);
  expect(second?.output.verdict).toBe("refused");
  expect(second?.output.next).toMatch(/wait|finish/i);
  expect(reclaimed.code).toBe(0);
  expect(existsSync(join(f.main, ".git", "forge-lane-one.lock"))).toBe(false);
});

async function signalRun(emitted: boolean) {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "hold");
  const helper = join(f.root, "emit-term.ts");
  const signal = join(f.root, "signal");
  const harnessPid = join(f.root, "harness-pid");
  const lock = join(f.main, ".git", "forge-lane-one.lock");
  const unlockObservation = join(f.root, "harness-at-unlock");
  const observeReleaseOrder = emitted && process.platform !== "win32";
  writeFileSync(
    helper,
    `import { mock } from "bun:test";
import fs from "node:fs";
import { basename, dirname } from "node:path";
const native = { ...fs };
if (process.platform !== "win32") mock.module("node:fs", () => ({
  ...native,
  unlinkSync(path) {
    try {
      if (typeof path === "string" &&
          dirname(path) === ${JSON.stringify(lock)} &&
          basename(path).startsWith("owner-" + process.pid + "-")) {
        const pid = Number(native.readFileSync(${JSON.stringify(harnessPid)}, "utf8"));
        let state = "alive";
        try {
          process.kill(pid, 0);
        } catch (error) {
          state = error.code === "ESRCH" ? "exited" : String(error);
        }
        native.writeFileSync(${JSON.stringify(unlockObservation)}, state);
      }
    } finally {
      native.unlinkSync(path);
    }
  },
}));
const watcher = native.watch(${JSON.stringify(f.root)}, (_event, name) => {
  if (name === "signal") {
    watcher.close();
    process.emit("SIGTERM");
  }
});
if (native.existsSync(${JSON.stringify(signal)})) {
  watcher.close();
  process.emit("SIGTERM");
}
const { main } = await import(${JSON.stringify(script)});
process.exitCode = await main();`,
  );
  const first = f.launch(emitted ? helper : script, true);
  let pid = 0;
  try {
    await waitForProcess("harness startup", () => existsSync(harnessPid), [
      f.root,
    ]);
    pid = Number(readFileSync(harnessPid, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0, "harness PID").toBe(true);
    if (emitted) writeFileSync(signal, "terminate");
    else expect(first.child.kill("SIGTERM")).toBe(true);
    expect((await first).code).not.toBe(0);
    const runs = join(f.main, ".git", "forge-lane-runs", "one");
    const record = JSON.parse(
      readFileSync(join(runs, readdirSync(runs)[0]!, "run.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(record.verdict).toBe("failed");
    expect(record.end).toMatch(/^\d{4}-/);
    confirmProcessExit("harness exit", pid);
    if (observeReleaseOrder)
      expect(readFileSync(unlockObservation, "utf8")).toBe("exited");
    expect(existsSync(lock)).toBe(false);
  } finally {
    writeFileSync(join(f.root, "finish"), "finish");
    await first;
    if (pid) confirmProcessExit("harness exit", pid);
  }
  writeFileSync(join(f.root, "mode"), "ok");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
}
test.skipIf(process.platform === "win32")(
  "SIGTERM stops the harness and releases the lock",
  () => signalRun(false),
);
test("SIGTERM handler stops the real harness tree and releases the lock", () =>
  signalRun(true));

test("brief restores the wrong-issue stop rule verbatim", () => {
  const rule =
    "If the issue is wrong about the code, or already fixed on main, stop and say so with evidence instead of changing code.";
  expect(readFileSync(template, "utf8").replace(/\s+/g, " ")).toContain(rule);
});

test("empty reply fails with a typed verdict and the log path", () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "empty");
  const result = f.run(["run", "one", "--role", "builder"]);
  expect(result.code).toBe(1);
  expect(result.output.verdict).toBe("failed");
  expect(JSON.stringify(result.output)).toMatch(/no reply was written/i);
  expect(existsSync(result.output.log!)).toBe(true);
  expect(readFileSync(result.output.reply!, "utf8")).toBe("");
  const record = JSON.parse(
    readFileSync(join(result.output.folder!, "run.json"), "utf8"),
  ) as Record<string, unknown>;
  expect(record).toMatchObject({
    verdict: "failed",
    role: "builder",
    session: "fake-session",
  });
  expect(record.end).toMatch(/^\d{4}-/);
  writeFileSync(join(f.root, "mode"), "ok");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

test("a dead owner run lock is reclaimed and released", () => {
  const f = fixture();
  f.start();
  childLaunches++;
  const dead = spawnBudget(DEFAULT_TIMEOUT_MS).run(
    "node -e (exited pid)",
    process.execPath,
    ["-e", ""],
    {},
    0,
  );
  const lock = join(f.main, ".git", "forge-lane-one.lock");
  mkdirSync(lock);
  writeFileSync(join(lock, `owner-${dead.pid}-${randomUUID()}`), "");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
  expect(existsSync(lock)).toBe(false);
  expect(
    readdirSync(join(f.main, ".git")).filter((name) =>
      name.startsWith("forge-lane-one.lock"),
    ),
  ).toEqual([]);
});

test("reply guard releases the lane run lock after stopping the harness", () => {
  const f = fixture();
  f.start();
  writeFileSync(join(f.root, "mode"), "hang");
  const helper = join(f.root, "fast-clock.ts");
  writeFileSync(
    helper,
    `const now=Date.now;Date.now=()=>now()*1000;const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  const result = f.run(["run", "one", "--role", "builder"], f.caller, helper);
  expect(result.code).toBe(0);
  expect(result.output.stoppedAfterReply).toBe(true);
  expect(readFileSync(result.output.reply!, "utf8")).toBe(
    "Fixture final reply.",
  );
  expect(existsSync(join(f.main, ".git", "forge-lane-one.lock"))).toBe(false);
  writeFileSync(join(f.root, "mode"), "ok");
  expect(f.run(["run", "one", "--role", "builder"]).code).toBe(0);
});

test("a changed caller role model changes the launched Codex model", async () => {
  const f = roleFixture();
  f.roles("fixture-other-model");
  const result = await f.runRole("builder");
  expect(result.code).toBe(0);
  expect(result.output.model).toBe("fixture-other-model");
  expectModel(f.attempts()[0]!, "fixture-other-model");
});

for (const reason of ["unknown role", "missing table", "unsupported harness"])
  test(`${reason} refuses with a typed verdict before launching Codex`, () => {
    const f = fixture();
    f.start();
    if (reason === "missing table") writeFileSync(f.config, "values: {}\n");
    if (reason === "unsupported harness")
      f.roles("gpt-6.1-sol", "unavailable-harness");
    const result = f.run([
      "run",
      "one",
      "--role",
      reason === "unknown role" ? "reviewer" : "builder",
    ]);
    expect(result.code).not.toBe(0);
    expect(result.output.verdict).toBe("refused");
    for (const key of [
      "role",
      "harness",
      "model",
      "effort",
      "session",
      "reply",
      "log",
      "folder",
      "exit",
      "next",
      "retries",
      "stoppedAfterReply",
    ])
      expect(Object.hasOwn(result.output, key)).toBe(true);
    expect(result.output.next.length).toBeGreaterThan(0);
    expect(f.attempts()).toEqual([]);
  });

test("custom prompt is persisted and passed to an explicit resumed session", async () => {
  const f = roleFixture();
  const custom = join(f.root, "custom.md");
  writeFileSync(custom, "A custom continuation prompt.\n");
  const result = await f.runRole("builder", [
    "--prompt",
    custom,
    "--resume",
    "prior-session",
  ]);
  expect(result.code).toBe(0);
  const attempt = f.attempts()[0]!;
  expect(attempt.args).toContain("resume");
  expect(attempt.args).toContain("prior-session");
  expect(attempt.prompt).toBe("A custom continuation prompt.\n");
  expect(readFileSync(join(result.output.folder!, "brief.md"), "utf8")).toBe(
    attempt.prompt,
  );
});

test("capacity retry resumes the same session at default tier", async () => {
  const f = fixture(),
    lane = f.start();
  const result = await f.direct(lane, "capacity");
  expect(result).toMatchObject({
    session: "fake-session",
    exit: 0,
    retries: 1,
    stoppedAfterReply: false,
  });
  expect(f.attempts()).toHaveLength(2);
  const retry = f.attempts()[1]!;
  expect(retry.args).toContain("resume");
  expect(retry.args).toContain("fake-session");
  expectModel(retry, "gpt-6.1-sol");
  expect(retry.args.join(" ")).toMatch(/service_tier[^ ]*default/);
  expect(readFileSync(result.reply!, "utf8")).toBe("Fixture final reply.");
});

test("capacity retries stop after three retries and retain failure evidence", async () => {
  const f = fixture(),
    lane = f.start();
  const result = await f.direct(lane, "limit");
  expect(result).toMatchObject({
    session: "fake-session",
    exit: 1,
    retries: 3,
    stoppedAfterReply: false,
  });
  expect(f.attempts()).toHaveLength(4);
  for (const attempt of f.attempts().slice(1)) {
    expect(attempt.args).toContain("resume");
    expect(attempt.args).toContain("fake-session");
  }
  expect(readFileSync(result.log!, "utf8")).toContain(
    "Selected model is at capacity",
  );
});

test("reply guard stops a lingering child after a reply and preserves the reply", async () => {
  const f = fixture(),
    lane = f.start(),
    before = Date.now();
  const result = await f.direct(lane, "hang");
  expect(Date.now() - before).toBeLessThan(10_000);
  expect(result.stoppedAfterReply).toBe(true);
  expect(result.retries).toBe(0);
  expect(readFileSync(result.reply!, "utf8")).toBe("Fixture final reply.");
  expect(f.attempts()).toHaveLength(1);
});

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

test("bound runner refuses run, resume and detached auto before any provider spawn", async () => {
  const { acquireLaneLock } = await import("../../tools/lane.ts");
  for (const site of ["target", "caller"] as const) {
    const f = roleFixture();
    const root =
      site === "caller" ? f.caller : join(f.main, ".worktrees", "one");
    for (const checkout of [f.main, root]) {
      mkdirSync(join(checkout, ".forge"), { recursive: true });
      writeFileSync(
        join(checkout, ".forge", "project.json"),
        JSON.stringify({ schema: 1, id: bindingFor().identity }),
      );
      writeFileSync(
        join(checkout, ".forge", "cloud.json"),
        JSON.stringify(bindingFor()),
      );
    }
    for (const extra of [[], ["--resume", "fixture-session"]]) {
      const result = await f.runRole("builder", extra);
      expect(result.code, site).toBe(1);
      expect(JSON.stringify(result.output)).toContain("Bound lane dispatch");
      expect(f.attempts()).toHaveLength(0);
      expect(existsSync(f.runs)).toBe(false);
    }
    for (const flags of [[], ["--detach"]]) {
      const common = join(f.main, ".git");
      const lock = join(common, "forge-lane-one.lock");
      const owner = `owner-${process.pid}-${randomUUID()}`;
      const unlock = acquireLaneLock(common, "one", owner);
      const prior = readFileSync(join(lock, owner), "utf8");
      try {
        const result = f.run(["auto", "one", ...flags]);
        expect(result.code, site).toBe(1);
        expect(JSON.stringify(result.output)).toContain("Bound lane dispatch");
        expect(f.attempts()).toHaveLength(0);
        expect(existsSync(f.runs)).toBe(false);
        expect(readdirSync(lock)).toEqual([owner]);
        expect(readFileSync(join(lock, owner), "utf8")).toBe(prior);
      } finally {
        unlock();
      }
    }
  }
  for (const harness of ["codex", "claude"]) {
    const f = fixture(),
      worktree = f.start();
    let reads = 0;
    await expect(
      f.direct(worktree, "capacity", undefined, harness, () => {
        reads++;
        return Promise.resolve();
      }),
    ).rejects.toThrow("capacity retry remains unavailable");
    expect(reads).toBe(1);
    expect(f.attempts()).toHaveLength(1);
  }
  const f = fixture(),
    worktree = f.start();
  await expect(
    f.direct(worktree, "ok", undefined, "codex", () =>
      Promise.reject(new Error("control stopped")),
    ),
  ).rejects.toThrow("control stopped");
  expect(f.attempts()).toHaveLength(0);
  const active = fixture(),
    target = active.start();
  let lost = false,
    reads = 0;
  let timer: () => Promise<void> = () => Promise.resolve();
  let renewal = Promise.resolve();
  const boundary = boundDispatch(
    (op) => {
      if (op === "lane.control") {
        reads++;
        return Promise.resolve({
          incarnation: "one",
          epoch: 1,
          stopped: false,
        });
      }
      return lost
        ? Promise.reject(new Error("renewal timeout"))
        : Promise.resolve({
            generation: 7,
            expiresAt: new Date(9000).toISOString(),
          });
    },
    "work-1",
    7,
    {
      now: () => 0,
      schedule: (run) => {
        timer = run;
        return () => {};
      },
    },
  );
  try {
    const result = await active.direct(
      target,
      "ok",
      undefined,
      "codex",
      boundary.beforeSpawn,
      () => {
        lost = true;
        renewal = timer();
      },
    );
    await renewal;
    expect(result.exit).toBe(0);
    expect(readFileSync(result.reply!, "utf8")).toBe("Fixture final reply.");
    await expect(boundary.beforeSpawn()).rejects.toThrow("renewal timeout");
    expect(active.attempts()).toHaveLength(1);
    expect(reads).toBe(1);
  } finally {
    await boundary.close();
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const abort = fixture(),
      checkout = abort.start();
    await expect(
      abort.direct(checkout, "ok", undefined, "codex", async () => {
        await Promise.resolve();
        process.emit(signal);
      }),
    ).rejects.toThrow();
    expect(abort.attempts()).toHaveLength(0);
  }
  const builder = fixture(),
    checkout = builder.start(),
    startingHead = builder.git(["rev-parse", "HEAD"], checkout);
  const actor = { kind: "agent" as const, id: "builder" },
    session = { id: "s1", device: "dev-1" };
  const grant = {
    subject: "issue:work-1",
    generation: 7,
    holder: { actor, session },
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const journal: BoundLaneRecord = {
    version: 1,
    id: "work-1",
    cloudId: "forge-1",
    active: true,
    grant,
    lane: {
      issue: "work-1",
      worktree: checkout,
      branch: "lane/one",
      brief: builder.brief,
      gitScope: createGitScope(builder.main, checkout),
    },
  };
  let row: StateRecord = {
    namespace: "forge/work",
    key: "lane",
    revision: 1,
    value: journal,
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
  };
  const readHead = () =>
    Promise.resolve(builder.git(["rev-parse", "--verify", "HEAD"], checkout));
  const cloud: BoundCommand = () =>
    Promise.resolve({ id: "forge-1", status: "open", lease: grant });
  const command: BoundCommand = (op, input, generation) => {
    if (op === "lane.show") return Promise.resolve(journal.lane);
    if (op === "issue.renew")
      return Promise.resolve({
        id: "forge-1",
        generation: 7,
        expiresAt: grant.expiresAt,
      });
    if (op === "lane.control")
      return Promise.resolve({ incarnation: "one", epoch: 1, stopped: false });
    return boundLaneProgress(
      op,
      input as BoundProgressInput,
      { actor, session, leaseGeneration: generation ?? 7 },
      "dev-1",
      Date.now,
      bindingFor(),
      { get: () => row },
      cloud,
      (value, revision) => {
        expect(revision).toBe(row.revision);
        row = { ...row, value, revision: revision + 1 };
        return Promise.resolve(row);
      },
      { lanes: { autopilot: { budgets: { reviewRounds: 1, calls: 20 } } } },
      readHead,
    );
  };
  const runner = (await openBoundRunner(checkout, "forge-1", startingHead, () =>
    Promise.resolve({ command, readHead, close: () => Promise.resolve() }),
  ))!;
  try {
    const result = await builder.direct(
      checkout,
      "auto-move-always-gpt-6.1-sol",
      undefined,
      "codex",
      runner.beforeSpawn,
    );
    expect(result.exit).toBe(0);
    const actual = await readHead();
    expect(actual).not.toBe(startingHead);
    await expect(
      command(
        "lane.record",
        {
          id: "forge-1",
          action: 1,
          result: JSON.stringify({ head: startingHead, done: true }),
        },
        7,
      ),
    ).rejects.toMatchObject({ error: { code: "INPUT_CONFLICT" } });
    await runner.finish(true, true);
    expect((row.value as BoundLaneRecord).progress).toMatchObject({
      pending: false,
      actions: 1,
      records: 1,
      head: actual,
    });
  } finally {
    await runner.finish(false);
  }
  const afterBuild = structuredClone(row),
    actual = await readHead();
  const connect = () =>
    Promise.resolve({ command, readHead, close: () => Promise.resolve() });
  const doneOnly = (await openBoundRunner(
    checkout,
    "forge-1",
    actual,
    connect,
  ))!;
  await doneOnly.finish(true, true);
  expect(
    await command("lane.next", { id: "forge-1", head: actual }, 7),
  ).toMatchObject({ kind: "harness" });
  row = afterBuild;
  renameSync(
    join(builder.root, "direct-output"),
    join(builder.root, "build-output"),
  );
  const reviewer = (await openBoundRunner(
    checkout,
    "forge-1",
    actual,
    connect,
  ))!;
  try {
    expect(
      (
        await builder.direct(
          checkout,
          "ok",
          undefined,
          "codex",
          reviewer.beforeSpawn,
        )
      ).exit,
    ).toBe(0);
    await reviewer.finish(true, true, "reviewer");
    expect((row.value as BoundLaneRecord).progress?.review).toBe(1);
    expect(
      await command("lane.next", { id: "forge-1", head: actual }, 7),
    ).toMatchObject({ kind: "pause" });
  } finally {
    await reviewer.finish(false);
  }
  const display = roleFixture(),
    attached = join(display.main, ".worktrees/one");
  for (const checkout of [display.main, attached]) {
    mkdirSync(join(checkout, ".forge"), { recursive: true });
    writeFileSync(
      join(checkout, ".forge/project.json"),
      JSON.stringify({ schema: 1, id: bindingFor().identity }),
    );
    writeFileSync(
      join(checkout, ".forge/cloud.json"),
      JSON.stringify(bindingFor()),
    );
  }
  const registry = join(display.main, ".git/forge-lanes.json");
  writeFileSync(
    registry,
    readFileSync(registry, "utf8").replace('"issue":"one"', '"issue":"work-1"'),
  );
  const control = resolve(import.meta.dirname, "../../tools/lane-control.ts"),
    entry = join(display.root, "bound-prefix.ts"),
    state = join(display.root, "state.json"),
    records = join(display.root, "records.json");
  const initial = {
    ...row,
    value: {
      ...journal,
      lane: {
        ...journal.lane,
        worktree: attached,
        brief: display.brief,
        gitScope: createGitScope(display.main, attached),
      },
    },
  };
  const reset = () => {
    writeFileSync(state, JSON.stringify(initial));
    writeFileSync(records, "[]");
  };
  reset();
  writeFileSync(
    entry,
    `import {mock} from 'bun:test';
import {openBoundRunner} from ${JSON.stringify(control)};
import {boundLaneProgress} from ${JSON.stringify(resolve(import.meta.dirname, "../../src/blocks/work/bound-lane.ts"))};
import {readFileSync,writeFileSync} from 'node:fs';import {join} from 'node:path';import {spawnSync} from 'node:child_process';
const original=openBoundRunner;
let row=JSON.parse(readFileSync(${JSON.stringify(state)},'utf8'));
const grant=row.value.grant,root=row.value.lane.worktree;
const readHead=()=>Promise.resolve(spawnSync('git',['rev-parse','--verify','HEAD'],{cwd:root,encoding:'utf8',windowsHide:true}).stdout.trim());
const command=(op,input,generation)=>{
 if(op==='lane.show')return Promise.resolve(row.value.lane);
 if(op==='issue.renew')return Promise.resolve({generation:grant.generation,expiresAt:grant.expiresAt});
 if(op==='lane.control')return Promise.resolve({incarnation:'one',epoch:1,stopped:readFileSync(join(process.env.LANE_FIXTURE,'mode'),'utf8')==='refused'});
 if(op==='lane.record')writeFileSync(${JSON.stringify(records)},JSON.stringify([...JSON.parse(readFileSync(${JSON.stringify(records)},'utf8')),JSON.parse(input.result)]));
 return boundLaneProgress(op,input,{...grant.holder,leaseGeneration:generation??grant.generation},'dev-1',Date.now,${JSON.stringify(bindingFor())},{get:()=>row},
 ()=>Promise.resolve({id:'forge-1',status:'open',lease:grant}), (value,revision)=>{if(revision!==row.revision)throw Error('revision');row={...row,value,revision:revision+1};writeFileSync(${JSON.stringify(state)},JSON.stringify(row));return Promise.resolve(row);},
 {lanes:{autopilot:{budgets:{calls:2,reviewRounds:1}}}},readHead);
};
mock.module(${JSON.stringify(control)},()=>({openBoundRunner:(root,id,head)=>original(root,id,head,()=>Promise.resolve({command,readHead,close:()=>Promise.resolve()}),{now:Date.now,schedule:()=>()=>{}})}));
const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  const issueStub = join(display.root, "fake-forge.mjs"),
    stub = readFileSync(issueStub, "utf8");
  for (const shown of ["forge-1", "forge-2"]) {
    writeFileSync(issueStub, stub.replace("id:input.id", `id:'${shown}'`));
    const result = display.run(
      ["run", "work-1", "--role", "builder"],
      display.caller,
      entry,
    );
    expect(result.code).toBe(shown === "forge-1" ? 0 : 1);
    expect(display.attempts()).toHaveLength(1);
  }
  const outcomes = () => JSON.parse(readFileSync(records, "utf8")) as object[];
  writeFileSync(issueStub, stub.replace("id:input.id", "id:'forge-1'"));
  for (const [mode, role] of [
    ["fail", "reviewer"],
    ["no-reply", "builder"],
    ["limit", "reviewer"],
    ["refused", "builder"],
  ]) {
    reset();
    writeFileSync(join(display.root, "mode"), mode!);
    const before = display.attempts().length;
    const result = display.run(
      ["run", "work-1", "--role", role!],
      display.caller,
      entry,
    );
    expect(result.code).toBe(1);
    expect(display.attempts()).toHaveLength(
      before + Number(mode !== "refused"),
    );
    expect(outcomes()).toEqual(
      mode === "refused"
        ? []
        : [
            {
              head: display.git(["rev-parse", "HEAD"], attached),
              failed: true,
              ...(role === "reviewer" ? { review: true } : {}),
            },
          ],
    );
    expect(JSON.parse(readFileSync(state, "utf8")) as object).toMatchObject({
      value: {
        progress: {
          records: Number(mode !== "refused"),
          review: Number(role === "reviewer"),
        },
      },
    });
  }
  reset();
  writeFileSync(join(display.root, "mode"), "fail");
  const before = display.attempts().length;
  expect(
    display.run(["run", "work-1", "--role", "builder"], display.caller, entry)
      .code,
  ).toBe(1);
  expect(outcomes()).toHaveLength(1);
  expect(display.attempts()).toHaveLength(before + 1);
  expect(
    display.run(["run", "work-1", "--role", "builder"], display.caller, entry)
      .code,
  ).toBe(1);
  expect(outcomes()).toHaveLength(2);
  expect(display.attempts()).toHaveLength(before + 2);
  expect(
    display.run(["run", "work-1", "--role", "builder"], display.caller, entry)
      .code,
  ).toBe(1);
  expect(outcomes()).toHaveLength(2);
  expect(display.attempts()).toHaveLength(before + 2);
});

function hasNoLiveProcess(pid: number, group: boolean) {
  const listing = spawnSync("ps", ["-A", "-o", "pid=,pgid=,stat="], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (listing.status !== 0) return false;
  return listing.stdout.split(/\r?\n/).every((line) => {
    const [procPid, procPgid, stat] = line.trim().split(/\s+/);
    if (!procPid || Number(group ? procPgid : procPid) !== pid) return true;
    return stat?.startsWith("Z") === true;
  });
}

function killFixture(pid: number, group = false) {
  if (process.platform === "win32") {
    childLaunches++;
    spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 10_000,
    });
  } else {
    try {
      process.kill(group ? -pid : pid, "SIGKILL");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const zombieOnly =
        code === "EPERM" &&
        process.platform === "darwin" &&
        hasNoLiveProcess(pid, group);
      if (code !== "ESRCH" && !zombieOnly) throw error;
    }
  }
}
