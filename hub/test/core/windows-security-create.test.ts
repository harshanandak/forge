import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { win32 } from "node:path";
import type { WindowsSecurityReader } from "../../src/contract/windows-security.ts";
import {
  createPathProtection,
  UnverifiedDirectoryCreation,
} from "../../src/core/protect.ts";
import {
  decodeWindowsDescriptor,
  readSid,
} from "../../src/core/windows-security-read.ts";
import {
  creationFixtures,
  type CreationRecipe,
  type CreationSide,
  spellingNames,
} from "./protect-windows-native-fixture.ts";
import { frozenDirectoryOutcome } from "./protect-windows-reference.ts";

type Creator = WindowsSecurityReader & {
  isDirectory(path: string): boolean;
  createDirectory(path: string, descriptor: Buffer): boolean;
  move(source: string, target: string): boolean;
  removeDirectory(path: string): boolean;
  createFile(path: string, descriptor: Buffer): boolean;
  setSecurity(path: string, descriptor: Buffer): boolean;
};
type Clock = { end: number; now: () => number };
type Create = (native: Creator, target: string, clock: Clock) => string;
type Operation = "create-dir" | "create-file" | "harden-file";
type Owned = <T>(
  status: number,
  handle: unknown,
  close: (handle: unknown) => unknown,
  use: (handle: unknown) => T,
) => T;
type Outcome = boolean | "unverified";
type Hook = (creator: Creator) => Creator;

const library = new URL(
  "../../src/core/windows-security-create.ts",
  import.meta.url,
);
const missing = (..._args: unknown[]): never => "missing" as never;
const {
  createPrivateWindowsDirectory = missing,
  createPrivateWindowsFile = missing,
  hardenPrivateWindowsFile = missing,
  privateDescriptor = missing,
} = (existsSync(library) ? await import(library.href) : {}) as {
  createPrivateWindowsDirectory?: Create;
  createPrivateWindowsFile?: Create;
  hardenPrivateWindowsFile?: Create;
  privateDescriptor?: (sid: Buffer, directory: boolean) => Buffer;
};
const creators: Record<Operation, Create> = {
  "create-dir": createPrivateWindowsDirectory,
  "create-file": createPrivateWindowsFile,
  "harden-file": hardenPrivateWindowsFile,
};
const {
  withOwnedHandle = missing,
  windowsDirectoryCreator,
  windowsFileCreator = missing,
} = (await import("../../src/adapters/windows-security.ts")) as unknown as {
  withOwnedHandle?: Owned;
  windowsDirectoryCreator?: () => Promise<Creator>;
  windowsFileCreator?: () => Promise<Creator>;
};
const budget = 5_000;
const timeout = 10_000;
const covered = new Set<string>();

afterAll(() => {
  console.log(
    `COVERED ${covered.size} OF 21: ${[...covered].sort().join(",")}`,
  );
});

function outcome(run: () => string): Outcome {
  try {
    const result = run();
    return result === "published_unverified"
      ? "unverified"
      : result === "private";
  } catch {
    return false;
  }
}

let processes = () => 0;
let excluded = 0;
let trace: string[] = [];
let raw = "";
let counter: Promise<() => number> | undefined;

async function processCounter() {
  const koffi = await import("koffi");
  const kernel32 = koffi.load("kernel32.dll");
  const create = kernel32.func(
    "void * __stdcall CreateJobObjectW(void *attributes, void *name)",
  );
  const assign = kernel32.func(
    "int __stdcall AssignProcessToJobObject(void *job, void *process)",
  );
  const query = kernel32.func(
    "int __stdcall QueryInformationJobObject(void *job, int kind, void *info, uint32_t size, void *length)",
  );
  const current = kernel32.func("void * __stdcall GetCurrentProcess()");
  const job: unknown = create(null, null);
  if (!job || !assign(job, current()))
    throw new Error("AssignProcessToJobObject");
  const accounting = Buffer.alloc(48);
  return () => {
    if (!query(job, 1, accounting, 48, null))
      throw new Error("QueryInformationJobObject");
    return accounting.readUInt32LE(36);
  };
}

