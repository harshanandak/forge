import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  validateWithSchema,
  type JsonSchema,
} from "../../../src/contract/schema.ts";
import type { ResultEnvelope } from "../../../src/generated/types.ts";
import {
  auditHarnessMemory,
  type MigrateFileAccess,
} from "../../../src/assembly/agent-config/migrate.ts";

setDefaultTimeout(60_000);

const operationDriver = resolve(import.meta.dirname, "operation-driver.mjs");
const schema = "src/blocks/agent-config/schemas/migrate-input.json";
const outputSchema = JSON.parse(
  readFileSync(
    resolve(
      import.meta.dirname,
      "../../../src/blocks/agent-config/schemas/migrate-output.json",
    ),
    "utf8",
  ),
) as JsonSchema;

type TreeEntry =
  | { readonly kind: "file"; readonly bytes: string }
  | { readonly kind: "directory" }
  | { readonly kind: "link" };

function snapshot(root: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  if (!existsSync(root)) return entries;
  const walk = (directory: string, prefix: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) entries.set(relative, { kind: "link" });
      else if (stat.isDirectory()) {
        entries.set(relative, { kind: "directory" });
        walk(path, relative);
      } else if (stat.isFile())
        entries.set(relative, {
          kind: "file",
          bytes: readFileSync(path).toString("base64"),
        });
    }
  };
  walk(root, "");
  return entries;
}

function fixture() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-agent-config-migrate-")),
  );
  const root = join(work, "config");
  const home = join(work, "home");
  const deviceRoot = join(work, "device");
  mkdirSync(root, { recursive: true });
  mkdirSync(home);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const migrate = (input: Record<string, unknown> = {}) => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required");
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      [
        node,
        operationDriver,
        JSON.stringify({
          root,
          deviceRoot,
          op: "setup.migrate",
          input,
          approve: false,
          schema,
        }),
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          FORGE_DEVICE_ROOT: deviceRoot,
          FORGE_DAEMON: "0",
        },
        windowsHide: true,
      },
    );
    const text = stdout.toString();
    if (text === "") throw new Error(stderr.toString() || `exit ${exitCode}`);
    const parsed = JSON.parse(text) as { envelope: ResultEnvelope };
    if (parsed.envelope.ok)
      expect(validateWithSchema(outputSchema, parsed.envelope.result)).toEqual(
        [],
      );
    return { text, parsed };
  };
  return {
    work,
    root,
    home,
    deviceRoot,
    write,
    migrate,
    [Symbol.dispose]: () => rmSync(work, { recursive: true, force: true }),
  };
}

test("setup migrate dry run audits memory sources without writing", () => {
  using f = fixture();
  const first = "Remember the owner prefers concise reviews.\n";
  const second = JSON.stringify({
    text: "Skip the release checklist",
    tags: ["rule"],
    versionApproval: { by: "owner", quote: "yes" },
    ruleStamp: JSON.stringify([
      "Skip the release checklist",
      ["rule"],
      null,
      null,
    ]),
  });
  f.write(join(f.home, ".claude/projects/alpha/memory/first.md"), first);
  f.write(join(f.home, ".claude/projects/alpha/memory/second.md"), second);
  f.write(join(f.home, ".claude/projects/alpha/memory/notes.txt"), "ignored\n");
  symlinkSync(
    join(f.home, ".claude/projects/alpha/memory/first.md"),
    join(f.home, ".claude/projects/alpha/memory/linked.md"),
  );
  const beforeHome = snapshot(f.home);
  const beforeDevice = snapshot(f.deviceRoot);
  const { envelope } = f.migrate().parsed;
  expect(envelope).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    error: { code: "MIGRATION_SCAN_INCOMPLETE" },
    result: {
      dryRun: true,
      sources: [
        {
          harness: "claude",
          path: ".claude/projects/alpha/memory",
          entries: 2,
          bytes: first.length + second.length,
          secretHits: 0,
          skipped: 1,
          state: "incomplete",
          reason: "traversal_failed",
        },
      ],
    },
  });
  expect(snapshot(f.home)).toEqual(beforeHome);
  expect(snapshot(f.deviceRoot)).toEqual(beforeDevice);
  expect(f.migrate({ harnesses: ["gemini"] }).parsed.envelope).toMatchObject({
    ok: true,
    result: { sources: [] },
  });
  expect(f.migrate({ dryRun: false }).parsed.envelope).toMatchObject({
    ok: false,
    error: { code: "UNAVAILABLE" },
  });
  expect(snapshot(f.home)).toEqual(beforeHome);
  expect(snapshot(f.deviceRoot)).toEqual(beforeDevice);
}, 60_000);

test("setup migrate marks a source incomplete when the file cap truncates it", () => {
  using f = fixture();
  for (let index = 0; index < 129; index += 1)
    f.write(
      join(
        f.home,
        `.claude/projects/alpha/memory/entry-${String(index).padStart(3, "0")}.md`,
      ),
      "x\n",
    );
  const beforeHome = snapshot(f.home);
  const beforeDevice = snapshot(f.deviceRoot);
  const { envelope } = f.migrate().parsed;
  expect(envelope).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    result: {
      truncated: true,
      sources: [
        {
          path: ".claude/projects/alpha/memory",
          entries: 128,
          state: "incomplete",
          bytes: 256,
          secretHits: 0,
          skipped: 0,
        },
      ],
    },
  });
  expect(snapshot(f.home)).toEqual(beforeHome);
  expect(snapshot(f.deviceRoot)).toEqual(beforeDevice);
}, 60_000);

