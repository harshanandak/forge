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
  MAX_READ_BYTES,
  MAX_SCAN_DEPTH,
  MAX_SKILL_FILES,
  MAX_SOURCE_ITEMS,
  MAX_TOTAL_ITEMS,
} from "../../../src/assembly/agent-config/import-list.ts";
import {
  MAX_PROJECTS,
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

function emptyAccess(): MigrateFileAccess {
  return {
    kind: () => "missing",
    list: () => ({ names: [], truncated: false }),
    size: () => undefined,
    read: () => undefined,
  };
}

function mapAccess(
  entries: Record<string, string | Uint8Array>,
): MigrateFileAccess {
  const dirs = new Set<string>();
  const children = new Map<string, Set<string>>();
  for (const full of Object.keys(entries)) {
    const parts = full.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join("/");
      const child = parts[i]!;
      dirs.add(dir);
      const set = children.get(dir) ?? new Set<string>();
      set.add(child);
      children.set(dir, set);
    }
  }
  const bytesOf = (value: string | Uint8Array) =>
    typeof value === "string" ? new TextEncoder().encode(value) : value;
  return {
    kind(path) {
      if (Object.hasOwn(entries, path)) return "file";
      return dirs.has(path) ? "directory" : "missing";
    },
    list(path, limit) {
      const all = [...(children.get(path) ?? [])].sort();
      return {
        names: all.slice(0, limit),
        truncated: all.length > limit,
      };
    },
    size(path) {
      const value = entries[path];
      return value === undefined ? undefined : bytesOf(value).byteLength;
    },
    read(path, maxBytes) {
      const value = entries[path];
      if (value === undefined) return undefined;
      const bytes = bytesOf(value);
      if (bytes.byteLength > maxBytes) throw new Error("LIMIT_EXCEEDED");
      return bytes;
    },
  };
}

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

test("import-list folds each skill folder into one row with count and size and never prints contents", () => {
  using f = fixture();
  const sharedText = "PRIVATE_MARKER_DUPLICATE_BODY_12345\n";
  const skillMain = "PRIVATE_SKILL_BODY_67890\n";
  const skillHelper = "PRIVATE_HELPER_SCRIPT\n";
  const skillGuide = "PRIVATE_REF_GUIDE\n";
  f.write(join(f.project, "CLAUDE.md"), sharedText);
  f.write(join(f.home, ".claude/CLAUDE.md"), sharedText);
  f.write(join(f.project, ".agents/skills/review/SKILL.md"), skillMain);
  f.write(join(f.project, ".agents/skills/review/helper.ts"), skillHelper);
  f.write(join(f.project, ".agents/skills/review/refs/guide.md"), skillGuide);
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
          path: ".agents/skills/review",
          size: skillMain.length + skillHelper.length + skillGuide.length,
          files: 3,
          duplicate: false,
        },
      ],
    },
  });
  expect(text).not.toContain("PRIVATE_");
  expect(text).not.toContain("MEMORY_BODY_SECRET");
  expect(text).not.toContain("CODEX_BODY_SECRET");
  expect(snapshot(f.project)).toEqual(beforeProject);
  expect(snapshot(f.home)).toEqual(beforeHome);
  expect(snapshot(f.deviceRoot)).toEqual(beforeDevice);
}, 60_000);