async function candidate() {
  let launches = 0;
  if (!windowsDirectoryCreator) {
    const guard = createPathProtection({
      execute(file, args, options) {
        if (/powershell\.exe$/i.test(file)) launches++;
        return spawnSync(file, args, options);
      },
    });
    return {
      native: false,
      launches: () => launches,
      async create(
        target: string,
        _hook: Hook,
        _operation?: Operation,
      ): Promise<Outcome> {
        try {
          return await guard.createPrivateDirectory(target);
        } catch (error) {
          return error instanceof UnverifiedDirectoryCreation && "unverified";
        }
      },
    };
  }
  processes = await (counter ??= processCounter());
  const loading = processes();
  const creator = await windowsDirectoryCreator();
  launches = processes() - loading;
  return {
    native: true,
    launches: () => launches,
    create(
      target: string,
      hook: Hook,
      operation: Operation = "create-dir",
      now = Date.now,
    ) {
      const [started, skipped] = [processes(), excluded];
      raw = "threw";
      const result = outcome(
        () =>
          (raw = creators[operation](hook(creator), target, {
            end: now() + budget,
            now,
          })),
      );
      launches += processes() - started - (excluded - skipped);
      return Promise.resolve(result);
    },
  };
}

async function dropBackupPrivileges() {
  const koffi = await import("koffi");
  const advapi = koffi.load("advapi32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  const open = advapi.func(
    "int __stdcall OpenProcessToken(void *process, uint32_t access, _Out_ void **token)",
  );
  const lookup = advapi.func(
    "int __stdcall LookupPrivilegeValueW(str16 system, str16 name, void *luid)",
  );
  const adjust = advapi.func(
    "int __stdcall AdjustTokenPrivileges(void *token, int all, void *state, uint32_t size, void *previous, _Out_ uint32_t *length)",
  );
  const tokenInfo = advapi.func(
    "int __stdcall GetTokenInformation(void *token, uint32_t kind, void *information, uint32_t size, _Out_ uint32_t *length)",
  );
  const current = kernel32.func("void * __stdcall GetCurrentProcess()");
  const close = kernel32.func("int __stdcall CloseHandle(void *handle)");
  const lastError = kernel32.func("uint32_t __stdcall GetLastError()");
  const handle: unknown[] = [null];
  if (!open(current(), 0x28, handle)) throw new Error("OpenProcessToken");
  const names = [
    "SeBackupPrivilege",
    "SeRestorePrivilege",
    "SeTakeOwnershipPrivilege",
  ];
  const size = 4 + 12 * names.length;
  const state = Buffer.alloc(size);
  state.writeUInt32LE(names.length, 0);
  const luids = new Map<string, string>();
  for (const [index, name] of names.entries()) {
    const luid = state.subarray(4 + 12 * index, 12 + 12 * index);
    if (!lookup(null, name, luid))
      throw new Error(`LookupPrivilegeValueW ${name}`);
    luids.set(name, luid.toString("hex"));
  }
  const readStates = () => {
    const bytes = Buffer.alloc(1024);
    if (!tokenInfo(handle[0], 3, bytes, bytes.length, [0]))
      throw new Error("GetTokenInformation TokenPrivileges");
    const states = new Map<string, number>();
    for (let index = 0; index < bytes.readUInt32LE(0); index++) {
      const start = 4 + 12 * index;
      states.set(
        bytes.subarray(start, start + 8).toString("hex"),
        bytes.readUInt32LE(start + 8),
      );
    }
    return states;
  };
  const beforeDrop = readStates();
  const previous = Buffer.alloc(size);
  if (!adjust(handle[0], 0, state, size, previous, [0]))
    throw new Error("AdjustTokenPrivileges");
  console.log(
    `BACKUP PRIVILEGES DISABLED: ${previous.readUInt32LE(0)} were enabled`,
  );
  return () => {
    try {
      const adjusted = Boolean(adjust(handle[0], 0, previous, 0, null, [0]));
      const error = Number(lastError());
      if (!adjusted || error !== 0)
        throw new Error(`AdjustTokenPrivileges restore ${error}`);
      const restored = readStates();
      const changed = names.filter((name) => {
        const key = luids.get(name)!;
        return restored.get(key) !== beforeDrop.get(key);
      });
      if (changed.length)
        throw new Error(`privileges not restored: ${changed.join(",")}`);
    } finally {
      close(handle[0]);
    }
  };
}

function hooked(
  fixture: ReturnType<typeof creationFixtures>,
  side: CreationSide,
  { fault }: CreationRecipe,
  recordFixtureTime?: (ms: number) => void,
): Hook {
  return (creator) => {
    let staging = "";
    const barrier = (name: string, path: string) => {
      if (fault?.barrier !== name) return;
      const before = processes();
      const started = performance.now();
      fixture.fault(fault, path, side.log);
      recordFixtureTime?.(performance.now() - started);
      excluded += processes() - before;
    };
    return {
      user: () => creator.user(),
      read(path, directory) {
        if (path === staging && fault?.action === "unreadable")
          throw new Error("Injected staging read failure");
        const bytes = creator.read(path, directory);
        trace.push(directory ? "read parent" : "read target");
        return bytes;
      },
      isDirectory: (path) => creator.isDirectory(path),
      createDirectory(path, descriptor) {
        const made = creator.createDirectory(path, descriptor);
        if (made) barrier("staged", (staging = path));
        return made;
      },
      move(source, target) {
        const moved = creator.move(source, target);
        if (moved) barrier("published", target);
        return moved;
      },
      removeDirectory: (path) => creator.removeDirectory(path),
      createFile(path, descriptor) {
        const made = creator.createFile(path, descriptor);
        if (made) barrier("created", path);
        return made;
      },
      setSecurity(path, descriptor) {
        const set = creator.setSecurity(path, descriptor);
        trace.push(`set ${set}`);
        if (set) barrier("hardened", path);
        return set;
      },
    };
  };
}

