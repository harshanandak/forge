import { createHash } from "node:crypto";
import { expect, onTestFinished, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { projectTemp } from "../../support/project-temp.ts";
import { basename, join } from "node:path";
import { lockDirectory } from "../../../src/adapters/fs/clone-files.ts";
import { memoryUpgrade } from "../../../src/assembly/index.ts";
import { LocalState } from "../../../src/assembly/state.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const stampOf = (text: string) =>
  JSON.stringify([text, ["rule"], "general", undefined]);

function openUpgrade(dir: string, id: string) {
  const upgrade = memoryUpgrade(dir, { known: true });
  upgrade.capture(true, undefined, false, id);
  return upgrade;
}

function runUpgradeChild(dir: string, id: string, ready: string, code: string) {
  const mod = join(import.meta.dir, "../../../src/assembly/index.ts");
  return Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { writeFileSync } from "node:fs"; import { memoryUpgrade } from ${JSON.stringify(mod)}; const u = memoryUpgrade(${JSON.stringify(dir)}, { known: true }); u.capture(true, undefined, false, ${JSON.stringify(id)}); writeFileSync(${JSON.stringify(ready)}, ""); ${code}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
}

async function waitForFile(
  path: string,
  child: Pick<
    ReturnType<typeof runUpgradeChild>,
    "stderr" | "exited" | "exitCode" | "signalCode"
  >,
) {
  const stderr = new Response(child.stderr).text();
  while (!existsSync(path)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      if (existsSync(path)) return;
      throw new Error(
        `${basename(path)} missing after exit ${await child.exited}: ${await stderr}`,
      );
    }
    await Bun.sleep(10);
  }
}

