import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ResultEnvelope } from "../../../src/generated/types.ts";

setDefaultTimeout(60_000);

const driver = resolve(import.meta.dirname, "operation-driver.mjs");
const OWNER_FILE_REL = join(".forge-agent-config", "home-owner.json");
const SCHEMAS = {
  "setup.init": "src/blocks/agent-config/schemas/init-input.json",
  "setup.trust": "src/blocks/agent-config/schemas/trust-input.json",
  "setup.apply": "src/blocks/agent-config/schemas/apply-input.json",
  "setup.check": "src/blocks/agent-config/schemas/check-input.json",
  "setup.migrate": "src/blocks/agent-config/schemas/migrate-input.json",
  "setup.rollback": "src/blocks/agent-config/schemas/rollback-input.json",
} as const;

type Op = keyof typeof SCHEMAS;

function snapshotTree(root: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (rel: string) => {
    const dir = rel ? join(root, rel) : root;
    for (const name of readdirSync(dir).sort()) {
      const childRel = rel ? join(rel, name) : name;
      const full = join(root, childRel);
      const info = lstatSync(full);
      if (info.isDirectory()) walk(childRel);
      else if (info.isFile()) out[childRel] = readFileSync(full);
    }
  };
  if (existsSync(root)) walk("");
  return out;
}

function expectSameBytes(
  actual: Readonly<Record<string, Buffer>>,
  expected: Readonly<Record<string, Buffer>>,
) {
  expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  for (const key of Object.keys(expected)) {
    expect(actual[key]?.equals(expected[key]!)).toBe(true);
  }
}

function runOpAsync(
  home: string,
  root: string,
  deviceRoot: string,
  op: Op,
  input: Record<string, unknown> = {},
): Promise<{ exitCode: number | null; envelope: ResultEnvelope }> {
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required");
  const payload = JSON.stringify({
    op,
    schema: SCHEMAS[op],
    root,
    deviceRoot,
    input,
    approve: true,
  });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    FORGE_DEVICE_ROOT: deviceRoot,
    FORGE_DAEMON: "0",
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return new Promise((done, reject) => {
    const child = spawn(node, [driver, payload], {
      cwd: root,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => {
      const text = Buffer.concat(stdout).toString("utf8");
      if (!text) {
        reject(
          new Error(
            `No output for ${op} (exit ${String(exitCode)}): ${Buffer.concat(stderr).toString("utf8")}`,
          ),
        );
        return;
      }
      const parsed = JSON.parse(text) as { envelope: ResultEnvelope };
      done({ exitCode, envelope: parsed.envelope });
    });
  });
}

function createWorkspace() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-home-owner-")),
  );
  const home = join(work, "user-home");
  mkdirSync(home);

  const makeClient = (
    name: string,
    profile: string,
    instruction: string,
    deviceName = `device-${name}`,
  ) => {
    const root = join(work, `config-${name}`);
    const deviceRoot = join(work, deviceName);
    const write = (rel: string, text: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    };
    write(
      ".forge/config.yaml",
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks: {
          "agent-config": { source: { builtin: "forge/agent-config" } },
        },
      }),
    );
    write(
      "agent-config.yaml",
      `schemaVersion: forge.agent-config/1
profile:
  name: ${profile}
  dataRule: discount
  harnesses: [claude]
  instructions: [instructions/shared/behavior.md]
`,
    );
    write("instructions/shared/behavior.md", instruction);
    return {
      root,
      deviceRoot,
      setInstruction: (text: string) =>
        write("instructions/shared/behavior.md", text),
      run: (
        op: Op,
        input: Record<string, unknown> = {},
        overrideDevice = deviceRoot,
      ) => runOpAsync(home, root, overrideDevice, op, input),
      async trustAndInit(overrideDevice = deviceRoot) {
        const init = await runOpAsync(home, root, overrideDevice, "setup.init");
        expect(init.envelope.ok).toBe(true);
        const trust = await runOpAsync(
          home,
          root,
          overrideDevice,
          "setup.trust",
        );
        expect(trust.envelope.ok).toBe(true);
      },
    };
  };

  return {
    work,
    home,
    ownerFile: join(home, OWNER_FILE_REL),
    makeClient,
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

function errorOf(envelope: ResultEnvelope): {
  code?: string;
  message?: string;
} {
  return (
    (envelope as { error?: { code?: string; message?: string } }).error ?? {}
  );
}

function readOwner(ownerFile: string): {
  schemaVersion: string;
  forgeHome: string;
  updatedAt: string;
} {
  return JSON.parse(readFileSync(ownerFile, "utf8")) as {
    schemaVersion: string;
    forgeHome: string;
    updatedAt: string;
  };
}

test("second Forge home with a different profile is refused without modifying user home", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "alpha", "From alpha.\n");
  const b = w.makeClient("b", "beta", "From beta.\n");
  await a.trustAndInit();
  const applied = await a.run("setup.apply");
  expect(applied.envelope.ok).toBe(true);
  expect(existsSync(w.ownerFile)).toBe(true);
  expect(readOwner(w.ownerFile).forgeHome).toBe(a.deviceRoot);
  if (process.platform !== "win32") {
    expect(statSync(w.ownerFile).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(w.ownerFile)).mode & 0o777).toBe(0o700);
  }
  const before = snapshotTree(w.home);

  await b.trustAndInit();
  const refused = await b.run("setup.apply");
  expect(refused.envelope.ok).toBe(false);
  expect(errorOf(refused.envelope).code).toBe("INPUT_CONFLICT");
  expect(errorOf(refused.envelope).message).toContain(a.deviceRoot);
  expectSameBytes(snapshotTree(w.home), before);
});