test.skipIf(process.platform !== "win32")(
  "row 44 publishes a private directory like the frozen reference without ACL PowerShell",
  async () => {
    const recipe: CreationRecipe = {
      row: "44",
      variant: "staging observed, then published",
      expected: true,
      fault: { barrier: "staged", action: "observe" },
    };
    const fixture = creationFixtures([recipe]);
    try {
      const run = await candidate();
      const { reference, candidate: side } = fixture.cases[0]!;
      const expected = fixture.reference(reference, recipe.fault);
      const started = performance.now();
      const actual = await run.create(
        side.target,
        hooked(fixture, side, recipe),
      );
      const elapsed = performance.now() - started;
      const [referenceState, candidateState] = fixture.snapshot()[0]!;
      const lines = (state: string) => state.split("\n");
      console.log(
        JSON.stringify({
          row: recipe.row,
          expected,
          actual,
          elapsed,
          launches: run.launches(),
          native: run.native,
          referenceState,
          candidateState,
        }),
      );
      expect([expected, actual]).toEqual([true, true]);
      expect(lines(candidateState!).slice(0, -1)).toEqual(
        lines(referenceState!).slice(0, -1),
      );
      expect(lines(candidateState!)[0]).toMatch(
        /^target {2}O:@G:S-[\d-]+D:P(AI)?\(A;OICI;FA;;;@\)$/,
      );
      expect(run.launches()).toBe(0);
      expect(run.native).toBe(true);
      expect(elapsed).toBeLessThan(budget);
      expect(candidateState).toBe(referenceState);
      expect(lines(candidateState!).at(-1)).toMatch(
        /^staged O:@D:P(AI)?\(A;OICI;FA;;;@\)$/,
      );
      covered.add(recipe.row);
    } finally {
      fixture.close();
    }
  },
  60_000,
);

test.skipIf(process.platform !== "win32")(
  "the native launch counter sees a process started during creation",
  async () => {
    const run = await candidate();
    const parent = mkdtempSync(win32.join(tmpdir(), "forge-launch-"));
    try {
      const before = run.launches();
      const actual = await run.create(win32.join(parent, "target"), (made) => ({
        ...made,
        isDirectory(path) {
          spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "exit 0"], {
            windowsHide: true,
          });
          return made.isDirectory(path);
        },
      }));
      expect(actual).toBe(true);
      expect(run.launches() - before).toBeGreaterThan(0);
    } finally {
      rmSync(parent, { recursive: true });
    }
  },
  60_000,
);

const staged = (variant: string, sddl: string): CreationRecipe => ({
  row: "40",
  variant,
  expected: false,
  fault: { barrier: "staged", sddl },
});
const published = (
  variant: string,
  fault: Omit<NonNullable<CreationRecipe["fault"]>, "barrier">,
): CreationRecipe => ({
  row: "43",
  variant,
  expected: "unverified",
  fault: { barrier: "published", ...fault },
});
const matrix: CreationRecipe[] = [
  { row: "38", variant: "missing parent", expected: false, parent: "missing" },
  { row: "38", variant: "parent is a file", expected: false, parent: "file" },
  {
    row: "39",
    variant: "parent denies create",
    expected: false,
    parentSddl: "O:@D:P(A;;0x1200a9;;;@)",
  },
  staged("foreign owner", "O:BAD:P(A;OICI;FA;;;@)"),
  staged("unprotected DACL", "O:@D:(A;OICI;FA;;;@)"),
  staged("deny ACE", "O:@D:P(D;OICI;FA;;;@)"),
  staged("other SID", "O:@D:P(A;OICI;FA;;;BA)"),
  staged("no ACE", "O:@D:P"),
  staged("no inheritance flags", "O:@D:P(A;;FA;;;@)"),
  staged("read-only mask", "O:@D:P(A;OICI;0x1200a9;;;@)"),
  {
    row: "40",
    variant: "staging read failure",
    expected: false,
    fault: { barrier: "staged", action: "unreadable" },
  },
  ...(["file", "dir", "full", "junction", "symlink"] as const).map(
    (shape): CreationRecipe => ({
      row: "41",
      variant: `existing ${shape}`,
      expected: false,
      shape,
    }),
  ),
  {
    row: "42",
    variant: "move refused, staging nonempty",
    expected: false,
    shape: "file",
    fault: { barrier: "staged", action: "fill" },
  },
  published("target deleted", { action: "delete" }),
  published("target replaced", { action: "replace" }),
  published("target ACL widened", {
    sddl: "O:@D:P(A;OICI;FA;;;@)(A;OICI;FA;;;BA)",
  }),
  ...[
    "it's $(x) & y;",
    "ünïcødé-日本",
    "line\nbreak",
    "pipe|name",
    "nul\0name",
  ].map((name): CreationRecipe => ({
    row: "86",
    variant: JSON.stringify(name),
    expected: !/[\n|\0]/.test(name),
    name,
  })),
  ...spellingNames.map((spelling): CreationRecipe => ({
    row: "86",
    variant: `${spelling} target spelling`,
    expected: false,
    spelling,
  })),
];

