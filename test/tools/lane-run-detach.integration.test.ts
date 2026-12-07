import { acceptanceTable } from "../blocks/l7-work/lane-brief-fixture.ts";
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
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
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { laneRun, runClaude, runCodex } from "../../tools/lane-run.ts";
import { scriptFixture } from "../script-fixture.ts";
import { spawnBudget } from "../spawn-budget.ts";
import { cliTopologyFixture } from "./cli-topology-fixture.ts";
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

function autoFixture(mode = "auto-chain") {
  const f = roleFixture();
  let config = readFileSync(f.config, "utf8");
  for (const role of ["builder", "fixer", "tester", "reviewer"])
    config = config.replace("model: fixture-model", `model: ${role}`);
  writeFileSync(f.config, config);
  writeFileSync(join(f.root, "mode"), mode);
  const auto = (extra: string[] = []) =>
    f.run(
      ["auto", "one", ...extra],
      f.caller,
      extra.includes("--detach") ? script : f.autoScript,
    );
  const roles = () => f.attempts().map((a) => a.args[a.args.indexOf("-m") + 1]);
  const head = () =>
    f.git(["rev-parse", "HEAD"], join(f.main, ".worktrees", "one"));
  return { ...f, auto, roles, head };
}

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
function detachProbe(f: ReturnType<typeof autoFixture>, handoff = "") {
  const helper = join(f.root, "detach-probe.ts"),
    pidFile = join(f.root, "detached-pid");
  writeFileSync(
    helper,
    `import {mock} from 'bun:test';import fs from 'node:fs';const native={...fs};mock.module('node:fs',()=>({...native,renameSync:(from,to)=>{const match=String(to).match(/owner-.*-(\\d+)$/);if(match){native.writeFileSync(${JSON.stringify(pidFile)},match[1]);${handoff}}return native.renameSync(from,to);}}));const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  return { helper, pid: () => Number(readFileSync(pidFile, "utf8")) };
}

test("detach validates child issue lookup taking longer than five seconds", async () => {
  const f = autoFixture("auto-clean"),
    probe = detachProbe(f),
    forge = join(f.root, "fake-forge.mjs"),
    jobOwned = process.platform === "win32",
    started = Date.now();
  writeFileSync(
    forge,
    `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(join(f.root, "startup-pid"))},String(process.pid));await new Promise(done=>setTimeout(done,5500));${readFileSync(forge, "utf8")}`,
  );
  try {
    const result = await f.launch(
      probe.helper,
      false,
      ["auto", "one", "--detach"],
      jobOwned,
    );
    expect(result.code).toBe(0);
    expect(result.output).toMatchObject({
      outcome: "detached",
      validated: true,
    });
    expect(Date.now() - started).toBeGreaterThan(5_000);
  } finally {
    if (!jobOwned) {
      const tree = [probe.pid()];
      const startupPid = join(f.root, "startup-pid");
      if (existsSync(startupPid))
        tree.push(Number(readFileSync(startupPid, "utf8")));
      for (const pid of tree) killFixture(pid, true);
      for (const pid of tree)
        confirmProcessExit("detached process tree exit", pid);
      expect(tree.filter(alive)).toEqual([]);
    }
  }
});

test.skipIf(process.platform !== "win32")(
  "fixture cleanup ends the detached chain and its harness before the root is removed",
  async () => {
    const f = autoFixture("auto-slow");
    const launched = await f.launch(
      script,
      false,
      ["auto", "one", "--detach"],
      true,
    );
    const { pid } = launched.output as unknown as { pid: number };
    let harness = 0;
    try {
      const harnessPid = () => {
        try {
          return Number(readFileSync(join(f.root, "harness-pid"), "utf8"));
        } catch {
          return 0;
        }
      };
      await waitForProcess("detached harness pid", () => harnessPid() > 0, [
        f.root,
      ]);
      harness = harnessPid();
      expect([pid, harness].filter(alive)).toEqual([pid, harness]);
      await children.cleanup(() => {});
      expect(
        [pid, harness].filter(alive),
        "processes still alive after fixture cleanup",
      ).toEqual([]);
    } finally {
      for (const live of [pid, harness].filter((item) => item && alive(item)))
        killFixture(live, true);
    }
  },
);

test("detach reclaims after parent death even when its polled PID stays alive", async () => {
  const f = autoFixture("auto-clean"),
    probe = detachProbe(f, "process.exit(73);"),
    inherited = join(f.root, "inherited-owner");
  writeFileSync(
    probe.helper,
    `import childProcess from 'node:child_process';const nativeChild={...childProcess};mock.module('node:child_process',()=>({...nativeChild,spawn:(command,args,options)=>{if(options?.env?.FORGE_LANE_LOCK_OWNER){options={...options,env:{...options.env,FORGE_LANE_LOCK_OWNER:options.env.FORGE_LANE_LOCK_OWNER.replace(/^owner-\\d+-/,'owner-${process.pid}-')}};fs.writeFileSync(${JSON.stringify(inherited)},options.env.FORGE_LANE_LOCK_OWNER);}return nativeChild.spawn(command,args,options);}}));${readFileSync(probe.helper, "utf8")}`,
  );
  const result = await f.launch(probe.helper, true, [
    "auto",
    "one",
    "--detach",
  ]);
  try {
    expect(result.code).toBe(73);
    expect(readFileSync(inherited, "utf8")).toStartWith(
      `owner-${process.pid}-`,
    );
    confirmProcessExit(
      "orphan reclaim despite a live recycled parent PID",
      probe.pid(),
    );
    const log = readdirSync(f.runs).find((name) => name.endsWith(".log"))!;
    expect(readFileSync(join(f.runs, log), "utf8")).toContain(
      '"outcome":"ready"',
    );
    expect(f.roles()).toEqual(["builder", "tester"]);
    expect(existsSync(join(f.main, ".git", "forge-lane-one.lock"))).toBe(false);
  } finally {
    killFixture(probe.pid(), true);
  }
});

test("detach reports a configured readiness stall and leaves the child alive", async () => {
  const f = autoFixture("auto-clean"),
    probe = detachProbe(f),
    marker = join(f.root, "issue-started"),
    finish = join(f.root, "finish-startup"),
    forge = join(f.root, "fake-forge.mjs");
  writeFileSync(
    f.config,
    readFileSync(f.config, "utf8").replace(
      "  lanes:\n",
      "  lanes:\n    stallMinutes: 1\n",
    ),
  );
  writeFileSync(
    forge,
    `import {existsSync,watch,writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(join(f.root, "startup-pid"))},String(process.pid));writeFileSync(${JSON.stringify(marker)},'started');await new Promise(stall=>{const watcher=watch(${JSON.stringify(f.root)},(_event,name)=>{if(name==="finish-startup"){watcher.close();stall();}});if(existsSync(${JSON.stringify(finish)})){watcher.close();stall();}});${readFileSync(forge, "utf8")}`,
  );
  writeFileSync(
    probe.helper,
    `import {existsSync} from 'node:fs';const now=Date.now;Date.now=()=>now()+(existsSync(${JSON.stringify(marker)})?60000:0);${readFileSync(probe.helper, "utf8")}`,
  );
  try {
    const result = await f.launch(probe.helper, false, [
      "auto",
      "one",
      "--detach",
    ]);
    expect(result.code).toBe(0);
    expect(result.output).toMatchObject({
      outcome: "detached",
      validated: false,
      stalled: true,
      pid: probe.pid(),
    });
    expect(alive(probe.pid())).toBe(true);
    expect(f.attempts()).toHaveLength(0);
    writeFileSync(finish, "continue");
    confirmProcessExit("stalled child completion", probe.pid());
    expect(readFileSync(result.output.log!, "utf8")).toContain(
      '"outcome":"ready"',
    );
  } finally {
    killFixture(probe.pid(), true);
    const startupPid = join(f.root, "startup-pid");
    if (existsSync(startupPid))
      killFixture(Number(readFileSync(startupPid, "utf8")));
    confirmProcessExit("stalled child cleanup", probe.pid());
  }
});

test("detach waits for a deliberately delayed parent lock handoff", async () => {
  const f = autoFixture("auto-clean");
  const helper = join(f.root, "delayed-handoff.ts");
  writeFileSync(
    helper,
    `import {mock} from 'bun:test';import fs from 'node:fs';const native={...fs};mock.module('node:fs',()=>({...native,renameSync:(from,to)=>{if(/owner-.*-\\d+$/.test(String(to)))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5500);return native.renameSync(from,to);}}));const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  const result = await f.launch(helper, false, ["auto", "one", "--detach"]);
  const { pid, log } = result.output as unknown as { pid: number; log: string };
  try {
    expect(result.code).toBe(0);
    await waitForProcess(
      "detached decision",
      () => /"outcome":"(ready|blocked)"/.test(readFileSync(log, "utf8")),
      [f.runs],
    );
    expect(readFileSync(log, "utf8")).not.toContain('"outcome":"blocked"');
    confirmProcessExit("detached exit", pid);
  } finally {
    if (pid) killFixture(pid, true);
  }
});

