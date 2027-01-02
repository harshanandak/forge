import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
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
  isCredentialFileName,
  listImportCandidates,
} from "../../../src/assembly/agent-config/import-list.ts";
import {
  MAX_PROJECTS,
  MAX_SCAN_DEPTH,
  MAX_SOURCE_ENTRIES,
  MAX_SOURCE_FILE_BYTES,
  type MigrateFileAccess,
} from "../../../src/assembly/agent-config/migrate.ts";

setDefaultTimeout(60_000);

const operationDriver = resolve(import.meta.dirname, "operation-driver.mjs");
const schema = "src/blocks/agent-config/schemas/import-list-input.json";
const outputSchema = JSON.parse(
  readFileSync(
    resolve(
      import.meta.dirname,
      "../../../src/blocks/agent-config/schemas/import-list-output.json",
    ),
    "utf8",
  ),
) as JsonSchema;

function snapshot(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  if (!existsSync(root)) return entries;
  const walk = (directory: string, prefix: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) entries.set(rel, "link");
      else if (stat.isDirectory()) {
        entries.set(rel, "dir");
        walk(path, rel);
      } else if (stat.isFile()) {
        try {
          entries.set(rel, readFileSync(path).toString("base64"));
        } catch {
          entries.set(rel, `unreadable:${stat.size}`);
        }
      }
    }
  };
  walk(root, "");
  return entries;
}