test.skipIf(process.platform !== "win32")(
  "rows 38-43 and path transport match the frozen reference on real NTFS objects",
  async () => {
    let restore: (() => void) | undefined;
    let fixture: ReturnType<typeof creationFixtures> | undefined;
    try {
      restore = await dropBackupPrivileges();
      fixture = creationFixtures(matrix);
      const run = await candidate();
      const results = [];
      for (const { recipe, reference, candidate: side } of fixture.cases) {
        const expected = fixture.reference(reference, recipe.fault);
        let fixtureMs = 0;
        const hook = recipe.fault
          ? hooked(fixture, side, recipe, (ms) => {
              fixtureMs += ms;
            })
          : (creator: Creator) => creator;
        const now = () => performance.now() - fixtureMs;
        const launched = run.launches();
        const started = now();
        const actual = await run.create(side.target, hook, "create-dir", now);
        const elapsed = now() - started;
        const launches = run.launches() - launched;
        console.log(
          JSON.stringify({
            ...recipe,
            actual,
            raw,
            expected,
            elapsed,
            fixtureMs,
            launches,
          }),
        );
        results.push({ expected, actual, raw, elapsed, launches });
      }
      restore();
      restore = undefined;
      const states = fixture.snapshot();
      const entries = (state: string) => state.split("\n").slice(0, -1);
      for (const [index, { recipe }] of fixture.cases.entries()) {
        const [referenceState, candidateState] = states[index]!;
        const { expected, actual, raw, elapsed, launches } = results[index]!;
        console.log(JSON.stringify({ referenceState, candidateState }));
        expect([recipe.variant, expected, actual, launches]).toEqual([
          recipe.variant,
          recipe.expected,
          expected,
          0,
        ]);
        if (expected === false)
          expect([recipe.variant, raw]).toEqual([recipe.variant, "refused"]);
        expect(candidateState).toBe(referenceState);
        expect(elapsed).toBeLessThan(budget);
        const observed = candidateState!
          .split("\n")
          .at(-1)!
          .replace(/(D:P?)AI/, "$1");
        if (recipe.row === "40")
          expect(observed).toBe(
            `staged ${recipe.fault?.sddl ?? "O:@D:P(A;OICI;FA;;;@)"}`,
          );
        const before = entries(fixture.before[index]![1]!);
        const left = entries(referenceState!).filter(
          (entry) => recipe.row === "40" && /^\.forge-private-\* /.test(entry),
        );
        if (expected === false && recipe.row !== "42")
          expect(entries(candidateState!)).toEqual([...left, ...before]);
      }
      const rows = [...new Set(matrix.map(({ row }) => row))];
      expect(rows).toEqual(["38", "39", "40", "41", "42", "43", "86"]);
      for (const row of rows.slice(0, -1)) covered.add(row);
      console.log(`HOSTED ROWS 38-43 AND 86: ${matrix.length} cases`);
    } finally {
      restore?.();
      fixture?.close();
    }
  },
  120_000,
);