for (const reason of [
  "round-cap",
  "unknown-history",
  "no-commit",
  "invalid-role",
])
  test(`detach returns the child's ${reason} refusal before reporting success`, () => {
    const f = autoFixture("auto-clean");
    if (reason === "round-cap") {
      change(f, ["docs/guide.md"]);
      f.seed("tester", 1, "completed", "Verdict: FAIL");
    } else if (reason === "unknown-history") unknownRun(f, "unclassified");
    else if (reason === "invalid-role") writeFileSync(f.config, "{}");
    else f.seed("builder", null);
    const result = f.auto(["--round-cap", "1", "--detach"]);
    try {
      expect(result.code).toBe(1);
      expect(result.lines[0]).toMatchObject({
        outcome: "blocked",
        reason: ["unknown-history", "invalid-role"].includes(reason)
          ? "refused"
          : reason,
      });
      expect(f.attempts()).toHaveLength(0);
    } finally {
      const pid = (result.output as unknown as { pid?: number }).pid;
      if (pid) killFixture(pid, true);
    }
  });

test("list never locks idle history during 25 concurrent detached autos", async () => {
  const f = autoFixture("auto-clean");
  expect(f.auto().code).toBe(0);
  const topology = cliTopologyFixture({ ...f, script });
  const helper = join(f.root, "slow-list-lock.ts"),
    autoHelper = join(f.root, "auto-topology.ts"),
    marker = join(f.root, "list-lock-attempt");
  writeFileSync(
    helper,
    `${topology.setup}import {mock} from 'bun:test';import fs from 'node:fs';const native={...fs};mock.module('node:fs',()=>({...native,renameSync:(from,to)=>{const result=native.renameSync(from,to);if(String(to).endsWith('forge-lane-one.lock')){native.writeFileSync(${JSON.stringify(marker)},'locked');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500);}return result;}}));const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  writeFileSync(
    autoHelper,
    `${topology.setup}const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
  );
  let refusals = 0;
  const detached: number[] = [];
  for (let i = 0; i < 25; i++) {
    const listing = f.launch(helper, false, ["list"]);
    let competing: ReturnType<typeof f.launch> | undefined;
    let detachedPid: number | undefined;
    try {
      const stopListWait = new AbortController();
      listing.then(
        () => stopListWait.abort(),
        () => stopListWait.abort(),
      );
      await waitForProcess(
        "list lock or exit",
        () => existsSync(marker),
        [f.root],
        stopListWait.signal,
      );
      stopListWait.abort();
      competing = f.launch(autoHelper, false, ["auto", "one", "--detach"]);
      const result = await competing;
      expect((await listing).code).toBe(0);
      if (result.code !== 0) refusals++;
      else {
        const { pid } = result.output as unknown as { pid: number };
        expect(pid).toBeGreaterThan(0);
        detachedPid = pid;
        detached.push(pid);
        confirmProcessExit("auto exit", pid);
      }
      rmSync(marker, { force: true });
    } finally {
      for (const launched of [listing, competing])
        if (
          launched?.child.pid &&
          launched.child.exitCode === null &&
          launched.child.signalCode === null
        )
          killFixture(launched.child.pid, launched === competing);
      await Promise.allSettled(competing ? [listing, competing] : [listing]);
      const orphan = detachedPid;
      if (orphan && alive(orphan)) {
        killFixture(orphan, true);
        confirmProcessExit("detached cleanup", orphan);
      }
    }
  }
  expect(refusals).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(detached).toHaveLength(25);
  expect(existsSync(join(f.main, ".git", "forge-lane-one.lock"))).toBe(false);
  topology.verify();
  const cachedCalls = readFileSync(topology.calls, "utf8")
    .trim()
    .split("\n").length;
  console.info(
    `list/auto fixture: kept 75 CLI processes; reused ${cachedCalls} topology reads with 4 setup and 4 verification Git children`,
  );
});