test("second Forge home with the same profile name is refused without modifying user home", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "personal", "From home 1.\n");
  const b = w.makeClient("b", "personal", "From home 2.\n");
  await a.trustAndInit();
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);
  const before = snapshotTree(w.home);

  await b.trustAndInit();
  const refused = await b.run("setup.apply");
  expect(refused.envelope.ok).toBe(false);
  expect(errorOf(refused.envelope).code).toBe("INPUT_CONFLICT");
  expect(errorOf(refused.envelope).message).toContain(a.deviceRoot);
  expectSameBytes(snapshotTree(w.home), before);
});

test("repeat apply from the owning Forge home succeeds without rewriting the owner record", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "personal", "Version 1.\n");
  await a.trustAndInit();
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);
  const ownerBefore = readFileSync(w.ownerFile);
  const ownerMtimeBefore = statSync(w.ownerFile).mtimeMs;

  expect((await a.run("setup.apply")).envelope.ok).toBe(true);
  expect(readFileSync(w.ownerFile).equals(ownerBefore)).toBe(true);
  expect(statSync(w.ownerFile).mtimeMs).toBe(ownerMtimeBefore);

  a.setInstruction("Version 2.\n");
  expect((await a.run("setup.trust")).envelope.ok).toBe(true);
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);
  expect(readFileSync(w.ownerFile).equals(ownerBefore)).toBe(true);
  expect(statSync(w.ownerFile).mtimeMs).toBe(ownerMtimeBefore);
  expect(readFileSync(join(w.home, ".claude", "AGENTS.md"), "utf8")).toContain(
    "Version 2.",
  );
});

test("equivalent resolved paths via link or Windows casing match the owning Forge home", async () => {
  using w = createWorkspace();
  const realParent = join(w.work, "real-parent");
  mkdirSync(realParent);
  const a = w.makeClient(
    "a",
    "personal",
    "Initial.\n",
    join("real-parent", "device-a"),
  );
  await a.trustAndInit();
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);

  const linkParent = join(w.work, "parent-link");
  symlinkSync(
    realParent,
    linkParent,
    process.platform === "win32" ? "junction" : "dir",
  );
  const link = join(linkParent, "device-a");
  a.setInstruction("Via link.\n");
  expect((await a.run("setup.trust", {}, link)).envelope.ok).toBe(true);
  expect((await a.run("setup.apply", {}, link)).envelope.ok).toBe(true);

  if (process.platform === "win32") {
    const toggled = a.deviceRoot.replace(/[A-Za-z]/g, (c) =>
      c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase(),
    );
    a.setInstruction("Via casing.\n");
    expect((await a.run("setup.trust", {}, toggled)).envelope.ok).toBe(true);
    expect((await a.run("setup.apply", {}, toggled)).envelope.ok).toBe(true);
  }
});

test("a missing owning Forge home can be replaced by a new Forge home", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "personal", "Shared content.\n");
  const b = w.makeClient("b", "personal", "Shared content.\n");
  await a.trustAndInit();
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);
  rmSync(a.deviceRoot, { recursive: true, force: true });

  await b.trustAndInit();
  const replaced = await b.run("setup.apply");
  expect(replaced.envelope.ok).toBe(true);
  expect(readOwner(w.ownerFile).forgeHome).toBe(b.deviceRoot);
});

