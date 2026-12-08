import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { spawnBudget } from "../spawn-budget.ts";
import { cliTopologyFixture } from "./cli-topology-fixture.ts";
import {
  DEFAULT_TIMEOUT_MS,
  laneRunFixtures,
  script,
} from "./lane-run-fixture.ts";

setDefaultTimeout(60_000);
const {
  roleFixture,
  autoFixture,
  change,
  alive,
  confirmProcessExit,
  waitForProcess,
  killFixture,
  unknownRun,
  detachProbe,
  children,
  cleanupEach,
  cleanupAll,
} = laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);
test("detach validates child issue lookup taking longer than five seconds", async () => {
  const f = autoFixture("auto-clean"),
    probe = detachProbe(f),
    forge = join(f.root, "fake-forge.mjs"),
    marker = join(f.root, "issue-started"),
    finish = join(f.root, "finish-startup"),
    jobOwned = process.platform === "win32";
  writeFileSync(
    forge,
    `import {existsSync,watch,writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(join(f.root, "startup-pid"))},String(process.pid));writeFileSync(${JSON.stringify(marker)},'started');await new Promise(stall=>{const watcher=watch(${JSON.stringify(f.root)},(_event,name)=>{if(name==="finish-startup"){watcher.close();stall();}});if(existsSync(${JSON.stringify(finish)})){watcher.close();stall();}});${readFileSync(forge, "utf8")}`,
  );
  writeFileSync(
    probe.helper,
    `import {existsSync,writeFileSync} from 'node:fs';const now=Date.now;Date.now=()=>{if(!existsSync(${JSON.stringify(marker)}))return now();if(!existsSync(${JSON.stringify(finish)}))writeFileSync(${JSON.stringify(finish)},'continue');return now()+6000;};${readFileSync(probe.helper, "utf8")}`,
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
    expect(existsSync(finish)).toBe(true);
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

test("detach reclaims the lock when the parent dies before handoff", async () => {
  const f = autoFixture("auto-clean"),
    probe = detachProbe(f, "process.exit(73);");
  const result = await f.launch(probe.helper, true, [
    "auto",
    "one",
    "--detach",
  ]);
  try {
    expect(result.code).toBe(73);
    confirmProcessExit("orphaned child completion", probe.pid());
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
