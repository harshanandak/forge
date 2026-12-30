import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { inspect } from "node:util";
import { describe, expect, test } from "bun:test";
import {
  blockSecret,
  encryptionKeyStore,
  isUnavailable,
  pluginEnvironment,
  pluginProvider,
  selectHandleStore,
} from "../../../src/assembly/secret-provider.ts";
import { validateBlockManifest } from "../../../src/blocks/cloud/hosted-records.ts";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import type { DeviceFiles } from "../../../src/ports/device-files.ts";
import type {
  ProcessPort,
  ProcessResult,
  SpawnOptions,
} from "../../../src/ports/process.ts";
import type { ForgeHandleStore } from "../../../src/ports/secret-provider.ts";

const timeout = 10_000;
const CANARY = "canary-value-7f3a9c";

function memoryFiles() {
  const store = new Map<string, string>();
  let locks = 0;
  const files: DeviceFiles = {
    read: (name) => store.get(name),
    write: (name, text) => {
      if (locks === 0) throw new Error("write outside the device lock");
      store.set(name, text);
    },
    remove: (name) => {
      store.delete(name);
    },
    lock: () => {
      locks++;
      return { release: () => void locks-- };
    },
    pin: () => ({ path: "", size: 0, mtimeMs: 0 }),
    scratch: () => ({ path: "", remove: () => undefined }),
  };
  return { files, store };
}