const widened = "O:@D:P(A;;FA;;;@)(A;;FA;;;BA)";
const created = (
  row: string,
  variant: string,
  extra: Partial<CreationRecipe> = {},
): CreationRecipe => ({
  row,
  variant,
  expected: false,
  operation: "create-file",
  ...extra,
});
const hardened = (
  row: string,
  variant: string,
  extra: Partial<CreationRecipe> = {},
): CreationRecipe => ({
  row,
  variant,
  expected: false,
  operation: "harden-file",
  parentSddl: "O:@D:P(A;OICI;FA;;;@)",
  shape: "file",
  ...extra,
});
const files: CreationRecipe[] = [
  ...(["file", "dir", "junction", "symlink"] as const).map((shape) =>
    created("47", `existing ${shape}`, { shape }),
  ),
  created("47", "dangling file symlink", { shape: "dangling" }),
  created("48", "missing parent", { parent: "missing" }),
  created("48", "parent denies create", {
    parentSddl: "O:@D:P(A;;0x1200a9;;;@)",
  }),
  created("50", "ACL widened before readback", {
    fault: { barrier: "created", sddl: widened },
  }),
  created("51", "created, observed right after the first close", {
    expected: true,
    fault: { barrier: "created", action: "observe" },
  }),
  hardened("53", "parent not strict", { parentSddl: "O:@D:P(A;;FA;;;@)" }),
  hardened("54", "target is a directory", { shape: "dir" }),
  hardened("54", "target is a symlink", { shape: "symlink" }),
  hardened("54", "target links to a private file", { shape: "filelink" }),
  hardened("55", "foreign owner", { targetSddl: "O:BAD:P(A;;FA;;;@)" }),
  hardened("56", "target denies WRITE_OWNER", {
    targetSddl: "O:@D:P(A;;0x1200a9;;;@)",
  }),
  hardened("57", "ACL widened after set", {
    fault: { barrier: "hardened", sddl: widened },
  }),
  hardened("58", "hardened", { expected: true }),
];

test.skipIf(process.platform !== "win32")(
  "rows 47-58 file creation and hardening match the frozen reference on real NTFS objects",
  async () => {
    let restore: (() => void) | undefined;
    let fixture: ReturnType<typeof creationFixtures> | undefined;
    try {
      restore = await dropBackupPrivileges();
      fixture = creationFixtures(files);
      const run = await candidate();
      const results = [];
      for (const { recipe, reference, candidate: side } of fixture.cases) {
        const expected = fixture.reference(
          reference,
          recipe.fault,
          recipe.operation,
        );
        const launched = run.launches();
        trace = [];
        const started = performance.now();
        const actual = await run.create(
          side.target,
          hooked(fixture, side, recipe),
          recipe.operation,
        );
        const elapsed = performance.now() - started;
        const launches = run.launches() - launched;
        console.log(
          JSON.stringify({
            ...recipe,
            actual,
            raw,
            expected,
            elapsed,
            launches,
          }),
        );
        results.push({ expected, actual, raw, elapsed, launches, trace });
      }
      restore();
      restore = undefined;
      const states = fixture.snapshot();
      for (const [index, { recipe }] of fixture.cases.entries()) {
        const [referenceState, candidateState] = states[index]!;
        const { expected, actual, raw, elapsed, launches, trace } =
          results[index]!;
        console.log(JSON.stringify({ referenceState, candidateState, trace }));
        expect([recipe.variant, expected, actual, launches]).toEqual([
          recipe.variant,
          recipe.expected,
          expected,
          0,
        ]);
        if (expected === false && recipe.row !== "54")
          expect([recipe.variant, raw]).toEqual([recipe.variant, "refused"]);
        if (recipe.shape !== "dangling")
          expect(candidateState).toBe(referenceState);
        expect(elapsed).toBeLessThan(budget);
        if (expected === true)
          expect(candidateState).toMatch(
            /^target \S* O:@G:\S+D:P(AI)?\(A;;FA;;;@\)$/m,
          );
        if (expected === false && !recipe.fault)
          expect(candidateState).toBe(fixture.before[index]![1]);
        if (recipe.fault?.action === "observe")
          expect(candidateState).toMatch(/^created O:@D:P\(A;;FA;;;@\)$/m);
        if (recipe.row === "56")
          expect(trace).toEqual(["read parent", "read target", "set false"]);
        covered.add(recipe.row);
      }
      console.log(`HOSTED ROWS 47-58: ${files.length} cases`);
    } finally {
      restore?.();
      fixture?.close();
    }
  },
  120_000,
);

const sid = Buffer.from([
  1, 5, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 0xe9,
  3, 0, 0,
]);
type Phase = "exists" | "create" | "staging" | "move" | "target" | "remove";
type Faults = Partial<Record<Phase, "fail" | "throw">>;

