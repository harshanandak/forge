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

test("auto reads the Claude tester verdict through the same parser as Codex", () => {
  const f = autoFixture("auto-pass");
  writeFileSync(
    f.config,
    readFileSync(f.config, "utf8").replace(
      /tester:\s*\n\s*harness: codex\s*\n\s*model: tester/,
      "tester:\n        harness: claude\n        model: claude-sonnet-5-5",
    ),
  );
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "ready",
    head: f.head(),
  });
  expect(result.lines[1]).toMatchObject({
    step: "tester",
    verdict: "PASS",
    round: 1,
  });
  expect(f.attempts()[1]!.args).toContain("--model");
  expect(f.attempts()[1]!.args).toContain("claude-sonnet-5-5");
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

test("detached auto survives parent exit and refuses a second chain", async () => {
  const f = autoFixture("auto-slow"),
    start = Date.now();
  const launched = f.launch(script, false, [
    "auto",
    "one",
    "--round-cap",
    "1",
    "--detach",
  ]);
  const first = await launched;
  expect(first.code).toBe(0);
  expect(Object.keys(first.output).sort()).toEqual([
    "log",
    "next",
    "outcome",
    "pid",
    "validated",
  ]);
  expect(first.output).toMatchObject({
    outcome: "detached",
    next: "bun tools/lane.ts list",
  });
  const { pid, log } = first.output as unknown as { pid: number; log: string };
  try {
    expect(Date.now() - start).toBeLessThan(2000);
    expect(pid).toBeGreaterThan(0);
    expect(log).toStartWith(f.runs);
    killFixture(launched.child.pid!, true);
    await waitForProcess("detached harness", () => f.attempts().length === 1, [
      f.root,
    ]);
    const folders = readdirSync(f.runs);
    const second = f.auto(["--detach"]);
    expect(second.code).toBe(1);
    expect(second.lines[0]?.next).toContain("already running");
    expect(readdirSync(f.runs)).toEqual(folders);
    const record = join(
      f.runs,
      folders.find((name) => existsSync(join(f.runs, name, "run.json")))!,
      "run.json",
    );
    const before = readFileSync(record, "utf8");
    expect(JSON.parse(before) as unknown).toMatchObject({ verdict: "started" });
    f.run(["list"]);
    expect(readFileSync(record, "utf8")).toBe(before);
    writeFileSync(join(f.root, "finish"), "continue");
    await waitForProcess(
      "detached ready",
      () => readFileSync(log, "utf8").includes('"outcome":"ready"'),
      [f.runs],
      undefined,
      20_000,
    );
    expect(
      JSON.parse(readFileSync(log, "utf8").trim().split(/\r?\n/).at(-1)!),
    ).toMatchObject({ outcome: "ready" });
    expect(f.roles()).toEqual(["builder", "tester"]);
  } finally {
    killFixture(pid, true);
    if (existsSync(join(f.root, "harness-pid")))
      killFixture(Number(readFileSync(join(f.root, "harness-pid"), "utf8")));
  }
});