test("damaged owner records refuse writes and are never silently replaced", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "personal", "Initial.\n");
  const b = w.makeClient("b", "personal", "Other.\n");
  await a.trustAndInit();
  await b.trustAndInit();
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);

  for (const bad of [
    "{not json",
    JSON.stringify({
      schemaVersion: "forge.home-owner/99",
      forgeHome: a.deviceRoot,
      updatedAt: new Date().toISOString(),
    }),
    JSON.stringify({
      schemaVersion: "forge.home-owner/1",
      forgeHome: "relative/path",
      updatedAt: new Date().toISOString(),
    }),
  ]) {
    writeFileSync(w.ownerFile, bad);
    const before = snapshotTree(w.home);
    for (const client of [a, b]) {
      const refused = await client.run("setup.apply");
      expect(refused.envelope.ok).toBe(false);
      expect(errorOf(refused.envelope).code).toBe("ACCOUNT_INTEGRITY");
      expectSameBytes(snapshotTree(w.home), before);
    }
  }
});

test("simultaneous first applies allow exactly one winner", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "personal", "From home A.\n");
  const b = w.makeClient("b", "personal", "From home B.\n");
  await a.trustAndInit();
  await b.trustAndInit();
  expect(existsSync(w.ownerFile)).toBe(false);

  const [first, second] = await Promise.all([
    a.run("setup.apply"),
    b.run("setup.apply"),
  ]);
  const outcomes = [
    { client: a, marker: "From home A.", envelope: first.envelope },
    { client: b, marker: "From home B.", envelope: second.envelope },
  ];
  const winners = outcomes.filter((item) => item.envelope.ok);
  const losers = outcomes.filter((item) => !item.envelope.ok);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  expect(["INPUT_CONFLICT", "UNAVAILABLE"]).toContain(
    errorOf(losers[0]!.envelope).code ?? "",
  );
  expect(readOwner(w.ownerFile).forgeHome).toBe(winners[0]!.client.deviceRoot);
  const claude = readFileSync(join(w.home, ".claude", "AGENTS.md"), "utf8");
  expect(claude).toContain(winners[0]!.marker);
  expect(claude).not.toContain(losers[0]!.marker);
});

test("read-only and dry-run operations keep working and report ownership conflicts", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "personal", "From home A.\n");
  const b = w.makeClient("b", "personal", "From home B.\n");
  await a.trustAndInit();
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);
  await b.trustAndInit();

  const checked = await b.run("setup.check");
  expect(checked.envelope.ok).toBe(true);
  expect(
    checked.envelope.warnings.some(
      (warning) =>
        warning.code === "INPUT_CONFLICT" &&
        warning.message.includes(a.deviceRoot),
    ),
  ).toBe(true);

  const migrated = await b.run("setup.migrate", { dryRun: true });
  expect(migrated.envelope.ok).toBe(true);
  expect(
    migrated.envelope.warnings.some(
      (warning) =>
        warning.code === "INPUT_CONFLICT" &&
        warning.message.includes(a.deviceRoot),
    ),
  ).toBe(true);
});

test("rollback from another home is refused, and full rollback from owner releases the record", async () => {
  using w = createWorkspace();
  const a = w.makeClient("a", "personal", "First.\n");
  const b = w.makeClient("b", "personal", "Second.\n");
  await a.trustAndInit();
  await b.trustAndInit();
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);

  a.setInstruction("Updated.\n");
  expect((await a.run("setup.trust")).envelope.ok).toBe(true);
  expect((await a.run("setup.apply")).envelope.ok).toBe(true);
  const partialRollback = await a.run("setup.rollback");
  expect(partialRollback.envelope.ok).toBe(true);
  expect(existsSync(w.ownerFile)).toBe(true);
  expect(readOwner(w.ownerFile).forgeHome).toBe(a.deviceRoot);
  expect((await b.run("setup.apply")).envelope.ok).toBe(false);

  const c = w.makeClient("c", "personal", "Only once.\n");
  const d = w.makeClient("d", "personal", "After release.\n");
  const otherHome = join(w.work, "other-home");
  mkdirSync(otherHome);
  expect(
    (await runOpAsync(otherHome, b.root, b.deviceRoot, "setup.apply")).envelope
      .ok,
  ).toBe(true);

  rmSync(w.home, { recursive: true, force: true });
  mkdirSync(w.home);
  await c.trustAndInit();
  expect((await c.run("setup.apply")).envelope.ok).toBe(true);
  const before = snapshotTree(w.home);
  const crossRollback = await b.run("setup.rollback");
  expect(crossRollback.envelope.ok).toBe(false);
  expect(errorOf(crossRollback.envelope).code).toBe("INPUT_CONFLICT");
  expect(errorOf(crossRollback.envelope).message).toContain(c.deviceRoot);
  expectSameBytes(snapshotTree(w.home), before);

  const fullRollback = await c.run("setup.rollback");
  expect(fullRollback.envelope.ok).toBe(true);
  expect(existsSync(w.ownerFile)).toBe(false);
  await d.trustAndInit();
  expect((await d.run("setup.apply")).envelope.ok).toBe(true);
  expect(readOwner(w.ownerFile).forgeHome).toBe(d.deviceRoot);
});