function fake(faults: Faults, clock = { now: 0, step: 0 }, user = sid) {
  const calls: Phase[] = [];
  let target = "";
  let staging = "";
  const act = (phase: Phase) => {
    calls.push(phase);
    clock.now += clock.step;
    if (faults[phase] === "throw") throw new Error(`Injected ${phase}`);
    return faults[phase] !== "fail";
  };
  const native = {
    user: () => user,
    read(path: string) {
      if (path !== target) expect(path).toBe(staging);
      const phase = path === target ? "target" : "staging";
      if (!act(phase)) throw new Error("Injected read failure");
      return privateDescriptor(sid, true);
    },
    isDirectory(path: string) {
      expect(path).toBe(win32.dirname(target));
      return act("exists");
    },
    createDirectory(path: string, descriptor: Buffer) {
      expect(win32.dirname(path)).toBe(win32.dirname(target));
      expect(win32.basename(path)).toMatch(/^\.forge-private-[0-9a-f]{32}$/);
      expect(descriptor).toEqual(privateDescriptor(user, true));
      staging = path;
      return act("create");
    },
    move(source: string, destination: string) {
      expect([source, destination]).toEqual([staging, target]);
      return act("move");
    },
    removeDirectory(path: string) {
      expect(path).toBe(staging);
      return act("remove");
    },
  } as unknown as Creator;
  const run = (end = 100, requested = "C:\\parent\\target") => {
    target = requested;
    staging = "";
    return createPrivateWindowsDirectory(native, target, {
      end,
      now: () => clock.now,
    });
  };
  return { calls, run };
}

test(
  "the creation descriptor is owner-only, protected, groupless and full control",
  () => {
    const user = readSid(sid, 0, sid.length).sid;
    for (const directory of [true, false]) {
      const bytes = privateDescriptor(sid, directory);
      expect(bytes).toBeInstanceOf(Buffer);
      const { owner, protectedDacl, dacl } = decodeWindowsDescriptor(bytes);
      expect([
        owner,
        bytes.readUInt32LE(8),
        protectedDacl,
        dacl?.map(({ type, flags, mask, sid }) => [type, flags, mask, sid]),
      ]).toEqual([user, 0, true, [[0, directory ? 3 : 0, 0x1f01ff, user]]]);
    }
    expect(() => privateDescriptor(Buffer.alloc(8), true)).toThrow(
      "Invalid Windows security descriptor",
    );
  },
  timeout,
);

const stages = ["exists", "create", "staging", "move"] as const;
test.each([
  ["38 parent missing", { exists: "fail" }, "refused", ["exists"]],
  [
    "39 CreateDirectoryW fails",
    { create: "fail" },
    "refused",
    stages.slice(0, 2),
  ],
  [
    "40 staging not private",
    { staging: "fail" },
    "refused",
    [...stages.slice(0, 3), "remove"],
  ],
  ["41 move refused", { move: "fail" }, "refused", [...stages, "remove"]],
  [
    "42 cleanup fails",
    { move: "fail", remove: "fail" },
    "refused",
    [...stages, "remove"],
  ],
  [
    "43 final check fails",
    { target: "fail" },
    "published_unverified",
    [...stages, "target"],
  ],
  ["44 verified", {}, "private", [...stages, "target"]],
] as const)(
  "row %s",
  (row, faults: Faults, result, calls) => {
    const { run, calls: seen } = fake(faults);
    expect([run(), seen]).toEqual([result, [...calls]]);
    covered.add(row.slice(0, 2));
  },
  timeout,
);

test(
  "row 45 escaping exceptions map to false and only clean publication throws the class",
  async () => {
    const escaping: Faults[] = [
      { exists: "throw" },
      { create: "throw" },
      { move: "throw" },
      { move: "fail", remove: "throw" },
    ];
    for (const faults of escaping) {
      const { run, calls } = fake(faults);
      expect(() => run()).toThrow("Injected");
      expect(outcome(run)).toBe(false);
      expect(calls).not.toContain("target");
    }
    const malformed = fake({}, undefined, Buffer.alloc(8));
    expect(outcome(malformed.run)).toBe(false);
    expect(malformed.calls).toEqual(["exists"]);
    expect(outcome(fake({ target: "throw" }).run)).toBe("unverified");
    const guard = createPathProtection({ platform: "win32" });
    await expect(
      guard.createPrivateDirectory(1 as unknown as string),
    ).rejects.toThrow(TypeError);
    covered.add("45");
  },
  timeout,
);

test(
  "one absolute end refuses before each mutation and accepts late clean completion",
  () => {
    for (const end of [0, -1]) {
      const { run, calls } = fake({});
      expect([run(end), calls]).toEqual(["refused", []]);
    }
    const cases = [
      [100, "refused", ["exists"]],
      [40, "refused", [...stages.slice(0, 3), "remove"]],
      [30, "private", [...stages, "target"]],
    ] as const;
    for (const [step, result, calls] of cases) {
      const { run, calls: seen } = fake({}, { now: 0, step });
      expect([run(), seen]).toEqual([result, [...calls]]);
    }
  },
  timeout,
);