for (const detect of ["list", "auto", "run"])
  test(`interrupted tester recovers through ${detect} and resumes its session without consuming the cap`, async () => {
    const f = autoFixture("auto-hold");
    change(f, ["docs/guide.md"]);
    const first = f.launch(script, true, [
      "run",
      "one",
      "--role",
      "tester",
      "--round-cap",
      "1",
    ]);
    let pid = 0;
    try {
      await waitForProcess(
        "held tester",
        () => existsSync(join(f.root, "harness-pid")),
        [f.root],
      );
      pid = Number(readFileSync(join(f.root, "harness-pid"), "utf8"));
      const record = join(f.runs, readdirSync(f.runs)[0]!, "run.json");
      await waitForProcess(
        "session log",
        () =>
          readFileSync(join(record, "..", "log.txt"), "utf8").includes(
            "fake-session",
          ),
        [dirname(record)],
      );
      const lock = join(f.main, ".git", "forge-lane-one.lock");
      const child = Number(readdirSync(lock)[0]!.split("-").at(-1));
      expect(first.child.kill("SIGKILL")).toBe(true);
      await first;
      killFixture(child, true);
      killFixture(pid);
      confirmProcessExit("killed harness", pid);
      confirmProcessExit("killed harness child", child);
      writeFileSync(join(f.root, "mode"), "auto-clean");
      if (detect === "list") {
        const listed = f.run(["list"]);
        expect(JSON.stringify(listed.lines)).toContain("tester interrupted");
      }
      const result =
        detect === "run"
          ? f.run(["run", "one", "--role", "tester", "--round-cap", "1"])
          : f.auto(["--round-cap", "1"]);
      expect(result.code).toBe(0);
      const interrupted = JSON.parse(readFileSync(record, "utf8")) as Record<
        string,
        unknown
      >;
      expect(interrupted).toMatchObject({
        verdict: "interrupted",
        role: "tester",
        round: 1,
        session: "fake-session",
      });
      expect(interrupted.end).toMatch(/^\d{4}-/);
      expect(f.attempts()[1]!.args).toContain("resume");
      expect(f.attempts()[1]!.args).toContain("fake-session");
      const history = readdirSync(f.runs).map(
        (name) =>
          JSON.parse(
            readFileSync(join(f.runs, name, "run.json"), "utf8"),
          ) as Record<string, unknown>,
      );
      expect(
        history.filter((row) => row.role === "tester").map((row) => row.round),
      ).toEqual([1, 1]);
      expect(f.roles()).toEqual(["tester", "tester"]);
    } finally {
      killFixture(first.child.pid!);
      if (pid) killFixture(pid);
      await first;
    }
  });

for (const session of ["fixture-session", null])
  test(`interrupted history starts a fresh folder with session ${session}`, () => {
    const f = autoFixture("auto-clean");
    const record = f.seed("builder", null, "started");
    const file = join(record.reply, "..", "run.json");
    writeFileSync(file, JSON.stringify({ ...record, end: null, session }));
    expect(f.auto().code).toBe(0);
    const args = f.attempts()[0]!.args;
    if (session)
      expect(
        args.slice(args.indexOf("resume"), args.indexOf("resume") + 2),
      ).toEqual(["resume", session]);
    else expect(args).not.toContain("resume");
    expect(JSON.parse(readFileSync(file, "utf8")) as unknown).toMatchObject({
      verdict: "interrupted",
    });
    expect(readdirSync(f.runs)).toHaveLength(3);
  });

for (const [role, cap] of [
  ["fixer", "1"],
  ["fixer", "2"],
  ["reviewer", "2"],
] as const)
  test(`interrupted ${role} reruns before accepting prior tester history at cap ${cap}`, () => {
    const f = autoFixture("auto-clean");
    change(f, ["docs/guide.md"]);
    const prior = f.seed(
      "tester",
      1,
      "completed",
      role === "fixer" ? "Verdict: FAIL" : "Verdict: PASS",
    );
    writeFileSync(
      join(prior.reply, "..", "run.json"),
      JSON.stringify({ ...prior, head: f.head() }),
    );
    const record = f.seed(role, null, "started");
    const file = join(record.reply, "..", "run.json");
    writeFileSync(file, JSON.stringify({ ...record, end: null }));
    const result = f.auto(["--round-cap", cap]);
    expect(result.code).toBe(cap === "1" ? 1 : 0);
    if (cap === "1") {
      expect(f.roles()).toEqual(["fixer"]);
      expect(result.lines.at(-1)).toMatchObject({
        outcome: "blocked",
        reason: "round-cap",
      });
    }
    expect(f.roles()[0]).toBe(role);
    expect(f.attempts()[0]!.args).toContain("fixture-session");
    if (role === "fixer")
      expect(f.attempts()[0]!.prompt).toContain(
        prior.reply.replaceAll("\\", "/"),
      );
    expect(JSON.parse(readFileSync(file, "utf8")) as unknown).toMatchObject({
      verdict: "interrupted",
    });
  });