function fixture() {
  const work = realpathSync.native(
    mkdtempSync(join(tmpdir(), "forge-import-list-")),
  );
  const project = join(work, "project");
  const home = join(work, "home");
  const deviceRoot = join(work, "device");
  const outside = join(work, "outside");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const run = (input: Record<string, unknown> = {}) => {
    const node = Bun.which("node");
    if (!node) throw new Error("Node is required");
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      [
        node,
        operationDriver,
        JSON.stringify({
          root: project,
          deviceRoot,
          op: "setup.import-list",
          input,
          approve: false,
          schema,
        }),
      ],
      {
        cwd: project,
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
    expect(validateWithSchema(outputSchema, parsed.envelope.result)).toEqual(
      [],
    );
    return { text, parsed };
  };
  return {
    work,
    project,
    home,
    deviceRoot,
    outside,
    write,
    run,
    [Symbol.dispose]: () => {
      chmodSync(project, 0o700);
      chmodSync(home, 0o700);
      rmSync(work, { recursive: true, force: true });
    },
  };
}

test("import-list finds known files across scopes, flags duplicates and never prints contents", () => {
  using f = fixture();
  const sharedText = "PRIVATE_MARKER_DUPLICATE_BODY_12345\n";
  const uniqueText = "PRIVATE_MARKER_UNIQUE_BODY_67890\n";
  f.write(join(f.project, "CLAUDE.md"), sharedText);
  f.write(join(f.home, ".claude/CLAUDE.md"), sharedText);
  f.write(join(f.project, ".agents/skills/review/SKILL.md"), uniqueText);
  f.write(
    join(f.home, ".claude/projects/alpha/memory/note.md"),
    "MEMORY_BODY_SECRET\n",
  );
  f.write(join(f.home, ".codex/AGENTS.md"), "CODEX_BODY_SECRET\n");
  const beforeProject = snapshot(f.project);
  const beforeHome = snapshot(f.home);
  const beforeDevice = snapshot(f.deviceRoot);
  const { text, parsed } = f.run();
  expect(parsed.envelope).toMatchObject({
    ok: true,
    status: "OK",
    result: {
      kind: "agent-config.import-list",
      dryRun: true,
      limitsReached: [],
      truncated: false,
      items: [
        {
          tool: "claude",
          kind: "instructions",
          scope: "home",
          path: ".claude/CLAUDE.md",
          size: sharedText.length,
          duplicate: true,
        },
        {
          tool: "claude",
          kind: "memory",
          scope: "home",
          path: ".claude/projects/alpha/memory/note.md",
          size: "MEMORY_BODY_SECRET\n".length,
          duplicate: false,
        },
        {
          tool: "codex",
          kind: "instructions",
          scope: "home",
          path: ".codex/AGENTS.md",
          size: "CODEX_BODY_SECRET\n".length,
          duplicate: false,
        },
        {
          tool: "claude",
          kind: "instructions",
          scope: "project",
          path: "CLAUDE.md",
          size: sharedText.length,
          duplicate: true,
        },
        {
          tool: "shared",
          kind: "skill",
          scope: "project",
          path: ".agents/skills/review/SKILL.md",
          size: uniqueText.length,
          duplicate: false,
        },
      ],
    },
  });
  expect(text).not.toContain("PRIVATE_MARKER");
  expect(text).not.toContain("MEMORY_BODY_SECRET");
  expect(text).not.toContain("CODEX_BODY_SECRET");
  expect(snapshot(f.project)).toEqual(beforeProject);
  expect(snapshot(f.home)).toEqual(beforeHome);
  expect(snapshot(f.deviceRoot)).toEqual(beforeDevice);
}, 60_000);

test("import-list treats missing tool folders as normal empty output", () => {
  using f = fixture();
  const { parsed } = f.run();
  expect(parsed.envelope).toMatchObject({
    ok: true,
    status: "OK",
    result: {
      items: [],
      limitsReached: [],
      truncated: false,
    },
  });
}, 60_000);

test("import-list refuses symlinks leading outside without following them", () => {
  using f = fixture();
  const target = join(f.outside, "escaped.md");
  f.write(target, "OUTSIDE_SECRET_CONTENT\n");
  mkdirSync(join(f.project, ".claude/skills"), { recursive: true });
  symlinkSync(target, join(f.project, ".claude/skills/link.md"));
  symlinkSync(f.outside, join(f.project, ".claude/skills/dir-link"));
  const { text, parsed } = f.run();
  expect(parsed.envelope).toMatchObject({
    ok: true,
    status: "OK",
    result: {
      items: [
        {
          tool: "claude",
          kind: "skill",
          scope: "project",
          path: ".claude/skills/dir-link",
          size: null,
          duplicate: false,
          reason: "symlink_refused",
        },
        {
          tool: "claude",
          kind: "skill",
          scope: "project",
          path: ".claude/skills/link.md",
          size: null,
          duplicate: false,
          reason: "symlink_refused",
        },
      ],
    },
  });
  expect(text).not.toContain("OUTSIDE_SECRET_CONTENT");
}, 60_000);

test("import-list never opens credential-named files", () => {
  const credentialNames = [
    ".env",
    ".env.local",
    "app.env",
    "auth.json",
    "credentials.yaml",
    "api-tokens.md",
    "private_keys.txt",
    "server.pem",
  ];
  for (const name of credentialNames)
    expect(isCredentialFileName(`.claude/skills/${name}`)).toBe(true);
  expect(isCredentialFileName(".claude/skills/author.md")).toBe(false);
  expect(isCredentialFileName(".claude/skills/keyboard.md")).toBe(false);
  expect(isCredentialFileName(".claude/skills/SKILL.md")).toBe(false);
  const touched: string[] = [];
  const fakeAccess: MigrateFileAccess = {
    kind(path) {
      touched.push(`kind:${path}`);
      return path === ".claude/skills" ? "directory" : "missing";
    },
    list(path) {
      return path === ".claude/skills"
        ? { names: [...credentialNames, "SKILL.md"], truncated: false }
        : { names: [], truncated: false };
    },
    size(path) {
      touched.push(`size:${path}`);
      return 4;
    },
    read(path) {
      touched.push(`read:${path}`);
      return new TextEncoder().encode("safe");
    },
  };
  const result = listImportCandidates(
    "/proj-a",
    "/home-b",
    ["claude"],
    (scope) =>
      scope === "project"
        ? fakeAccess
        : {
            kind: () => "missing",
            list: () => ({ names: [], truncated: false }),
            size: () => undefined,
            read: () => undefined,
          },
  );
  for (const name of credentialNames) {
    expect(touched).not.toContain(`kind:.claude/skills/${name}`);
    expect(touched).not.toContain(`size:.claude/skills/${name}`);
    expect(touched).not.toContain(`read:.claude/skills/${name}`);
    expect(result.items).toContainEqual({
      tool: "claude",
      kind: "skill",
      scope: "project",
      path: `.claude/skills/${name}`,
      size: null,
      duplicate: false,
      reason: "credential_name",
    });
  }
}, 60_000);

test("import-list reports an unreadable file as a row with a reason", () => {
  const path = ".claude/CLAUDE.md";
  const fakeAccess: MigrateFileAccess = {
    kind: (target) => (target === path ? "file" : "missing"),
    list: () => ({ names: [], truncated: false }),
    size: (target) => (target === path ? 12 : undefined),
    read: () => {
      throw new Error("EACCES");
    },
  };
  const result = listImportCandidates(
    "/proj-a",
    "/home-b",
    ["claude"],
    (scope) =>
      scope === "project"
        ? fakeAccess
        : {
            kind: () => "missing",
            list: () => ({ names: [], truncated: false }),
            size: () => undefined,
            read: () => undefined,
          },
  );
  expect(result.items).toEqual([
    {
      tool: "claude",
      kind: "instructions",
      scope: "project",
      path,
      size: 12,
      duplicate: false,
      reason: "unreadable",
    },
  ]);
  expect(result.truncated).toBe(false);
}, 60_000);

test("import-list reports max_files, max_depth, max_file_bytes and max_projects limits", () => {
  using f = fixture();
  for (let i = 0; i <= MAX_SOURCE_ENTRIES; i += 1)
    f.write(
      join(f.project, `.agents/skills/s-${String(i).padStart(3, "0")}.md`),
      `skill-${i}\n`,
    );
  f.write(join(f.project, ".claude/skills/a/b/c/deep.md"), "too deep\n");
  f.write(
    join(f.home, ".codex/AGENTS.md"),
    "x".repeat(MAX_SOURCE_FILE_BYTES + 1),
  );
  const filesRes = f.run({ harnesses: ["shared"] }).parsed.envelope;
  expect(filesRes).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    error: { code: "IMPORT_LIST_INCOMPLETE" },
    result: {
      truncated: true,
      limitsReached: ["max_files"],
      limits: {
        maxFiles: MAX_SOURCE_ENTRIES,
        maxDepth: MAX_SCAN_DEPTH,
        maxFileBytes: MAX_SOURCE_FILE_BYTES,
        maxProjects: MAX_PROJECTS,
      },
    },
  });
  const depthRes = f.run({ harnesses: ["claude"] }).parsed.envelope;
  expect(depthRes).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    result: { truncated: true, limitsReached: ["max_depth"] },
  });
  const sizeRes = f.run({ harnesses: ["codex"] }).parsed.envelope;
  expect(sizeRes).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    result: {
      truncated: true,
      limitsReached: ["max_file_bytes"],
      items: [
        {
          tool: "codex",
          kind: "instructions",
          scope: "home",
          path: ".codex/AGENTS.md",
          size: MAX_SOURCE_FILE_BYTES + 1,
          duplicate: false,
          reason: "too_large",
        },
      ],
    },
  });
  const projectLimit = listImportCandidates(
    "/proj-a",
    "/home-b",
    ["claude"],
    (scope) =>
      scope === "home"
        ? {
            kind: (p) => (p === ".claude/projects" ? "directory" : "missing"),
            list: () => ({ names: ["p0"], truncated: true }),
            size: () => undefined,
            read: () => undefined,
          }
        : {
            kind: () => "missing",
            list: () => ({ names: [], truncated: false }),
            size: () => undefined,
            read: () => undefined,
          },
  );
  expect(projectLimit.limitsReached).toEqual(["max_projects"]);
  expect(projectLimit.truncated).toBe(true);
}, 60_000);
