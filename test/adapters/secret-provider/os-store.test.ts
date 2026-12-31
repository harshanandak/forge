import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { expect, test } from "bun:test";
import {
  forgeHandleStore,
  osHandleStore,
} from "../../../src/assembly/os-handle-store.ts";
import { isUnavailable } from "../../../src/assembly/secret-provider.ts";
import { windowsCredentials } from "../../../src/adapters/process/windows-credentials.ts";
import type {
  ProcessPort,
  ProcessResult,
  SpawnOptions,
} from "../../../src/ports/process.ts";
import type { ForgeHandleStore } from "../../../src/ports/secret-provider.ts";

const timeout = 10_000;
const CANARY = "canary-value-7f3a9c Ã©";
const HOME = "/home/alice";
const OUTSIDE_PATH = dirname(process.execPath);

type Run = { path: string; args: readonly string[]; options: SpawnOptions };

const result = (exitCode: number, stdout = "", stderr = ""): ProcessResult => ({
  exitCode,
  signal: null,
  stdout,
  stderr,
  timedOut: false,
  truncated: false,
  durationMs: 1,
});

function keychain(
  behaviour: {
    probe?: ProcessResult;
    dropWrites?: boolean;
    locked?: boolean;
  } = {},
) {
  const items = new Map<string, string>();
  const runs: Run[] = [];
  const at = (args: readonly string[], flag: string) =>
    args[args.indexOf(flag) + 1]!;
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: (executable) =>
      executable === "secret-tool"
        ? { kind: "resolved", path: process.execPath }
        : { kind: "unavailable", reason: "missing", remedy: "install" },
    run: (executable, args, options) => {
      runs.push({ path: executable.path, args, options });
      if (behaviour.locked) return Promise.resolve(result(1, "", "locked"));
      if (executable.path.endsWith("security")) {
        if (args[0] === "default-keychain")
          return Promise.resolve(
            behaviour.probe ?? result(0, '    "/login.keychain-db"\n'),
          );
        if (args[0] === "-i") {
          const words = options.stdin!.trim().split(" ");
          if (!behaviour.dropWrites)
            items.set(at(words, "-a"), at(words, "-w"));
          return Promise.resolve(result(0));
        }
        const name = at(args, "-a");
        const value = items.get(name);
        if (args[0] === "delete-generic-password") {
          items.delete(name);
          return Promise.resolve(result(value === undefined ? 44 : 0));
        }
        return Promise.resolve(
          value === undefined ? result(44) : result(0, `${value}\n`),
        );
      }
      const name = at(args, "account");
      if (args[0] === "store") {
        if (!behaviour.dropWrites) items.set(name, options.stdin!);
        return Promise.resolve(result(0));
      }
      if (args[0] === "clear") {
        items.delete(name);
        return Promise.resolve(result(0));
      }
      const value = items.get(name);
      return Promise.resolve(
        value === undefined ? result(1) : result(0, value),
      );
    },
  };
  return { port, runs, items };
}

const storeFor = (
  platform: "darwin" | "linux",
  port: ProcessPort,
  projectRoot = tmpdir(),
) =>
  osHandleStore({
    platform,
    attended: false,
    processes: port,
    environment: { HOME, PATH: OUTSIDE_PATH, GITHUB_TOKEN: "ghp-unrelated" },
    home: HOME,
    projectRoot,
  }) as ForgeHandleStore;

test.each(["darwin", "linux"] as const)(
  "the %s OS store round-trips a handle without putting it on a command line",
  async (platform) => {
    const { port, runs, items } = keychain();
    const store = storeFor(platform, port);
    expect(store.backend).toBe("os");
    expect(await store.get("cloud/token")).toBeUndefined();
    expect(await store.set("cloud/token", CANARY)).toBe(true);
    expect(await store.get("cloud/token")).toBe(CANARY);
    expect([...items.values()].join()).not.toContain("canary");
    for (const run of runs) {
      expect(run.args.join(" ")).not.toContain("canary");
      expect(run.options.sensitive).toBe(true);
      expect(run.options.cwd).toBe(HOME);
      expect(run.options.env.GITHUB_TOKEN).toBeUndefined();
    }
    const write = runs.find((run) => run.options.stdin !== undefined)!;
    expect(write.options.redact).toContain(CANARY);
    expect(await store.delete("cloud/token")).toBe(true);
    expect(await store.delete("cloud/token")).toBe(true);
    expect(await store.get("cloud/token")).toBeUndefined();
  },
  timeout,
);

test.each(["darwin", "linux"] as const)(
  "the %s OS store reports a write it cannot read back, or a locked store, as Unavailable",
  async (platform) => {
    const dropped = storeFor(platform, keychain({ dropWrites: true }).port);
    expect(isUnavailable(await dropped.set("cloud/token", CANARY))).toBe(true);
    const locked = storeFor(platform, keychain({ locked: true }).port);
    expect(isUnavailable(await locked.get("cloud/token"))).toBe(true);
    expect(isUnavailable(await locked.set("cloud/token", CANARY))).toBe(true);
    expect(isUnavailable(await locked.delete("cloud/token"))).toBe(true);
  },
  timeout,
);

test(
  "the OS store refuses a stored value that is not its own encoding",
  async () => {
    const { port, items } = keychain();
    items.set("cloud/token", "not base64 !");
    expect(
      isUnavailable(await storeFor("linux", port).get("cloud/token")),
    ).toBe(true);
  },
  timeout,
);