test("auto chains builder, failed tester, fixer and passing tester to ready", () => {
  const f = autoFixture();
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(f.roles()).toEqual(["builder", "tester", "fixer", "tester"]);
  expect(result.lines.at(-1)).toEqual({
    outcome: "ready",
    head: f.head(),
    next: "push and open the PR",
  });
  expect(result.lines.slice(0, -1).map((row) => row.step)).toEqual(f.roles());
  const firstTest = result.lines[1]!;
  expect(firstTest).toMatchObject({
    step: "tester",
    round: 1,
    verdict: "FAIL",
  });
  expect(typeof firstTest.minutes).toBe("number");
  expect(f.attempts()[2]!.prompt).toContain(
    String(firstTest.reply).replaceAll("\\", "/"),
  );
  expect(f.attempts()[2]!.prompt).toContain("fix every P1");
  expect(f.attempts()[2]!.prompt).toContain(
    "Re-run the tester's acceptance commands and repros in a temp project, excluding test-suite commands.",
  );
  expect(f.attempts()[2]!.prompt).toContain(
    "run lint, format check, typecheck and build only",
  );
  expect(f.attempts()[2]!.prompt).toContain("CI is the test gate");
  expect(f.attempts()[2]!.prompt).toContain("run no test suites locally");
  const list = f.run(["list"]).lines[0] as {
    lanes: { state: string; since: string; runs: { end: string }[] }[];
  };
  expect(list.lanes[0]!.state).toBe("tester PASS");
  expect(list.lanes[0]!.since).toBe(list.lanes[0]!.runs.at(-1)!.end);
  expect(f.auto().lines.at(-1)?.outcome).toBe("ready");
  expect(f.roles()).toHaveLength(4);
});

test("auto blocks a builder reply without a commit and preserves the block on resume", () => {
  const f = autoFixture("auto-no-commit");
  const first = f.auto();
  expect(first.code).toBe(1);
  expect(first.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "no-commit",
    step: "builder",
  });
  expect(f.roles()).toEqual(["builder"]);
  const second = f.auto();
  expect(second.code).toBe(1);
  expect(second.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "no-commit",
    step: "builder",
  });
  expect(f.roles()).toEqual(["builder"]);
});

test("auto rejects resumed builder and PASS history without a lane commit", () => {
  const f = autoFixture("auto-pass");
  for (const record of [
    f.seed("builder", null),
    f.seed("tester", 1, "completed", "Verdict: PASS"),
  ])
    writeFileSync(
      join(record.reply, "..", "run.json"),
      JSON.stringify({ ...record, head: f.head() }),
    );
  const result = f.auto();
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "no-commit",
  });
  expect(f.roles()).toEqual([]);
});

for (const mode of ["auto-clean", "auto-act"])
  test(`auto requires the security review before ready after ${mode}`, () => {
    const f = autoFixture(mode);
    change(f, ["src/core/trust/access.ts"]);
    const first = f.auto();
    expect(first.code).toBe(1);
    expect(first.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "security-review",
      next: "run the security review, then push",
    });
    expect(f.roles()).toEqual(
      mode === "auto-clean"
        ? ["tester", "reviewer"]
        : ["tester", "reviewer", "fixer", "tester"],
    );
    const second = f.auto();
    expect(second.code).toBe(1);
    expect(second.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "security-review",
      next: "run the security review, then push",
    });
    expect(f.roles()).toEqual(
      mode === "auto-clean"
        ? ["tester", "reviewer"]
        : ["tester", "reviewer", "fixer", "tester"],
    );
  });