test("two processes confirming different rules wait on the lock and both load", async () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-lock-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const ready = join(dir, "ready");
  const stamp1 = stampOf("rule-one");
  const stamp2 = stampOf("rule-two");
  try {
    writeFileSync(file, "{}");
    const lock = lockDirectory(file + ".lock");
    const child = runUpgradeChild(
      dir,
      id,
      ready,
      `u.remember("note/000000001", ${JSON.stringify(stamp1)});`,
    );
    await waitForFile(ready, child);
    await Bun.sleep(100);
    expect(
      JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
    ).toEqual({});
    writeFileSync(
      file,
      JSON.stringify({ "note/000000002": sha("owner-confirmed:" + stamp2) }),
    );
    lock.release();
    expect(await child.exited).toBe(0);
    const reader = openUpgrade(dir, id);
    expect(reader.legacy(true, "note/000000001", stamp1)).toBe(true);
    expect(reader.legacy(true, "note/000000002", stamp2)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("a confirmation written while convert seals survives and left-out baseline rules stay refused", async () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-seal-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const ready = join(dir, "ready");
  const kept = stampOf("kept");
  const concurrent = stampOf("concurrent");
  const baseline = stampOf("left-out-baseline");
  try {
    writeFileSync(file, JSON.stringify({ "note/000000003": sha(baseline) }));
    const lock = lockDirectory(file + ".lock");
    const child = runUpgradeChild(
      dir,
      id,
      ready,
      `u.seal(true, { "note/000000001": ${JSON.stringify(kept)} });`,
    );
    await waitForFile(ready, child);
    await Bun.sleep(100);
    expect(existsSync(file + ".strict")).toBe(false);
    writeFileSync(
      file,
      JSON.stringify({
        "note/000000003": sha(baseline),
        "note/000000002": sha("owner-confirmed:" + concurrent),
      }),
    );
    lock.release();
    expect(await child.exited).toBe(0);
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      string
    >;
    for (const hash of Object.values(saved))
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    const reader = openUpgrade(dir, id);
    expect(reader.legacy(true, "note/000000001", kept)).toBe(true);
    expect(reader.legacy(true, "note/000000002", concurrent)).toBe(true);
    expect(reader.legacy(true, "note/000000003", baseline)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("seal runs its check callback inside the lock and refuses without sealing when it throws", async () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-seal-check-"));
  const id = "0123456789abcdef";
  const file = join(dir, "memory-rules-" + id);
  const ready = join(dir, "ready");
  const kept = stampOf("kept");
  const after = stampOf("after-seal");
  try {
    writeFileSync(file, "{}");
    const lock = lockDirectory(file + ".lock");
    const child = runUpgradeChild(
      dir,
      id,
      ready,
      `try { u.seal(true, { "note/000000001": ${JSON.stringify(kept)} }, () => { throw new Error("Rules changed"); }); } catch (e) { console.error(e.message); process.exit(42); }`,
    );
    await waitForFile(ready, child);
    await Bun.sleep(100);
    lock.release();
    expect(await child.exited).toBe(42);
    expect(existsSync(file + ".strict")).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
    const ok = openUpgrade(dir, id);
    ok.seal(true, { "note/000000001": kept }, () => {});
    ok.remember("note/000000001", after);
    expect(ok.legacy(true, "note/000000001", after)).toBe(true);
    expect(ok.legacy(true, "note/000000001", kept)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("two first registrations together keep the rule the first process confirmed", async () => {
  const dir = mkdtempSync(join(projectTemp(), "forge-rules-register-"));
  const root = join(dir, "project");
  const deviceRoot = join(dir, "device");
  const id = "0123456789abcdef";
  const file = join(deviceRoot, "memory-rules-" + id);
  const stamp = stampOf("first rule");
  const actor = { kind: "agent" as const, id: "fixture" };
  const levelsMod = join(import.meta.dir, "../../../src/assembly/levels.ts");
  const stateMod = join(import.meta.dir, "../../../src/assembly/state.ts");
  const indexMod = join(import.meta.dir, "../../../src/assembly/index.ts");
  const spawnRegistration = (name: string, confirmRule: boolean) => {
    const ready = join(dir, `${name}.ready`);

    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLevels } from ${JSON.stringify(levelsMod)};
import { LocalState } from ${JSON.stringify(stateMod)};
${confirmRule ? `import { memoryUpgrade } from ${JSON.stringify(indexMod)};` : ""}
const root = ${JSON.stringify(root)};
const deviceRoot = ${JSON.stringify(deviceRoot)};
const id = ${JSON.stringify(id)};
const projectState = new LocalState(join(root, ".forge", "state.sqlite"));
const deviceState = LocalState.deviceRecords(deviceRoot);
let calls = 0;
const opened = openLevels({
  root,
  stateRoot: root,
  projectState,
  deviceState,
  namespace: "forge/memory",
  actor: ${JSON.stringify(actor)},
  servesProject: true,
  caller: "agent",
  write: true,
  requestId: ${JSON.stringify(name)},
  beforeRegistration() {
    if (++calls !== 2) return;
    writeFileSync(${JSON.stringify(ready)}, "");
    if (readSync(0, Buffer.alloc(1)) !== 1) throw new Error("registration cancelled");
  },
});
try {
  await opened.levels.project();
  if (${confirmRule}) {
    const upgrade = memoryUpgrade(deviceRoot, { known: true });
    upgrade.capture(true, undefined, false, id);
    upgrade.remember("note/000000001", ${JSON.stringify(stamp)});
  }
} finally {
  await opened.close();
  await projectState.close();
  await deviceState.close();
}`,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    onTestFinished(() => {
      if (child.exitCode === null) child.kill();
    });
    return {
      child,
      ready,
      async go() {
        await child.stdin.write("g");
        await child.stdin.end();
      },
    };
  };
  try {
    mkdirSync(join(root, ".forge"), { recursive: true });
    mkdirSync(deviceRoot, { recursive: true });
    const projectState = new LocalState(join(root, ".forge", "state.sqlite"));
    try {
      const owner = (await projectState.open(true))!;
      owner.put("forge/core-project", "identity", { id }, actor, {
        expectRevision: 0,
      });
    } finally {
      await projectState.close();
    }
    const first = spawnRegistration("first", true);
    const second = spawnRegistration("second", false);
    try {
      await Promise.all(
        [first, second].map(({ ready, child }) => waitForFile(ready, child)),
      );
      await first.go();
      expect(await first.child.exited).toBe(0);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        "note/000000001": sha("owner-confirmed:" + stamp),
      });
      await second.go();
      expect(await second.child.exited).toBe(0);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
        "note/000000001": sha("owner-confirmed:" + stamp),
      });
    } finally {
      for (const { child } of [first, second])
        if (child.exitCode === null) child.kill();
      await Promise.allSettled([first.child.exited, second.child.exited]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