test("import-list compares all skill files and relative names for duplicates across tools", () => {
  const project = mapAccess({
    ".agents/skills/same/SKILL.md": "main\n",
    ".agents/skills/same/refs/guide.md": "guide\n",
    ".agents/skills/diff-body/SKILL.md": "shared-main\n",
    ".agents/skills/diff-body/helper.md": "body-a\n",
    ".agents/skills/diff-name/SKILL.md": "rename-main\n",
    ".agents/skills/diff-name/alpha.md": "same-helper\n",
  });
  const home = mapAccess({
    ".claude/skills/same/SKILL.md": "main\n",
    ".claude/skills/same/refs/guide.md": "guide\n",
    ".claude/skills/diff-body/SKILL.md": "shared-main\n",
    ".claude/skills/diff-body/helper.md": "body-b\n",
    ".claude/skills/diff-name/SKILL.md": "rename-main\n",
    ".claude/skills/diff-name/beta.md": "same-helper\n",
    ".claude/skills/extra/SKILL.md": "rename-main\n",
    ".claude/skills/extra/beta.md": "same-helper\n",
    ".claude/skills/extra/extra.md": "bonus\n",
  });
  const result = listImportCandidates("/proj-a", "/home-b", undefined, (s) =>
    s === "project" ? project : home,
  );
  const byPath = new Map(result.items.map((item) => [item.path, item]));
  expect(byPath.get(".agents/skills/same")).toMatchObject({
    files: 2,
    size: 11,
    duplicate: true,
  });
  expect(byPath.get(".claude/skills/same")).toMatchObject({
    files: 2,
    size: 11,
    duplicate: true,
  });
  expect(byPath.get(".agents/skills/diff-body")?.duplicate).toBe(false);
  expect(byPath.get(".claude/skills/diff-body")?.duplicate).toBe(false);
  expect(byPath.get(".agents/skills/diff-name")?.duplicate).toBe(false);
  expect(byPath.get(".claude/skills/diff-name")?.duplicate).toBe(false);
  expect(byPath.get(".claude/skills/extra")?.duplicate).toBe(false);
  expect(result.limitsReached).toEqual([]);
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

test("import-list refuses symlinks leading outside both at skill root and inside a skill", () => {
  using f = fixture();
  const target = join(f.outside, "escaped.md");
  f.write(target, "OUTSIDE_SECRET_CONTENT\n");
  mkdirSync(join(f.project, ".claude/skills"), { recursive: true });
  symlinkSync(target, join(f.project, ".claude/skills/link.md"));
  symlinkSync(f.outside, join(f.project, ".claude/skills/dir-link"));
  f.write(join(f.project, ".agents/skills/linked-skill/SKILL.md"), "ok\n");
  symlinkSync(target, join(f.project, ".agents/skills/linked-skill/out.md"));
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
        {
          tool: "shared",
          kind: "skill",
          scope: "project",
          path: ".agents/skills/linked-skill",
          size: 3,
          files: 1,
          skipped: 1,
          duplicate: false,
          reason: "symlink_refused",
        },
      ],
    },
  });
  expect(text).not.toContain("OUTSIDE_SECRET_CONTENT");
}, 60_000);