for (const state of ["tracked", "staged", "untracked"])
  test(`auto blocks ready with ${state} worktree changes after local reviews`, () => {
    const f = autoFixture("auto-clean");
    change(f, ["tools/changed.ts"]);
    const lane = join(f.main, ".worktrees", "one");
    for (const [role, round, reply] of [
      ["tester", 1, "Verdict: PASS"],
      ["reviewer", null, "Verdict: CLEAN"],
    ] as const) {
      const record = f.seed(role, round, "completed", reply);
      writeFileSync(
        join(record.reply, "..", "run.json"),
        JSON.stringify({ ...record, head: f.head() }),
      );
    }
    const file = state === "untracked" ? "untracked.md" : "tools/changed.ts";
    writeFileSync(join(lane, file), "Uncommitted change.\n");
    if (state === "staged") f.git(["add", "--", file], lane);
    const result = f.auto();
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "dirty-worktree",
    });
    expect(f.roles()).toEqual([]);
  });

test("auto bounds failing tester rounds and resumes the blocked cap", () => {
  const f = autoFixture("auto-fail");
  const result = f.auto(["--round-cap", "2"]);
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
    step: "tester",
  });
  expect(result.lines.at(-1)?.next).toContain("three-line threat model");
  expect(f.roles()).toEqual(["builder", "tester", "fixer", "tester"]);
  expect(f.auto().code).toBe(1);
  expect(f.roles()).toHaveLength(4);
});

for (const verdict of ["FAIL", "PASS"])
  test(`auto resumes a completed builder and tester ${verdict} from history`, () => {
    const f = autoFixture("auto-pass");
    change(f, ["docs/guide.md"]);
    const head = f.head();
    for (const record of [
      f.seed("builder", null),
      f.seed("tester", 1, "completed", `Verdict: ${verdict}\nFinding.`),
    ])
      writeFileSync(
        join(record.reply, "..", "run.json"),
        JSON.stringify({ ...record, head }),
      );
    const result = f.auto();
    expect(result.code).toBe(0);
    expect(f.roles()).toEqual(verdict === "FAIL" ? ["fixer", "tester"] : []);
  });

for (const mode of ["auto-act", "auto-clean", "auto-review-missing"])
  test(`auto code review ${mode} runs at most one review repair`, () => {
    const f = autoFixture(mode);
    change(f, ["tools/changed.ts"]);
    const result = f.auto();
    expect(result.code).toBe(0);
    expect(result.lines.at(-1)?.outcome).toBe("ready");
    expect(f.roles()).toEqual(
      mode === "auto-clean"
        ? ["tester", "reviewer"]
        : ["tester", "reviewer", "fixer", "tester"],
    );
    expect(f.auto().code).toBe(0);
    expect(f.roles()).toHaveLength(mode === "auto-clean" ? 2 : 4);
  });

test("auto hands reviewer findings to the final tester before accepting PASS", () => {
  const f = autoFixture("auto-handoff");
  change(f, ["tools/changed.ts"]);
  const result = f.auto();
  expect(f.roles()).toEqual(["tester", "reviewer", "fixer", "tester"]);
  const review = String(result.lines[1]!.reply).replaceAll("\\", "/");
  const finalPrompt = f.attempts()[3]!.prompt;
  expect(finalPrompt).toContain(review);
  expect(finalPrompt).toContain("verify every P0/P1 finding");
  expect(finalPrompt).toContain("Only return Verdict: PASS");
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "failed",
  });
});

test("auto resumes review repair with the reviewer report in the tester prompt", () => {
  const f = autoFixture("auto-pass");
  change(f, ["tools/changed.ts"]);
  f.seed("tester", 1, "completed", "Verdict: PASS");
  const review = f.seed(
    "reviewer",
    null,
    "completed",
    "Verdict: ACT\nP1: missed finding.",
  );
  const fix = f.seed("fixer", null, "completed", "Committed.");
  writeFileSync(
    join(fix.reply, "..", "run.json"),
    JSON.stringify({ ...fix, head: f.head() }),
  );
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(f.roles()).toEqual(["tester"]);
  expect(f.prompt()).toContain(review.reply.replaceAll("\\", "/"));
  expect(f.prompt()).toContain("verify every P0/P1 finding");
});