for (const operation of ["reclaim", "rename"])
  test(`list exposes ${operation} lock failures on the stale lane entry`, () => {
    const f = roleFixture();
    const record = f.seed("builder", null, "started");
    writeFileSync(
      join(record.reply, "..", "run.json"),
      JSON.stringify({ ...record, end: null }),
    );
    const lock = join(f.main, ".git", "forge-lane-one.lock");
    mkdirSync(lock);
    childLaunches++;
    const dead = spawnBudget(DEFAULT_TIMEOUT_MS).run(
      "node -e (exited pid)",
      process.execPath,
      ["-e", ""],
      {},
      0,
    );
    const owner = join(lock, `owner-${dead.pid}-${randomUUID()}`);
    writeFileSync(owner, "");
    const helper = join(f.root, "lock-error.ts");
    writeFileSync(
      helper,
      `import {mock} from 'bun:test';import fs from 'node:fs';const native={...fs};mock.module('node:fs',()=>({...native,${operation === "reclaim" ? "unlinkSync" : "renameSync"}:(from,...args)=>{if(${operation === "reclaim" ? `String(from)===${JSON.stringify(owner)}` : `String(args[0])===${JSON.stringify(lock)}`})throw Object.assign(new Error('injected ${operation} denied'),{code:'EACCES'});return native.${operation === "reclaim" ? "unlinkSync" : "renameSync"}(from,...args);}}));const {main}=await import(${JSON.stringify(script)});process.exitCode=await main();`,
    );
    const result = f.run(["list"], f.caller, helper);
    expect(result.code).toBe(0);
    expect(result.lines[0]).toMatchObject({
      lanes: [{ issue: "one", error: `injected ${operation} denied` }],
    });
    expect(
      JSON.parse(
        readFileSync(join(record.reply, "..", "run.json"), "utf8"),
      ) as unknown,
    ).toMatchObject({ verdict: "started" });
    expect(
      readdirSync(join(f.main, ".git")).filter((name) =>
        name.startsWith("forge-lane-one.lock."),
      ),
    ).toEqual([]);
  });