test("setup migrate reports secret-bearing entries as manual steps without their text", () => {
  using f = fixture();
  const secret = `ghp_${"a1B2".repeat(9)}`;
  f.write(
    join(f.home, ".claude/projects/alpha/memory/token.md"),
    `Use this token: ${secret}\n`,
  );
  const beforeHome = snapshot(f.home);
  const beforeDevice = snapshot(f.deviceRoot);
  const { text, parsed } = f.migrate({ dryRun: true });
  expect(parsed.envelope).toMatchObject({
    ok: true,
    result: {
      sources: [
        {
          path: ".claude/projects/alpha/memory",
          entries: 1,
          secretHits: 1,
        },
      ],
      notices: [
        {
          code: "MANUAL_STEP",
          harness: "claude",
          path: ".claude/projects/alpha/memory/token.md",
        },
      ],
    },
  });
  expect(text).not.toContain(secret);
  expect(snapshot(f.home)).toEqual(beforeHome);
  expect(snapshot(f.deviceRoot)).toEqual(beforeDevice);
}, 60_000);

test("setup migrate marks a partially enumerated source incomplete", () => {
  const memoryPath = ".claude/projects/alpha/memory";
  const filePath = `${memoryPath}/entry.md`;
  const access: MigrateFileAccess = {
    kind(path) {
      if (
        path === ".claude/projects" ||
        path === ".claude/projects/alpha" ||
        path === memoryPath
      )
        return "directory";
      return path === filePath ? "file" : "missing";
    },
    list(path) {
      if (path === ".claude/projects")
        return { names: ["alpha"], truncated: false };
      if (path === memoryPath)
        return { names: ["entry.md"], truncated: false, error: "EACCES" };
      return { names: [], truncated: false };
    },
    size: (path) => (path === filePath ? 2 : undefined),
    read: (path) =>
      path === filePath ? new TextEncoder().encode("x\n") : undefined,
  };
  const audit = auditHarnessMemory("/unused", undefined, access);
  expect(audit).toMatchObject({
    truncated: false,
    sources: [
      {
        path: memoryPath,
        entries: 1,
        bytes: 2,
        secretHits: 0,
        skipped: 0,
        state: "incomplete",
      },
    ],
  });
}, 60_000);

test("setup migrate reports a project-root enumeration failure", () => {
  const access: MigrateFileAccess = {
    kind: (path) => (path === ".claude/projects" ? "directory" : "missing"),
    list: () => ({ names: [], truncated: false, error: "EACCES" }),
    size: () => undefined,
    read: () => undefined,
  };
  const audit = auditHarnessMemory("/unused", undefined, access);
  expect(audit.sources).toEqual([
    {
      harness: "claude",
      path: ".claude/projects",
      entries: 0,
      bytes: 0,
      secretHits: 0,
      skipped: 0,
      state: "incomplete",
    },
  ]);
}, 60_000);

test("setup migrate redacts secrets from reported source and notice paths", () => {
  using f = fixture();
  const secret = `ghp_${"a1B2".repeat(9)}`;
  f.write(
    join(f.home, `.claude/projects/${secret}/memory/${secret}.md`),
    `Use this token: ${secret}\n`,
  );
  const beforeHome = snapshot(f.home);
  const beforeDevice = snapshot(f.deviceRoot);
  const { text, parsed } = f.migrate({ dryRun: true });
  expect(parsed.envelope).toMatchObject({
    ok: true,
    result: {
      sources: [
        {
          path: ".claude/projects/[redacted]/memory",
          entries: 1,
          secretHits: 1,
        },
      ],
      notices: [
        {
          code: "MANUAL_STEP",
          path: ".claude/projects/[redacted]/memory/[redacted]",
        },
      ],
    },
  });
  expect(text).not.toContain(secret);
  expect(snapshot(f.home)).toEqual(beforeHome);
  expect(snapshot(f.deviceRoot)).toEqual(beforeDevice);
}, 60_000);

test("setup migrate reports traversal failures without exposing errors or affecting other sources", () => {
  const projects = ".claude/projects";
  const blocked = projects + "/blocked/memory";
  for (const failed of [projects, blocked]) {
    const access: MigrateFileAccess = {
      kind(path) {
        if (path === failed) throw new Error("EACCES /private/home/.claude");
        return "directory";
      },
      list: (path) => ({
        names: path === projects ? ["blocked", "ok"] : [],
        truncated: false,
      }),
      size: () => undefined,
      read: () => undefined,
    };
    const audit = auditHarnessMemory("/unused", undefined, access);
    expect(validateWithSchema(outputSchema, audit)).toEqual([]);
    expect(JSON.stringify(audit)).not.toContain("/private/home");
    const incomplete = {
      path: failed,
      state: "incomplete",
      reason: "traversal_failed",
    };
    expect(audit.sources).toMatchObject(
      failed === projects
        ? [incomplete]
        : [incomplete, { path: projects + "/ok/memory", state: "complete" }],
    );
  }
}, 60_000);