test("auto treats empty tester replies as FAIL, consumes rounds and resumes at the cap", () => {
  const f = autoFixture("auto-empty-tester");
  const result = f.auto();
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
  });
  expect(f.roles()).toEqual(["builder", "tester", "fixer", "tester"]);
  expect(
    result.lines
      .filter((row) => row.step === "tester" && !row.outcome)
      .map((row) => [row.round, row.verdict]),
  ).toEqual([
    [1, "FAIL"],
    [2, "FAIL"],
  ]);
  expect(f.auto().code).toBe(1);
  expect(f.roles()).toHaveLength(4);
});

test("auto treats an empty reviewer reply as ACT and verifies its report after repair", () => {
  const f = autoFixture("auto-empty-reviewer");
  change(f, ["tools/changed.ts"]);
  const result = f.auto();
  expect(result.code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer", "fixer", "tester"]);
  expect(result.lines[1]).toMatchObject({ step: "reviewer", verdict: "ACT" });
  expect(f.attempts()[3]!.prompt).toContain(
    String(result.lines[1]!.reply).replaceAll("\\", "/"),
  );
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toHaveLength(4);
});

for (const role of ["tester", "reviewer"])
  for (const mode of ["empty", "no-reply"])
    test(`manual ${role} with ${mode} reply fails without consuming a round`, async () => {
      const f = roleFixture();
      writeFileSync(join(f.root, "mode"), mode);
      const result = await f.runRole(role);
      expect(result.code).toBe(1);
      expect(result.output.verdict).toBe("failed");
      expect(JSON.stringify(result.output)).toContain("no reply was written");
      const record = JSON.parse(
        readFileSync(join(result.output.folder!, "run.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(record.verdict).toBe("failed");
      if (role === "tester") {
        writeFileSync(join(f.root, "mode"), "ok");
        const retry = await f.runRole(role, ["--round-cap", "1"]);
        expect(retry.code).toBe(0);
        expect(
          JSON.parse(
            readFileSync(join(retry.output.folder!, "run.json"), "utf8"),
          ),
        ).toMatchObject({ round: 1, verdict: "completed" });
        expect(f.attempts()).toHaveLength(2);
      }
    });

test("auto treats a missing tester verdict as failure", () => {
  const f = autoFixture("auto-missing");
  const result = f.auto(["--round-cap", "1"]);
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
  });
  expect(result.lines[1]).toMatchObject({ step: "tester", verdict: "FAIL" });
  expect(f.roles()).toEqual(["builder", "tester"]);
});

test("auto does not trust tester or reviewer reports from another head", () => {
  const f = autoFixture("auto-clean");
  const head = f.head();
  for (const [role, round, text] of [
    ["tester", 1, "Verdict: PASS"],
    ["reviewer", null, "Verdict: CLEAN"],
  ] as const) {
    const record = f.seed(role, round, "completed", text);
    writeFileSync(
      join(record.reply, "..", "run.json"),
      JSON.stringify({ ...record, head }),
    );
  }
  change(f, ["tools/changed.ts"]);
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer"]);
});

for (const role of ["tester", "reviewer"])
  test(`auto retests when HEAD moves during the ${role} run`, () => {
    const f = autoFixture(`auto-move-${role}`);
    change(f, role === "reviewer" ? ["tools/changed.ts"] : ["docs/guide.md"]);
    const startHead = f.head();
    const result = f.auto();
    const runs = (
      f.run(["list"]).lines[0] as {
        lanes: { runs: { role: string; head: string }[] }[];
      }
    ).lanes[0]!.runs;
    expect(runs.find((run) => run.role === role)!.head).toBe(startHead);
    expect(f.head()).not.toBe(startHead);
    expect(f.roles()).toEqual(
      role === "tester"
        ? ["tester", "tester"]
        : ["tester", "reviewer", "tester", "reviewer"],
    );
    expect(result.code).toBe(0);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "ready",
      head: f.head(),
    });
  });