test("import-list never opens credential-named files at skill root or inside a skill", () => {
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
      if (path === ".claude/skills" || path === ".claude/skills/my-skill")
        return "directory";
      if (path === ".claude/skills/my-skill/SKILL.md") return "file";
      return "missing";
    },
    list(path) {
      if (path === ".claude/skills")
        return { names: [...credentialNames, "my-skill"], truncated: false };
      if (path === ".claude/skills/my-skill")
        return { names: ["SKILL.md", ".env"], truncated: false };
      return { names: [], truncated: false };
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
  const result = listImportCandidates("/proj-a", "/home-b", ["claude"], (s) =>
    s === "project" ? fakeAccess : emptyAccess(),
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
  expect(touched).not.toContain("kind:.claude/skills/my-skill/.env");
  expect(touched).not.toContain("size:.claude/skills/my-skill/.env");
  expect(touched).not.toContain("read:.claude/skills/my-skill/.env");
  expect(result.items).toContainEqual({
    tool: "claude",
    kind: "skill",
    scope: "project",
    path: ".claude/skills/my-skill",
    size: 4,
    files: 1,
    skipped: 1,
    duplicate: false,
    reason: "credential_name",
  });
}, 60_000);

test("import-list reports unreadable files both directly and inside a skill folder", () => {
  const direct = ".claude/CLAUDE.md";
  const skillFile = ".claude/skills/broken/SKILL.md";
  const fakeAccess: MigrateFileAccess = {
    kind: (target) => {
      if (target === direct || target === skillFile) return "file";
      if (target === ".claude/skills" || target === ".claude/skills/broken")
        return "directory";
      return "missing";
    },
    list: (target) => {
      if (target === ".claude/skills")
        return { names: ["broken"], truncated: false };
      if (target === ".claude/skills/broken")
        return { names: ["SKILL.md"], truncated: false };
      return { names: [], truncated: false };
    },
    size: (target) =>
      target === direct || target === skillFile ? 12 : undefined,
    read: () => {
      throw new Error("EACCES");
    },
  };
  const result = listImportCandidates("/proj-a", "/home-b", ["claude"], (s) =>
    s === "project" ? fakeAccess : emptyAccess(),
  );
  expect(result.items).toEqual([
    {
      tool: "claude",
      kind: "instructions",
      scope: "project",
      path: direct,
      size: 12,
      duplicate: false,
      reason: "unreadable",
    },
    {
      tool: "claude",
      kind: "skill",
      scope: "project",
      path: ".claude/skills/broken",
      size: 12,
      files: 1,
      skipped: 1,
      duplicate: false,
      reason: "unreadable",
    },
  ]);
  expect(result.truncated).toBe(false);
}, 60_000);

test("import-list keeps per-source limits independent so one full source does not drop home entries", () => {
  const projectEntries: Record<string, string> = {};
  for (let i = 0; i <= MAX_SOURCE_ITEMS; i += 1)
    projectEntries[`.agents/skills/s-${String(i).padStart(3, "0")}/SKILL.md`] =
      `skill-${i}\n`;
  const homeEntries: Record<string, string> = {};
  for (let i = 0; i < 60; i += 1) {
    homeEntries[`.claude/skills/h-${String(i).padStart(3, "0")}/SKILL.md`] =
      `home-skill-${i}\n`;
    homeEntries[`.claude/skills/h-${String(i).padStart(3, "0")}/helper.md`] =
      `helper-${i}\n`;
  }
  homeEntries[".claude/projects/alpha/memory/note.md"] = "note\n";
  homeEntries[".codex/AGENTS.md"] = "codex\n";
  const result = listImportCandidates("/proj-a", "/home-b", undefined, (s) =>
    mapAccess(s === "project" ? projectEntries : homeEntries),
  );
  expect(result.limitsReached).toEqual([
    { limit: "max_files", tool: "shared", kind: "skill", scope: "project" },
  ]);
  expect(result.truncated).toBe(true);
  expect(result.items.filter((item) => item.scope === "project")).toHaveLength(
    MAX_SOURCE_ITEMS,
  );
  expect(
    result.items.filter(
      (item) =>
        item.scope === "home" &&
        item.tool === "claude" &&
        item.kind === "skill",
    ),
  ).toHaveLength(60);
  expect(result.items.some((item) => item.path === ".codex/AGENTS.md")).toBe(
    true,
  );
  expect(
    result.items.some(
      (item) => item.path === ".claude/projects/alpha/memory/note.md",
    ),
  ).toBe(true);
}, 60_000);

test("import-list reports max_files, max_skill_files, max_depth, max_file_bytes, max_projects, max_total_files and max_read_bytes with source details", () => {
  using f = fixture();
  for (let i = 0; i <= MAX_SOURCE_ITEMS; i += 1)
    f.write(
      join(f.project, `.agents/skills/s-${String(i).padStart(3, "0")}.md`),
      `skill-${i}\n`,
    );
  f.write(join(f.project, ".claude/skills/a/b/c/d/e/f/deep.md"), "too deep\n");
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
      limitsReached: [
        { limit: "max_files", tool: "shared", kind: "skill", scope: "project" },
      ],
      limits: {
        maxFiles: MAX_SOURCE_ITEMS,
        maxTotalFiles: MAX_TOTAL_ITEMS,
        maxSkillFiles: MAX_SKILL_FILES,
        maxDepth: MAX_SCAN_DEPTH,
        maxFileBytes: MAX_SOURCE_FILE_BYTES,
        maxReadBytes: MAX_READ_BYTES,
        maxProjects: MAX_PROJECTS,
      },
    },
  });
  const depthRes = f.run({ harnesses: ["claude"] }).parsed.envelope;
  expect(depthRes).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    result: {
      truncated: true,
      limitsReached: [
        { limit: "max_depth", tool: "claude", kind: "skill", scope: "project" },
      ],
    },
  });
  const sizeRes = f.run({ harnesses: ["codex"] }).parsed.envelope;
  expect(sizeRes).toMatchObject({
    ok: false,
    status: "INCOMPLETE",
    result: {
      truncated: true,
      limitsReached: [
        {
          limit: "max_file_bytes",
          tool: "codex",
          kind: "instructions",
          scope: "home",
        },
      ],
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
    (s) =>
      s === "home"
        ? {
            kind: (p) => (p === ".claude/projects" ? "directory" : "missing"),
            list: () => ({ names: ["p0"], truncated: true }),
            size: () => undefined,
            read: () => undefined,
          }
        : emptyAccess(),
  );
  expect(projectLimit.limitsReached).toEqual([
    { limit: "max_projects", tool: "claude", kind: "memory", scope: "home" },
  ]);
  const bigSkill: Record<string, string> = {
    ".agents/skills/huge/SKILL.md": "main\n",
  };
  for (let i = 0; i < MAX_SKILL_FILES; i += 1)
    bigSkill[`.agents/skills/huge/f-${String(i).padStart(3, "0")}.md`] = "x";
  bigSkill[".agents/skills/next/SKILL.md"] = "ok\n";
  const skillLimit = listImportCandidates(
    "/proj-a",
    "/home-b",
    ["shared"],
    (s) => (s === "project" ? mapAccess(bigSkill) : emptyAccess()),
  );
  expect(skillLimit.limitsReached).toEqual([
    {
      limit: "max_skill_files",
      tool: "shared",
      kind: "skill",
      scope: "project",
    },
  ]);
  expect(skillLimit.items.some((i) => i.path === ".agents/skills/next")).toBe(
    true,
  );
  const fullChunk = new Uint8Array(MAX_SOURCE_FILE_BYTES);
  const readBudgetEntries: Record<string, Uint8Array> = {};
  for (let i = 0; i < 200; i += 1)
    readBudgetEntries[`.agents/skills/r-${String(i).padStart(3, "0")}.md`] =
      fullChunk;
  const readBudgetHome: Record<string, Uint8Array> = {};
  for (let i = 0; i < 100; i += 1)
    readBudgetHome[`.claude/skills/r-${String(i).padStart(3, "0")}.md`] =
      fullChunk;
  const readLimit = listImportCandidates("/proj-a", "/home-b", undefined, (s) =>
    mapAccess(s === "project" ? readBudgetEntries : readBudgetHome),
  );
  expect(readLimit.limitsReached).toEqual([
    { limit: "max_read_bytes", tool: "claude", kind: "skill", scope: "home" },
  ]);
  expect(readLimit.items).toHaveLength(300);
  const totalProj: Record<string, string> = {};
  const totalHome: Record<string, string> = {};
  for (let i = 0; i < MAX_SOURCE_ITEMS; i += 1) {
    const id = String(i).padStart(3, "0");
    totalProj[`.agents/skills/s-${id}.md`] = "a";
    totalProj[`.claude/skills/s-${id}.md`] = "a";
    totalHome[`.agents/skills/s-${id}.md`] = "a";
    totalHome[`.claude/skills/s-${id}.md`] = "a";
  }
  totalHome[".codex/AGENTS.md"] = "extra";
  const totalLimit = listImportCandidates(
    "/proj-a",
    "/home-b",
    undefined,
    (s) => mapAccess(s === "project" ? totalProj : totalHome),
  );
  expect(totalLimit.items).toHaveLength(MAX_TOTAL_ITEMS);
  expect(totalLimit.limitsReached).toContainEqual({
    limit: "max_total_files",
    tool: "codex",
    kind: "instructions",
    scope: "home",
  });
}, 60_000);