test(
  "Linux without secret-tool, or with one only inside the project, is Unavailable, and a configured store is never replaced by the OS store",
  () => {
    const { port } = keychain();
    const missing = {
      ...port,
      resolve: () => ({ kind: "unavailable", reason: "x", remedy: "y" }),
    } as ProcessPort;
    expect(isUnavailable(storeFor("linux", missing))).toBe(true);
    expect(isUnavailable(storeFor("linux", port, OUTSIDE_PATH))).toBe(true);
    const base = {
      platform: "linux" as const,
      processes: port,
      home: HOME,
      projectRoot: tmpdir(),
      files: undefined as never,
    };
    expect(
      (
        forgeHandleStore({
          ...base,
          environment: { PATH: OUTSIDE_PATH },
        }) as ForgeHandleStore
      ).backend,
    ).toBe("os");
    expect(
      isUnavailable(
        forgeHandleStore({
          ...base,
          environment: { FORGE_ENCRYPTION_KEY: "short" },
        }),
      ),
    ).toBe(true);
  },
  timeout,
);

test(
  "the Windows OS store keeps handles under a forge target and reports native failures as Unavailable",
  async () => {
    const saved = new Map<string, Uint8Array>();
    let broken = false;
    const native = () => ({
      read: (target: string) => {
        if (broken) throw new Error("C:\\Users\\alice native failure");
        return saved.get(target);
      },
      write: (target: string, bytes: Uint8Array) =>
        void saved.set(target, bytes),
      remove: (target: string) => void saved.delete(target),
    });
    const store = osHandleStore({
      platform: "win32",
      processes: keychain().port,
      environment: {},
      home: HOME,
      projectRoot: tmpdir(),
      windows: native,
    }) as ForgeHandleStore;
    expect(await store.set("cloud/token", CANARY)).toBe(true);
    expect([...saved.keys()]).toEqual(["forge:cloud/token"]);
    expect(await store.get("cloud/token")).toBe(CANARY);
    broken = true;
    const failure = await store.get("cloud/token");
    expect(isUnavailable(failure)).toBe(true);
    expect(JSON.stringify(failure)).not.toContain("alice");
  },
  timeout,
);

test.skipIf(process.platform !== "win32")(
  "Windows Credential Manager round-trips, deletes idempotently and refuses oversized values",
  () => {
    const credentials = windowsCredentials();
    const target = `forge-test:${process.pid}:${Date.now()}`;
    expect(credentials.read(target)).toBeUndefined();
    credentials.write(target, Buffer.from(CANARY, "utf8"));
    expect(Buffer.from(credentials.read(target)!).toString("utf8")).toBe(
      CANARY,
    );
    credentials.remove(target);
    credentials.remove(target);
    expect(credentials.read(target)).toBeUndefined();
    expect(() => credentials.write(target, new Uint8Array(2561))).toThrow();
  },
  timeout,
);

test.each([true, undefined])(
  "Mac attendance %s saves without probing",
  async (attended) => {
    const { port, runs } = keychain({ probe: absent });
    const store = osHandleStore({
      platform: "darwin",
      processes: port,
      environment: {},
      home: HOME,
      projectRoot: tmpdir(),
      ...(attended === undefined ? {} : { attended }),
    }) as ForgeHandleStore;
    expect(await store.set("cloud/token", CANARY)).toBe(true);
    expect(runs.map((run) => run.args[0])).toEqual([
      "-i",
      "find-generic-password",
    ]);
    expect(runs[0]?.options.timeoutMs).toBe(10_000);
  },
  timeout,
);

const absent = result(
  1,
  "",
  "security: SecKeychainCopyDefault: A default keychain could not be found.\n",
);

test.each([
  ["absent", absent, true],
  ["present", result(0, '    "/login.keychain-db"'), false],
  ["timed out", { ...absent, timedOut: true }, false],
  ["truncated", { ...absent, truncated: true }, false],
  ["unexpected error", result(1, "", "locked"), false],
  ["ended by a signal", { ...absent, signal: "SIGTERM" }, false],
  ["other exit code", { ...absent, exitCode: 2 }, false],
  [
    "unconfirmed end",
    {
      ...absent,
      supervision: {
        mode: "supervised",
        backend: "process-group",
        supervisorPid: 1,
        stoppedPids: [],
        confirmed: false,
        supervisorResidentBytes: 0,
      },
    },
    false,
  ],
  ["contradictory output", { ...absent, stdout: "/login.keychain-db" }, false],
  ["empty success", result(0), false],
] as const)(
  "Mac default keychain %s preserves searchable credentials",
  async (_label, probe, missing) => {
    const { port, runs, items } = keychain({ probe });
    const store = storeFor("darwin", port);
    const name = "cloud/token";
    const write = await store.set(name, CANARY);
    expect(missing ? isUnavailable(write) : write === true).toBe(true);
    expect(runs.map((run) => run.args[0])).toEqual(
      missing
        ? ["default-keychain"]
        : ["default-keychain", "-i", "find-generic-password"],
    );
    items.set(name, Buffer.from(CANARY).toString("base64url"));
    expect(await store.get(name)).toBe(CANARY);
    expect(await store.delete(name)).toBe(true);
    expect(items.has(name)).toBe(false);
    const fresh = storeFor("darwin", port);
    const start = runs.length;
    expect(await fresh.get(name)).toBeUndefined();
    expect(runs.slice(start).map((run) => run.args[0])).toEqual([
      "find-generic-password",
    ]);
  },
  timeout,
);