const nonCanonical = [
  ["NUL", "C:\\parent\\a\0b"],
  ["DEL", "C:\\parent\\a\u007fb"],
  ["C1 control", "C:\\parent\\a\u0085b"],
  ["root", "C:\\"],
  ["root dot", "C:\\."],
  ["root dot space", "C:\\. "],
  ["root parent", "C:\\parent\\.."],
  ["extended root", "\\\\?\\C:\\."],
  ["bare relative", "target"],
  ["relative trailing separator", "target\\"],
  ["absolute trailing separator", "C:\\parent\\target\\"],
  ["sub\\target", "parent\\target"],
  ["drive-relative", "C:target"],
  ["extended", "\\\\?\\C:\\parent\\..\\target"],
  ["extended forward slashes", "\\\\?\\C:/parent/target"],
  ["device", "\\\\.\\C:\\parent\\target"],
  ["NT prefix", "\\??\\C:\\parent\\target"],
  ["trailing dot", "C:\\parent\\target."],
  ["trailing space", "C:\\parent\\target "],
  ["256-character leaf", `C:\\parent\\${"a".repeat(256)}`],
  ["256-character component under 260", `C:\\${"a".repeat(256)}`],
  ["forward slashes", "C:/parent/target"],
  ["ADS colon", "C:\\parent\\target:ads"],
  ["null", null as unknown as string],
] as const;

test(
  "non-canonical targets refuse before native calls; a failure does not poison the next request",
  () => {
    const faults: Faults = { create: "fail" };
    const { run, calls } = fake(faults);
    const results = nonCanonical.map(([name, target]) => {
      const before = calls.length;
      return [name, run(100, target), calls.length - before];
    });
    console.log(JSON.stringify(results));
    expect(results).toEqual(nonCanonical.map(([name]) => [name, "refused", 0]));
    expect(run()).toBe("refused");
    expect(fake({}).run()).toBe("private");
    expect(fake({}).run(100, "\\\\server\\share\\target")).toBe("private");
  },
  timeout,
);

const other = Buffer.from(sid);
other.writeUInt32LE(1002, 24);
type FilePhase = "user" | "parent" | "owner" | "create" | "set" | "verify";

function fileFake(
  faults: Partial<Record<FilePhase, "fail" | "throw">>,
  clock = { now: 0, step: 0 },
) {
  const calls: FilePhase[] = [];
  let target = "";
  let written = false;
  const act = (phase: FilePhase) => {
    calls.push(phase);
    clock.now += clock.step;
    if (faults[phase] === "throw") throw new Error(`Injected ${phase}`);
    return faults[phase] !== "fail";
  };
  const read = (directory: boolean) =>
    directory ? "parent" : written ? "verify" : "owner";
  const native = {
    user: () => act("user") && sid,
    read(path: string, directory: boolean) {
      expect(path).toBe(directory ? win32.dirname(target) : target);
      return privateDescriptor(act(read(directory)) ? sid : other, directory);
    },
    createFile(path: string, descriptor: Buffer) {
      expect(path).toBe(target);
      expect(descriptor).toEqual(privateDescriptor(sid, false));
      written = true;
      return act("create");
    },
    setSecurity(path: string, descriptor: Buffer) {
      expect(path).toBe(target);
      expect(descriptor).toEqual(privateDescriptor(sid, false));
      written = true;
      return act("set");
    },
  } as unknown as Creator;
  const run = (
    operation: "create-file" | "harden-file",
    end = 100,
    requested = "C:\\parent\\target",
  ) => {
    target = requested;
    written = false;
    return creators[operation](native, target, { end, now: () => clock.now });
  };
  return { calls, run };
}

const create = "user create user verify".split(" ");
const harden = "user parent user owner set user verify".split(" ");
test.each([
  [
    "create-file",
    "47 48 49",
    { create: "fail" },
    "refused",
    create.slice(0, 2),
  ],
  ["create-file", "50", { verify: "fail" }, "refused", create],
  ["create-file", "51", {}, "private", create],
  ["harden-file", "53", { parent: "fail" }, "refused", harden.slice(0, 2)],
  ["harden-file", "55", { owner: "fail" }, "refused", harden.slice(0, 4)],
  ["harden-file", "56", { set: "fail" }, "refused", harden.slice(0, 5)],
  ["harden-file", "57", { verify: "fail" }, "refused", harden],
  ["harden-file", "58", {}, "private", harden],
] as const)(
  "%s rows %s",
  (
    operation,
    rows,
    faults: Partial<Record<FilePhase, "fail">>,
    result,
    calls,
  ) => {
    const { run, calls: seen } = fileFake(faults);
    expect([run(operation), seen as string[]]).toEqual([result, [...calls]]);
    for (const row of rows.split(" ")) covered.add(row);
  },
  timeout,
);