function memoryStore(): ForgeHandleStore {
  const values = new Map<string, string>();
  return {
    backend: "memory",
    get: (name) => Promise.resolve(values.get(name)),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
}

type Run = { args: readonly string[]; options: SpawnOptions };

function pluginProcess(reply?: (request: Record<string, unknown>) => unknown) {
  const vault = new Map<string, string>();
  const runs: Run[] = [];
  const done = (stdout: string, exitCode = 0): ProcessResult => ({
    exitCode,
    signal: null,
    stdout,
    stderr: "",
    timedOut: false,
    truncated: false,
    durationMs: 1,
  });
  const port: ProcessPort = {
    capability: "forge.process/v1",
    resolve: (executable) =>
      executable === "missing-plugin"
        ? { kind: "unavailable", reason: "not found", remedy: "install it" }
        : { kind: "resolved", path: process.execPath },
    run: (_executable, args, options) => {
      runs.push({ args, options });
      const request = JSON.parse(options.stdin ?? "{}") as Record<
        string,
        unknown
      >;
      if (reply !== undefined)
        return Promise.resolve(done(JSON.stringify(reply(request))));
      const name = String(request.name ?? request.reference);
      const answer =
        request.op === "set"
          ? (vault.set(name, String(request.value)), { ok: true })
          : request.op === "delete"
            ? (vault.delete(name), { ok: true })
            : vault.has(name)
              ? { value: vault.get(name) }
              : { missing: true };
      return Promise.resolve(
        done(JSON.stringify({ protocol: "forge.secret/1", ...answer })),
      );
    },
  };
  return { port, runs, vault };
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  return undefined;
}

async function rejectedCode(pending: Promise<unknown>) {
  try {
    await pending;
  } catch (error) {
    if (error instanceof ForgeFailure) return error.error.code;
    throw error;
  }
  return undefined;
}

const key = () => randomBytes(32).toString("base64url");

const vault = { kind: "resolved", path: "/opt/vault" } as const;
const outside = {
  projectRoot: tmpdir(),
  home: dirname(process.execPath),
  pathEntry: dirname(process.execPath),
};

function plugin() {
  return pluginProvider(pluginProcess().port, vault, [], {}, outside.home);
}

function keyed() {
  const store = encryptionKeyStore(memoryFiles().files, key());
  if (isUnavailable(store)) throw new Error(store.reason);
  return store;
}

describe.each([
  ["memory fake", memoryStore],
  ["encryption key", keyed],
  ["plugin", plugin],
] as const)("ForgeHandleStore contract: %s", (_label, make) => {
  test(
    "a handle round-trips, overwrites and deletes",
    async () => {
      const store = make();
      expect(await store.get("cloud/token")).toBeUndefined();
      expect(await store.set("cloud/token", CANARY)).toBe(true);
      expect(await store.get("cloud/token")).toBe(CANARY);
      expect(await store.set("cloud/token", "second")).toBe(true);
      expect(await store.get("cloud/token")).toBe("second");
      expect(await store.delete("cloud/token")).toBe(true);
      expect(await store.get("cloud/token")).toBeUndefined();
      expect(await store.delete("cloud/token")).toBe(true);
    },
    timeout,
  );
});

describe.each([
  ["encryption key", keyed],
  ["plugin", plugin],
] as const)("adapter input checks: %s", (_label, make) => {
  test(
    "names outside the handle grammar and empty or oversized values refuse INPUT_INVALID",
    async () => {
      const store = make();
      const refusals = [
        ...["", "Cloud", "__proto__", "a//b", "../x"].flatMap((name) => [
          store.get(name),
          store.delete(name),
        ]),
        store.set("cloud", ""),
        store.set("cloud", "x".repeat(16_385)),
      ];
      for (const refusal of refusals)
        expect(await rejectedCode(refusal)).toBe("INPUT_INVALID");
    },
    timeout,
  );
});

test(
  "the encryption-key store keeps no plaintext and binds each ciphertext to its name and key",
  async () => {
    const { files, store: disk } = memoryFiles();
    const secret = key();
    const store = encryptionKeyStore(files, secret) as ForgeHandleStore;
    await store.set("cloud/a", CANARY);
    await store.set("cloud/b", "other");
    const text = disk.get("handles.json")!;
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain(secret);
    const doc = JSON.parse(text) as {
      handles: Record<string, unknown>;
    };
    disk.set(
      "handles.json",
      JSON.stringify({
        schema: 1,
        handles: { ...doc.handles, "cloud/b": doc.handles["cloud/a"] },
      }),
    );
    expect(isUnavailable(await store.get("cloud/b"))).toBe(true);
    const wrongKey = encryptionKeyStore(files, key()) as ForgeHandleStore;
    expect(isUnavailable(await wrongKey.get("cloud/a"))).toBe(true);
    disk.set("handles.json", "{not json");
    expect(isUnavailable(await store.get("cloud/a"))).toBe(true);
    expect(isUnavailable(await store.set("cloud/a", "x"))).toBe(true);
    for (const bad of ["", "short", `${key()}=`, "A".repeat(44)])
      expect(isUnavailable(encryptionKeyStore(files, bad))).toBe(true);
  },
  timeout,
);

test.each(["read", "write", "lock"] as const)(
  "a failing device %s is a path-free Unavailable, not a rejection",
  async (method) => {
    const { files } = memoryFiles();
    const failing: DeviceFiles = {
      ...files,
      [method]: () => {
        throw new Error("EACCES: /home/alice/.forge/handles.json");
      },
    };
    const store = encryptionKeyStore(failing, key()) as ForgeHandleStore;
    for (const result of [
      await store.set("cloud/a", "x"),
      await store.delete("cloud/a"),
      ...(method === "read" ? [await store.get("cloud/a")] : []),
    ]) {
      expect(isUnavailable(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("/home/alice");
    }
    expect(await rejectedCode(store.set("Bad", "x"))).toBe("INPUT_INVALID");
  },
  timeout,
);

test(
  "a write that would outgrow the device file limit leaves the saved handles readable",
  async () => {
    const { files, store: disk } = memoryFiles();
    const store = encryptionKeyStore(files, key()) as ForgeHandleStore;
    const big = "v".repeat(16_384);
    let saved = 0;
    while ((await store.set(`cloud/h${saved}`, big)) === true) saved += 1;
    expect(saved).toBeGreaterThan(30);
    expect(disk.get("handles.json")!.length).toBeLessThanOrEqual(1_048_576);
    expect(await store.get("cloud/h0")).toBe(big);
    expect(await store.get(`cloud/h${saved}`)).toBeUndefined();
  },
  timeout,
);

test(
  "the plugin gets secrets only on stdin, marked sensitive and redacted, with a scrubbed environment",
  async () => {
    const { port, runs } = pluginProcess();
    const store = selectHandleStore({
      environment: {
        FORGE_SECRET_PLUGIN: JSON.stringify(["vault", "--profile", "forge"]),
        FORGE_ENCRYPTION_KEY: key(),
        PATH: outside.pathEntry,
        GITHUB_TOKEN: "ghp-unrelated",
      },
      processes: port,
      files: memoryFiles().files,
      projectRoot: outside.projectRoot,
      home: outside.home,
    }) as ForgeHandleStore;
    expect(store.backend).toBe("plugin");
    await store.set("cloud/token", CANARY);
    const run = runs[0]!;
    expect(run.options.cwd).toBe(outside.home);
    expect(run.args).toEqual(["--profile", "forge"]);
    expect(run.args.join(" ")).not.toContain(CANARY);
    expect(JSON.parse(run.options.stdin!)).toEqual({
      protocol: "forge.secret/1",
      op: "set",
      name: "cloud/token",
      value: CANARY,
    });
    expect(run.options.sensitive).toBe(true);
    expect(run.options.redact).toEqual([CANARY]);
    expect(run.options.env).toEqual({ PATH: outside.pathEntry });
    expect(
      pluginEnvironment({ FORGE_ENCRYPTION_KEY: "k", HOME: "/h" }),
    ).toEqual({ HOME: "/h" });
  },
  timeout,
);

test.each([
  ["a reply outside the protocol", () => ({ value: CANARY })],
  ["a non-string value", () => ({ protocol: "forge.secret/1", value: 7 })],
  ["an unacknowledged write", () => ({ protocol: "forge.secret/1" })],
  [
    "a plugin-authored failure",
    () => ({
      protocol: "forge.secret/1",
      kind: "unavailable",
      reason: "/home/alice/My Secrets/vault is locked",
      remedy: "unlock /home/alice/My Secrets",
    }),
  ],
])(
  "the plugin store reports %s as Unavailable",
  async (_label, reply) => {
    const store = pluginProvider(
      pluginProcess(reply).port,
      vault,
      [],
      {},
      outside.home,
    );
    const got = await store.get("cloud/token");
    expect(isUnavailable(got)).toBe(true);
    expect(JSON.stringify(got)).not.toContain("/home/alice");
    expect(isUnavailable(await store.set("cloud/token", CANARY))).toBe(true);
  },
  timeout,
);

test(
  "a plugin that fails to launch reports Unavailable instead of throwing",
  async () => {
    const { port } = pluginProcess();
    const store = pluginProvider(
      {
        ...port,
        run: () =>
          Promise.reject(new Error("spawn /home/alice/My Secrets/plugin")),
      },
      vault,
      [],
      {},
      outside.home,
    );
    const got = await store.get("cloud/token");
    expect(isUnavailable(got)).toBe(true);
    expect(JSON.stringify(got)).not.toContain("/home/alice");
    expect(isUnavailable(await store.delete("cloud/token"))).toBe(true);
    expect(isUnavailable(await store.resolve("op://vault/x"))).toBe(true);
  },
  timeout,
);

test(
  "the plugin environment keeps differently cased names on Windows only",
  () => {
    const source = { Path: "C:\\bin", systemroot: "C:\\Windows" };
    expect(pluginEnvironment(source, "win32")).toEqual({
      PATH: "C:\\bin",
      SystemRoot: "C:\\Windows",
    });
    expect(pluginEnvironment(source, "linux")).toEqual({});
  },
  timeout,
);

test(
  "block secrets resolve through the plugin and never serialize their value",
  async () => {
    const { port, vault: stored } = pluginProcess();
    stored.set("op://vault/stripe", CANARY);
    const resolver = pluginProvider(port, vault, [], {}, outside.home);
    const secret = await resolver.resolve("op://vault/stripe");
    if (isUnavailable(secret)) throw new Error(secret.reason);
    expect(JSON.stringify(secret)).not.toContain(CANARY);
    expect(inspect(secret)).not.toContain(CANARY);
    expect(String(Object.values(secret))).not.toContain(CANARY);
    const childEnv: Record<string, string> = {};
    secret.injectInto(childEnv, "STRIPE_KEY");
    expect(childEnv).toEqual({ STRIPE_KEY: CANARY });
    expect(codeOf(() => secret.injectInto(childEnv, "lower"))).toBe(
      "INPUT_INVALID",
    );
    expect(isUnavailable(await resolver.resolve("op://vault/none"))).toBe(true);
    expect(JSON.stringify(blockSecret("ref", CANARY))).toBe(
      '{"reference":"ref"}',
    );
  },
  timeout,
);

test(
  "selection refuses silently writing plaintext when nothing is configured",
  () => {
    const base = {
      processes: pluginProcess().port,
      files: memoryFiles().files,
      projectRoot: outside.projectRoot,
      home: outside.home,
    };
    for (const environment of [
      {},
      { FORGE_SECRET_PLUGIN: "vault" },
      { FORGE_SECRET_PLUGIN: "[]" },
      { FORGE_SECRET_PLUGIN: '[""]' },
      { FORGE_SECRET_PLUGIN: '["missing-plugin"]', PATH: outside.pathEntry },
      { FORGE_SECRET_PLUGIN: '["vault"]', PATH: "relative/bin" },
      { FORGE_SECRET_PLUGIN: '["vault"]', PATH: outside.projectRoot },
      { FORGE_ENCRYPTION_KEY: "short" },
    ])
      expect(isUnavailable(selectHandleStore({ ...base, environment }))).toBe(
        true,
      );
    expect(
      (
        selectHandleStore({
          ...base,
          environment: { FORGE_ENCRYPTION_KEY: key() },
        }) as ForgeHandleStore
      ).backend,
    ).toBe("encryption-key");
  },
  timeout,
);

test(
  "a synced block manifest cannot select a secret plugin or executable",
  () => {
    const operation = {
      name: "charge",
      description: "Charge a card",
      inputSchema: { type: "object" },
    };
    const manifest = { id: "pay", version: "1.0.0", operations: [operation] };
    expect(validateBlockManifest(manifest)).toBeDefined();
    for (const field of ["secretProvider", "plugin", "exec", "command"]) {
      expect(
        validateBlockManifest({ ...manifest, [field]: ["/bin/sh"] }),
      ).toBeUndefined();
      expect(
        validateBlockManifest({
          ...manifest,
          operations: [{ ...operation, [field]: ["/bin/sh"] }],
        }),
      ).toBeUndefined();
    }
  },
  timeout,
);