test("auto counts stale tester results against the round cap", () => {
  const f = autoFixture("auto-move-always-tester");
  change(f, ["docs/guide.md"]);
  const result = f.auto();
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
    step: "tester",
  });
  expect(f.roles()).toEqual(["tester", "tester"]);
});

test("auto includes a reviewer report starting at the preceding tester end", () => {
  const f = autoFixture("auto-pass");
  change(f, ["tools/changed.ts"]);
  const tester = f.seed("tester", 1, "completed", "Verdict: PASS");
  const review = f.seed(
    "reviewer",
    null,
    "completed",
    "Verdict: ACT\nP1: missed finding.",
  );
  writeFileSync(
    join(review.reply, "..", "run.json"),
    JSON.stringify({ ...review, start: tester.end }),
  );
  const fix = f.seed("fixer", null, "completed", "Committed.");
  writeFileSync(
    join(fix.reply, "..", "run.json"),
    JSON.stringify({ ...fix, head: f.head() }),
  );
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester"]);
  expect(f.prompt()).toContain(review.reply.replaceAll("\\", "/"));
  expect(f.prompt()).toContain("verify every P0/P1 finding");
});

test("auto requires a passing tester before accepting a standalone clean reviewer", () => {
  const f = autoFixture("auto-clean");
  change(f, ["tools/changed.ts"]);
  const record = f.seed("reviewer", null, "completed", "Verdict: CLEAN");
  writeFileSync(
    join(record.reply, "..", "run.json"),
    JSON.stringify({ ...record, head: f.head() }),
  );
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer"]);
});

test("auto review repair respects the tester cap", () => {
  const f = autoFixture("auto-act");
  change(f, ["tools/changed.ts"]);
  const result = f.auto(["--round-cap", "1"]);
  expect(result.code).toBe(1);
  expect(result.lines.at(-1)).toMatchObject({
    outcome: "blocked",
    reason: "round-cap",
    step: "tester",
  });
  expect(f.roles()).toEqual(["tester", "reviewer", "fixer"]);
});

test("auto re-reviews when new commits follow the review fixer", () => {
  const f = autoFixture("auto-clean");
  for (const role of ["reviewer", "fixer"]) {
    const record = f.seed(role, null, "completed", "Verdict: ACT");
    writeFileSync(
      join(record.reply, "..", "run.json"),
      JSON.stringify({ ...record, head: f.head() }),
    );
  }
  change(f, ["tools/another-change.ts"]);
  expect(f.auto().code).toBe(0);
  expect(f.roles()).toEqual(["tester", "reviewer"]);
});

for (const kind of ["refused", "failed", "timeout"])
  test(`auto stops on ${kind} rather than advancing the chain`, () => {
    const f = autoFixture(
      kind === "failed" ? "fail" : kind === "timeout" ? "timeout" : "auto-pass",
    );
    if (kind === "refused")
      writeFileSync(
        f.config,
        readFileSync(f.config, "utf8").replace(
          "harness: codex",
          "harness: unavailable",
        ),
      );
    const result = f.auto();
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: kind,
      step: "builder",
    });
    expect(f.roles()).toHaveLength(kind === "refused" ? 0 : 1);
  });

for (const flags of [
  ["--round-cap", "0"],
  ["--round-cap"],
  ["--round-cap", "11"],
  ["--bad", "2"],
  ["--round-cap", "2", "--round-cap", "2"],
])
  test(`auto refuses invalid flags ${flags.join(" ")}`, () => {
    const f = autoFixture();
    const result = f.auto(flags);
    expect(result.code).toBe(1);
    expect(result.lines.at(-1)).toMatchObject({
      outcome: "blocked",
      reason: "refused",
    });
    expect(f.roles()).toEqual([]);
  });