test(
  "rows 52 and 54 escaping exceptions map to false before any final check",
  () => {
    const escaping = [
      ["create-file", { create: "throw" }],
      ["harden-file", { owner: "throw" }],
      ["harden-file", { set: "throw" }],
    ] as const;
    for (const [operation, faults] of escaping) {
      const [thrown, mapped] = [fileFake(faults), fileFake(faults)];
      expect(() => thrown.run(operation)).toThrow("Injected");
      expect(outcome(() => mapped.run(operation))).toBe(false);
      expect([...thrown.calls, ...mapped.calls]).not.toContain("verify");
    }
    const guard = createPathProtection({ platform: "win32" });
    expect(() =>
      guard.createPrivateWindowsFile(1 as unknown as string),
    ).toThrow(TypeError);
    covered.add("52");
    covered.add("54");
  },
  timeout,
);

test(
  "file operations refuse before each mutation once the end passes and accept late completion",
  () => {
    for (const operation of ["create-file", "harden-file"] as const) {
      const { run, calls } = fileFake({});
      expect([run(operation, 0), calls]).toEqual(["refused", []]);
    }
    const cases = [
      ["harden-file", 50, "refused", harden.slice(0, 4)],
      ["harden-file", 20, "private", harden],
      ["create-file", 100, "refused", create.slice(0, 1)],
      ["create-file", 60, "private", create],
    ] as const;
    for (const [operation, step, result, calls] of cases) {
      const { run, calls: seen } = fileFake({}, { now: 0, step });
      expect([run(operation), seen as string[]]).toEqual([result, [...calls]]);
    }
  },
  timeout,
);

test(
  "non-canonical file targets refuse before native calls",
  () => {
    const { run, calls } = fileFake({});
    const results = nonCanonical.map(([name, target]) => [
      name,
      run("create-file", 100, target),
      run("harden-file", 100, target),
      calls.length,
    ]);
    console.log(JSON.stringify(results));
    expect(results).toEqual(
      nonCanonical.map(([name]) => [name, "refused", "refused", 0]),
    );
    expect([
      fileFake({}).run("create-file"),
      fileFake({}).run("harden-file"),
    ]).toEqual(["private", "private"]);
  },
  timeout,
);

test.skipIf(process.platform === "win32")(
  "row 46 refuses Windows file creation off Windows",
  async () => {
    expect(createPathProtection().createPrivateWindowsFile("target")).toBe(
      false,
    );
    await expect(windowsFileCreator()).rejects.toThrow("Windows required");
    covered.add("46");
  },
  timeout,
);

test.each([
  ["zero status with a handle", 0, "handle", 1, 1],
  ["nonzero completed success with an owned handle", 0x108, "handle", 0, 1],
  ["zero status with missing output", 0, null, 0, 0],
  ["pending status", 0x103, "handle", 0, 0],
  ["warning status", 0x80000005 | 0, "handle", 0, 0],
  ["failure status", 0xc0000034 | 0, "output", 0, 0],
] as const)(
  "forge-2114 %s closes only an owned handle, once",
  (_, status, handle, uses, closes) => {
    let used = 0;
    let closed = 0;
    const open = () =>
      withOwnedHandle(
        status,
        handle,
        () => closed++,
        () => ++used,
      );
    if (uses) expect(open()).toBe(1);
    else expect(open).toThrow(/Windows open status|Cannot open Windows path/);
    expect([used, closed]).toEqual([uses, closes]);
    expect(() =>
      withOwnedHandle(
        0,
        "handle",
        () => closed++,
        () => {
          throw new Error("read failed");
        },
      ),
    ).toThrow("read failed");
    expect(closed).toBe(closes + 1);
  },
  timeout,
);

test(
  "frozen marker parsing refuses failed or unknown completions and keeps late clean ones",
  () => {
    const run = (
      status: number | null,
      stdout: string,
      stderr = "",
      error?: Error,
    ) => frozenDirectoryOutcome({ status, stdout, stderr, error });
    expect([
      run(0, "private\r\n"),
      run(0, "published_unverified\n"),
      run(null, "published_unverified\n", "", new Error("ETIMEDOUT")),
      run(1, ""),
      run(0, ""),
      run(0, "private extra"),
      run(0, "private", "warning"),
    ]).toEqual([true, "unverified", false, false, false, false, false]);
  },
  timeout,
);
