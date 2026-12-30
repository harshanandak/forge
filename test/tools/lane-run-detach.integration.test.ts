import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { waitForExit } from "../../src/adapters/process/windows-job.ts";
import { cliTopologyFixture } from "./cli-topology-fixture.ts";
import {
  EXIT_CONFIRM_STEP_MS,
  laneRunFixtures,
  OWNED_PROCESS,
  script,
  UNOWNED_PID_EXIT_TIMEOUT_MS,
} from "./lane-run-fixture.ts";
import { ownedRecord } from "./owned-process.ts";

setDefaultTimeout(60_000);
const {
  roleFixture,
  autoFixture,
  change,
  alive,
  confirmProcessExit,
  waitForProcess,
  isOwned,
  killFixture,
  unknownRun,
  detachProbe,
  children,
  cleanupEach,
  cleanupAll,
} = laneRunFixtures();
afterEach(cleanupEach);
afterAll(cleanupAll);

function holdIssueLookup(root: string) {
  const forge = join(root, "fake-forge.mjs");
  const marker = join(root, "issue-started");
  const finish = join(root, "finish-startup");
  writeFileSync(
    forge,
    `import {existsSync, unwatchFile, watchFile, writeFileSync} from "node:fs";
import {own, processStartTime} from ${JSON.stringify(OWNED_PROCESS)};
own(${JSON.stringify(root)}, process.pid, processStartTime(process.pid));
const finish = ${JSON.stringify(finish)};
writeFileSync(${JSON.stringify(join(root, "startup-pid"))}, String(process.pid));
if (!existsSync(finish)) {
  await new Promise(resume => {
    watchFile(finish, {interval: 20}, current => {
      if (current.nlink === 0) {
        writeFileSync(${JSON.stringify(marker)}, "started");
        return;
      }
      unwatchFile(finish);
      resume();
    });
  });
}
${readFileSync(forge, "utf8")}`,
  );
  return { marker, finish };
}

test("detach validates child issue lookup taking longer than five seconds", async () => {
  const f = autoFixture("auto-clean"),
    probe = detachProbe(f),
    { marker, finish } = holdIssueLookup(f.root),
    jobOwned = process.platform === "win32";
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
      detachProbe(f).helper,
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
    const pid = probe.pid();
    if (process.platform === "win32") {
      const recorded = readFileSync(ownedRecord(f.root, pid), "utf8");
      const started = /^win32-filetime-v1:([1-9]\d*)$/.exec(recorded)?.[1];
      if (!started) throw new Error("Missing detached child creation time");
      const reusedPid = process.pid;
      const [child, recycled] = await waitForExit(
        [
          { pid, started },
          { pid: reusedPid, started },
        ],
        {
          deadlineMs: UNOWNED_PID_EXIT_TIMEOUT_MS,
          pollIntervalMs: EXIT_CONFIRM_STEP_MS,
        },
      );
      expect(child?.pid).toBe(pid);
      expect(child?.state).toMatch(/^(signaled|gone)$/);
      expect(recycled).toEqual({ pid: reusedPid, state: "gone" });
      expect(alive(reusedPid)).toBe(true);
    } else {
      confirmProcessExit(
        "orphan reclaim despite a live recycled parent PID",
        pid,
      );
    }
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
    { marker, finish } = holdIssueLookup(f.root);
  writeFileSync(
    f.config,
    readFileSync(f.config, "utf8").replace(
      "  lanes:\n",
      "  lanes:\n    stallMinutes: 1\n",
    ),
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

test.skipIf(process.platform !== "win32")(
  "waitForProcess wakes on an open-handle write before the writer exits",
  async () => {
    const f = roleFixture();
    const log = join(f.root, "open-handle.log");
    const fd = openSync(log, "wx");
    const child = spawn(
      process.execPath,
      [
        "-e",
        'setTimeout(() => { console.log("READY"); setTimeout(() => process.exit(0), 2500); }, 150);',
      ],
      { detached: true, windowsHide: true, stdio: ["ignore", fd, fd] },
    );
    closeSync(fd);
    const closed = once(child, "close");
    const started = Date.now();
    try {
      await waitForProcess(
        "open-handle write",
        () => readFileSync(log, "utf8").includes("READY"),
        [f.root],
        undefined,
        1_200,
      );
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      child.kill();
      await closed;
    }
  },
);

test("detach waits for a deliberately delayed parent lock handoff", async () => {
  const f = autoFixture("auto-clean");
  const { helper } = detachProbe(
    f,
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5500);",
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

function idleHistory(count: number) {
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
    `${topology.setup}${readFileSync(detachProbe(f).helper, "utf8")}`,
  );
  return { f, topology, helper, autoHelper, marker, count };
}

async function raceIdleHistory({
  f,
  helper,
  autoHelper,
  marker,
  count,
}: ReturnType<typeof idleHistory>) {
  let refusals = 0;
  const detached: number[] = [];
  for (let i = 0; i < count; i++) {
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
      const { pid } = result.output as unknown as { pid: number };
      if (result.code === 0) detachedPid = pid;
      expect((await listing).code).toBe(0);
      if (result.code !== 0) refusals++;
      else {
        expect(pid).toBeGreaterThan(0);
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
      if (orphan && isOwned(orphan)) {
        killFixture(orphan, true);
        confirmProcessExit("detached cleanup", orphan);
      }
    }
  }
  expect(refusals).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(detached).toHaveLength(count);
  expect(existsSync(join(f.main, ".git", "forge-lane-one.lock"))).toBe(false);
  return detached;
}

test("list never locks idle history during 25 concurrent detached autos", async () => {
  const histories = [idleHistory(13), idleHistory(12)];
  const races = await Promise.allSettled(histories.map(raceIdleHistory));
  const detached = races.flatMap((race) => {
    if (race.status === "rejected") throw race.reason;
    return race.value;
  });
  expect(detached).toHaveLength(25);
  let cachedCalls = 0;
  for (const { topology } of histories) {
    topology.verify();
    cachedCalls += readFileSync(topology.calls, "utf8")
      .trim()
      .split("\n").length;
  }
  console.info(
    `list/auto fixture: kept 75 CLI processes; reused ${cachedCalls} topology reads with 8 setup and 8 verification Git children`,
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
    const dead = 2_147_483_647;
    let probe: NodeJS.ErrnoException | undefined;
    try {
      process.kill(dead, 0);
    } catch (error) {
      probe = error as NodeJS.ErrnoException;
    }
    expect(probe?.code).toBe("ESRCH");
    const owner = join(lock, `owner-${dead}-${randomUUID()}`);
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
