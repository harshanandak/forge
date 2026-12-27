import * as identityFiles from "../../src/adapters/fs/device-identity.ts";
import { foregroundRequired } from "../../src/contract/failure.ts";
import { runHook } from "../../src/surface/hook.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { test, expect, spyOn } from "bun:test";
import {
  existsSync,
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceCall, deviceCommands } from "../../src/assembly/device.ts";
import { createAssembly } from "../../src/assembly/index.ts";
import { directApproval } from "../../src/assembly/approval.ts";
import type { InvocationRequest } from "../../src/generated/types.ts";

function request(op: string, input: unknown): InvocationRequest {
  return {
    schemaVersion: "forge.invocation/1",
    op,
    input,
    requestId: "r-1",
    caller: "human",
    context: {},
  };
}
test("even direct human-shaped requests on MCP and embedded hosts cannot access foreground device commands", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-host-"));
  writeFileSync(
    join(root, "owner.json"),
    JSON.stringify({ unattended: deviceCommands.map((entry) => entry.op) }),
  );
  const host = await createAssembly({ root, deviceRoot: root, project: false });
  try {
    for (const catalog of [host.catalog, host.mcpCatalog]) {
      const names = catalog.list().map((entry) => entry.op);
      for (const { op } of deviceCommands) {
        expect(names).not.toContain(op);
        const payload = { op, input: {} };
        const code =
          catalog === host.mcpCatalog
            ? foregroundRequired.code
            : "UNKNOWN_COMMAND";
        expect(
          await dispatch(catalog, "catalog.call", payload, { caller: "human" }),
        ).toMatchObject({ ok: false, error: { code } });
        for (const caller of ["agent", "human"] as const)
          expect(
            await dispatch(catalog, "catalog.describe", { op }, { caller }),
          ).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
        const hook = await runHook(
          catalog,
          "catalog.call",
          (async function* () {
            yield await Promise.resolve(Buffer.from(JSON.stringify(payload)));
          })(),
        );
        expect(JSON.parse(hook.stdout)).toMatchObject({
          ok: false,
          error: { code },
        });
        expect(await catalog.invoke(request(op, {}))).toMatchObject({
          ok: false,
          error: { code: "ACCESS_DENIED" },
        });
      }
    }
  } finally {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform !== "linux")(
  "a shipped device command needs a local terminal, current grant and fresh proof for every attempt",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "device-test-"));
    const path = join(home, "docs"),
      deviceRoot = join(home, "private");
    mkdirSync(path);
    const content = "synthetic text for the owner";
    writeFileSync(join(path, "sample"), content);
    const receipts: unknown[] = [];
    let attended = false;
    let refuse = false;
    let leave = false;
    let expired = false;
    let replay = false;
    let substituted: InvocationRequest | undefined;
    let last: InvocationRequest | undefined;
    let proof: ReturnType<typeof directApproval> | undefined;
    let attempts = 0;
    let reads = 0;
    let invalidate = 0;
    let prompt = "";
    let onPrompt = () => {};
    const originalRoot = process.env.FORGE_DEVICE_ROOT;
    let override = true;
    const expected = (op: string, file?: string) =>
      "Confirmation proves only that someone or something with a terminal on this account confirmed. " +
      JSON.stringify({
        op: "device." + op,
        folder: path,
        file,
        storage: override ? deviceRoot : undefined,
      });
    const storage = createDeviceFiles(
      { deviceRoot },
      undefined,
      "device-access",
    );
    let fail = "",
      rollback = false;
    function run(op: string, input: unknown = {}, dryRun = false) {
      attempts++;
      return deviceCall(
        { ...request("device." + op, input), dryRun },
        true,
        deviceRoot,
        home,
        (bound, ask) => {
          prompt = ask;
          onPrompt();
          if (refuse) return Promise.resolve(undefined);
          last = bound;
          if (!replay)
            proof = directApproval({
              op: (substituted ?? bound).op,
              input: (substituted ?? bound).input as Record<string, unknown>,
              ask,
              deviceRoot,
              projectRoot: home,
              relay: { id: "local", harness: "cli", pid: 1 },
              method: "attended",
              ...(expired ? { deadline: performance.now() - 1 } : {}),
              state: {
                put(key, value) {
                  receipts.push(value);
                  return {
                    namespace: "test",
                    key,
                    value,
                    revision: 1,
                    updatedAt: new Date().toISOString(),
                    updatedBy: { kind: "human", id: "test" },
                  };
                },
              },
            });
          if (leave) attended = false;
          return Promise.resolve(proof);
        },
        { home, attended: () => attended },
        {
          ...storage,
          read(key) {
            if (key === "folder.json" && ++reads === invalidate)
              return undefined;
            return storage.read(key);
          },
          appendAudit(line) {
            if ((JSON.parse(line) as { kind: string }).kind === fail)
              throw new Error();
            storage.appendAudit?.(line);
          },
          remove(key) {
            if (rollback) throw new Error();
            storage.remove(key);
          },
        },
      );
    }
    try {
      process.env.FORGE_DEVICE_ROOT = deviceRoot;
      expect((await run("choose", { path })).ok).toBe(false);
      expect(readdirSync(join(deviceRoot, "device-access"))).toEqual([
        "refused.txt",
      ]);
      expect(readdirSync(deviceRoot)).not.toContain("device-id");
      attempts--;
      attended = true;
      expect((await run("list")).ok).toBe(false);
      const denied = await run("read", { name: "sample" });
      expect(denied.ok).toBe(false);
      expect(receipts).toHaveLength(0);
      const fake = "ghp_" + "Ab3d".repeat(9);
      expect((await run("choose", { path }, true)).ok).toBe(false);
      expect((await run("choose", { path, extra: 1 })).ok).toBe(false);
      const original = process.env.HOME;
      try {
        for (const value of [
          home,
          join(home, ".forge"),
          join(home, "elsewhere"),
        ]) {
          process.env.HOME = value;
          for (const forbidden of [
            join(home, ".forge/accounts"),
            join(home, fake),
            deviceRoot,
          ])
            expect((await run("choose", { path: forbidden })).ok).toBe(false);
        }
      } finally {
        if (original === undefined) delete process.env.HOME;
        else process.env.HOME = original;
      }
      expect(receipts).toHaveLength(0);
      symlinkSync(path, join(home, ".forge"));
      expect((await run("choose", { path })).ok).toBe(false);
      rmSync(join(home, ".forge"));
      expect(receipts).toHaveLength(0);
      symlinkSync(join(home, "absent"), join(home, ".forge"));
      expect((await run("choose", { path })).ok).toBe(false);
      rmSync(join(home, ".forge"));
      expect(receipts).toHaveLength(0);
      expect(storage.read("folder.json")).toBeUndefined();
      for (const entry of readdirSync(join(deviceRoot, "device-access"), {
        withFileTypes: true,
      })) {
        if (entry.isFile()) {
          const stored = readFileSync(
            join(deviceRoot, "device-access", entry.name),
            "utf8",
          );
          expect(stored).not.toContain(home);
        }
      }
      refuse = true;
      expect((await run("choose", { path })).ok).toBe(false);
      refuse = false;
      leave = true;
      expect((await run("choose", { path })).ok).toBe(false);
      leave = false;
      attended = true;
      expired = true;
      expect((await run("choose", { path })).ok).toBe(false);
      expired = false;
      expect((await run("choose", { path })).ok).toBe(true);
      expect(await run("list")).toMatchObject({
        ok: true,
        result: { files: ["sample"], truncated: false },
      });
      expect(prompt).toBe(expected("list"));
      override = false;
      delete process.env.FORGE_DEVICE_ROOT;
      expect((await run("list")).ok).toBe(true);
      expect(prompt).toBe(expected("list"));
      override = true;
      process.env.FORGE_DEVICE_ROOT = deviceRoot;
      const source = identityFiles.deviceSource;
      const changed = spyOn(identityFiles, "deviceSource").mockImplementation(
        (url) =>
          String(url).includes("/device-session.")
            ? Buffer.concat([source(url), Buffer.from(" ")])
            : source(url),
      );
      try {
        expect((await run("list")).ok).toBe(false);
      } finally {
        changed.mockRestore();
      }
      replay = true;
      expect((await run("list")).ok).toBe(false);
      replay = false;
      substituted = last;
      expect(await run("read", { name: "sample" })).toEqual(denied);
      substituted = undefined;
      expect(await run("read", { name: "sample" })).toMatchObject({
        ok: true,
        result: { text: content },
      });
      replay = true;
      expect(await run("read", { name: "sample" })).toEqual(denied);
      replay = false;
      const earlier = last;
      substituted = earlier;
      writeFileSync(join(path, "other"), content);
      expect(await run("read", { name: "other" })).toEqual(denied);
      substituted = undefined;
      expect((await run("choose", { path })).ok).toBe(true);
      substituted = earlier;
      expect(await run("read", { name: "sample" })).toEqual(denied);
      substituted = undefined;
      const otherFolder = join(home, "second");
      mkdirSync(otherFolder);
      expect((await run("choose", { path: otherFolder })).ok).toBe(true);
      expect(await run("list")).toMatchObject({
        ok: true,
        result: { files: [] },
      });
      expect(await run("read", { name: "sample" })).toEqual(denied);
      expect(storage.read("folder.json")).not.toContain(path);
      expect((await run("choose", { path })).ok).toBe(true);
      expect(prompt).toBe(expected("choose"));
      const cwd = process.cwd();
      const forgeHome = process.env.FORGE_HOME;
      try {
        process.chdir(path);
        for (const value of ["", "  "]) {
          process.env.FORGE_HOME = value;
          expect((await run("list")).ok).toBe(true);
        }
      } finally {
        process.chdir(cwd);
        if (forgeHome === undefined) delete process.env.FORGE_HOME;
        else process.env.FORGE_HOME = forgeHome;
      }
      const current = storage.read("folder.json")!;
      const receiptCount = receipts.length;
      expect(await run("read", { name: fake })).toEqual(denied);
      expect(receipts).toHaveLength(receiptCount);
      for (const op of ["list", "read"]) {
        for (invalidate of [2, 3]) {
          reads = 0;
          expect(
            (await run(op, op === "read" ? { name: "sample" } : {})).ok,
          ).toBe(false);
          expect(reads).toBe(invalidate);
        }
      }
      invalidate = 0;
      expect(current).toMatch(/"blockDigest":"[a-f0-9]{64}"/);

      storage.write(
        "folder.json",
        current.replaceAll(/"expiresAt":\d+/g, '"expiresAt":1'),
      );
      expect(await run("read", { name: "sample" })).toEqual(denied);
      storage.write("folder.json", current);
      expect(await run("read", { name: "missing" })).toEqual(denied);
      writeFileSync(join(path, "bad"), fake);
      writeFileSync(join(path, "large"), "x".repeat(65537));
      symlinkSync(join(path, "sample"), join(path, "link"));
      for (const name of ["bad", "large", "link"])
        expect(await run("read", { name })).toEqual(denied);
      expect(await run("read", { name: "sample", approval: {} })).toEqual(
        denied,
      );
      writeFileSync(join(path, "safe"), "a\x1b\u202eb");
      expect(await run("read", { name: "safe" })).toMatchObject({
        result: { text: "a\\u001b\\u202eb" },
      });
      expect(prompt).toBe(expected("read", "safe"));
      onPrompt = () => storage.write("folder.json", current + " ");
      expect((await run("forget")).ok).toBe(false);
      expect(prompt).toBe(expected("forget"));
      expect(storage.read("folder.json")).toBe(current + " ");
      expect(last?.input).toMatchObject({ record: digest(current) });
      substituted = last;
      onPrompt = () => {};
      expect((await run("forget")).ok).toBe(false);
      substituted = undefined;
      onPrompt = () => {};
      storage.write(
        "folder.json",
        current.replaceAll(/"expiresAt":\d+/g, '"expiresAt":1'),
      );
      expect((await run("forget")).ok).toBe(true);
      expect(prompt).toBe(expected("forget"));
      storage.write("folder.json", "{");
      expect((await run("forget")).ok).toBe(true);
      onPrompt = () => symlinkSync(path, join(home, ".forge"));
      expect((await run("choose", { path })).ok).toBe(false);
      rmSync(join(home, ".forge"));
      onPrompt = () => {};
      expect(await run("read", { name: "sample" })).toEqual(denied);
      const audit = readFileSync(
        join(deviceRoot, "device-access/audit.jsonl"),
        "utf8",
      );
      expect(audit.trim().split("\n")).toHaveLength(attempts * 2);
      const records = audit
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      for (let i = 0; i < records.length; i += 2) {
        expect(records[i]).toMatchObject({
          kind: "attempt",
          count: i === 0 ? 1 : 0,
        });
        expect(typeof records[i]?.id).toBe("string");
        expect(records[i]?.op).toMatch(/^device\./);
        expect(typeof records[i]?.at).toBe("number");
        expect(records[i + 1]).toMatchObject({
          kind: "result",
          id: records[i]?.id,
        });
        expect(records[i + 1]?.outcome).toMatch(/^(allowed|refused)$/);
      }
      expect(audit).not.toContain(path);
      expect(audit).not.toContain(content);
      expect(JSON.stringify(receipts)).not.toContain(content);
      expect((audit + JSON.stringify(receipts)).includes(fake)).toBe(false);
      fail = "attempt";
      expect((await run("choose", { path })).ok).toBe(false);
      expect(storage.read("folder.json")).toBeUndefined();
      fail = "result";
      expect((await run("choose", { path })).ok).toBe(false);
      expect(storage.read("folder.json")).toBeUndefined();
      rollback = true;
      expect(await run("choose", { path })).toMatchObject({
        ok: false,
        error: {
          message: "A folder may still be chosen. Run forge device forget.",
        },
      });
      rollback = false;
      const withheld = await run("list");
      expect(withheld.ok).toBe(false);
      expect(withheld.result).toBeUndefined();
      expect(await run("read", { name: "sample" })).toEqual(denied);
      expect(await run("forget")).toMatchObject({
        ok: true,
        warnings: [{ code: "INTERNAL" }],
      });
      expect(storage.read("folder.json")).toBeUndefined();
    } finally {
      if (originalRoot === undefined) delete process.env.FORGE_DEVICE_ROOT;
      else process.env.FORGE_DEVICE_ROOT = originalRoot;
      rmSync(home, { recursive: true, force: true });
    }
  },
  30000,
);

import { createDeviceFiles } from "../../src/adapters/fs/device-identity.ts";
import { localSeat } from "../../src/adapters/fs/device-session.ts";
import {
  createForgeEngine,
  engineWorkspaceKey,
} from "../../src/assembly/engine.ts";
import { attendedTerminal } from "../../src/assembly/approval.ts";
import { chmodSync, symlinkSync, readdirSync } from "node:fs";
test("foreground flags and dotted operations decline before daemon assembly", async () => {
  const env = { HOME: "/home/test" };
  const key = (extra: Record<string, string>) =>
    engineWorkspaceKey("/project", "/home/test/.forge", { ...env, ...extra });
  expect(key({ FORGE_DEVICE_ROOT: "/home/test/.forge" })).not.toBe(key({}));
  expect(key({ FORGE_DEVICE_ROOT: "  " })).toBe(key({}));
  const engine = createForgeEngine();
  const store = mkdtempSync(join(tmpdir(), "engine-"));
  expect(
    await engine.run({
      argv: ["issue", "create", "--title", "device", "--input", "-"],
      cwd: "/",
      env: {},
    }),
  ).toMatchObject({ reason: "stdin" });
  for (const argv of [
    ["help", "device"],
    ["help", "device", "--json"],
    ["device", "--help"],
    ["device"],
    ["catalog", "describe", "device.read"],
  ])
    expect(
      await engine.run({
        argv,
        cwd: store,
        env: { FORGE_DEVICE_ROOT: "./relative" },
      }),
    ).toMatchObject({
      kind: "decline",
      reason: "foreground",
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(readdirSync(store)).toEqual([]);
  for (const argv of [
    ["--json", "device", "list"],
    ["--text", "device", "list"],
    ["--input", "{}", "device", "choose", "--unknown"],
    ["device.list"],
  ])
    expect(
      await engine.run({
        argv,
        cwd: store,
        env: { FORGE_DEVICE_ROOT: "./relative" },
      }),
    ).toMatchObject({
      kind: "decline",
      reason: "foreground",
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(
    readFileSync(
      join(store, "relative/device-access/refused.txt"),
      "utf8",
    ).slice(0, 10),
  ).toBe("0000000004");
  rmSync(store, { recursive: true });
  await engine.close();
}, 5000);
test("proc stat and command lines require an active local seat and identifiable ancestry", () => {
  const read = (path: string) =>
    path.endsWith("cgroup")
      ? "0::/user.slice/user-33.slice/session-c2.scope\n"
      : path.endsWith("/c2")
        ? "ACTIVE=1\nSTATE=active\nREMOTE=0\nSEAT=seat0\nUID=33"
        : path.endsWith("/stat")
          ? path.includes("/2/")
            ? "2 (a ) b) S 1 3"
            : "1 (init) S 0 1"
          : "terminal";
  expect(localSeat({}, 2, 33, read)).toBe(true);
  expect(
    localSeat({}, 2, 33, (p) =>
      p === "/proc/2/cmdline" ? "forge\0device\0read\0screenplay.txt" : read(p),
    ),
  ).toBe(true);
  expect(localSeat({}, 2, 33, read, () => "/bin/sshd (deleted)")).toBe(false);
  expect(localSeat({}, 2, 33, read, () => "/bin/bash (deleted)")).toBe(true);
  expect(
    localSeat({}, 2, 33, (p) => read(p).replace("0::", "1:name=systemd:")),
  ).toBe(true);
  for (const prefix of ["0::/other", "1:cpu:", "0::/user.slice/user-1.slice"])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("0::", prefix))).toBe(
      false,
    );
  expect(
    localSeat({}, 2, 33, (p) => read(p).replace("user-33", "user-34")),
  ).toBe(false);
  expect(
    localSeat({}, 2, 33, (p) =>
      p.endsWith("/cgroup")
        ? ""
        : p.startsWith("/run/")
          ? read("/c2")
          : read(p),
    ),
  ).toBe(false);
  expect(localSeat({}, 2, 33, read, () => "/usr/bin/sshd")).toBe(false);
  for (const suffix of ["/stat", "/cmdline"])
    expect(
      localSeat({}, 2, 33, (p) => {
        if (p.endsWith(suffix)) throw new Error();
        return read(p);
      }),
    ).toBe(false);
  for (const args of [
    "node\0--max-old-space-size\0" + "4096\0/opt/code-server/main.js",
    "node\0--env-file\0.env\0/opt/code-server/main.js",
    "bun\0run\0/opt/code-server/main.js",
    "java\0-cp\0jetbrains",
    "local\0/usr/bin/sshd",
    "node\0--no-warnings\0/opt/code-server/main.js",
    "python3\0-I\0-m\0webterm",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("terminal", args))).toBe(
      false,
    );
  expect(
    localSeat({}, 2, 33, (p) => read(p).replace("terminal", "bash\0screen")),
  ).toBe(false);
  const exe = (path: string) => {
    if (path.includes("/1/"))
      throw Object.assign(new Error(), { code: "EACCES" });
    return "/bin/bash";
  };
  const foreign = (p: string) =>
    p.endsWith("/status") ? "Uid:\t0\t0\t0\t0" : read(p);
  expect(localSeat({}, 2, 33, foreign, exe)).toBe(true);
  expect(
    localSeat({}, 2, 33, (p) => foreign(p).replace("Uid:\t0", "Uid:\t42"), exe),
  ).toBe(false);
  expect(
    localSeat({}, 2, 33, (p) => foreign(p).replace("init", "sshd"), exe),
  ).toBe(false);
  expect(
    localSeat({}, 2, 33, (p) => foreign(p).replace("Uid:\t0", "Uid:\t33"), exe),
  ).toBe(false);
  for (const name of [
    "sshd",
    "tmux: server",
    "SCREEN",
    "Xvnc",
    "xrdp",
    "ttyd",
    "/tmp/.vscode-server",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace("a ) b", name))).toBe(
      false,
    );
  for (const key of [
    "TMUX",
    "STY",
    "SSH_CLIENT",
    "XRDP_SESSION",
    "VNCSESSION",
    "VSCODE_IPC_HOOK_CLI",
  ])
    expect(localSeat({ [key]: "1" }, 2, 33, read)).toBe(false);
  for (const item of [
    "REMOTE=0",
    "SEAT=seat0",
    "ACTIVE=1",
    "STATE=active",
    "session-c2.scope",
    "UID=33",
  ])
    expect(localSeat({}, 2, 33, (p) => read(p).replace(item, ""))).toBe(false);
  expect(attendedTerminal({ CODEX_THREAD_ID: "test" }, true, true)).toBe(false);
  expect(attendedTerminal({}, false, true)).toBe(false);
  expect(attendedTerminal({}, true, false)).toBe(false);
}, 5000);
test("1000 indirect refusals occupy one fixed record without approvals and drain on direct refusal", async () => {
  const home = mkdtempSync(join(tmpdir(), "device-count-"));
  try {
    let prompts = 0;
    let present = false;
    const call = (direct: boolean) =>
      deviceCall(
        request("device.read", {}),
        direct,
        home,
        home,
        () => {
          prompts++;
          return Promise.resolve(undefined);
        },
        { home, platform: "linux", attended: () => present },
      );
    for (let i = 0; i < 1000; i++) expect((await call(false)).ok).toBe(false);
    const dir = join(home, "device-access");
    expect(readdirSync(dir)).toEqual(["refused.txt"]);
    expect(readFileSync(join(dir, "refused.txt"))).toHaveLength(24);
    await call(true);
    expect(readdirSync(dir)).toEqual(["refused.txt"]);
    present = true;
    await call(true);
    await call(true);
    const lines = readFileSync(join(dir, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { count?: number });
    expect(lines.map((line) => line.count)).toEqual([
      1001,
      undefined,
      0,
      undefined,
    ]);
    expect(prompts).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
test.skipIf(process.platform !== "linux")(
  "private audit rejects open modes and links and preserves cloud and account rules",
  () => {
    const home = mkdtempSync(join(tmpdir(), "device-storage-"));
    try {
      const files = createDeviceFiles(
        { deviceRoot: home },
        undefined,
        "device-access",
      );
      expect(() =>
        createDeviceFiles(home, undefined, "cloud").appendAudit?.("{}"),
      ).toThrow();
      createDeviceFiles(home).appendAudit?.("{}");
      const parentOwner = spyOn(process, "getuid").mockReturnValue(
        process.getuid!() + 1,
      );
      try {
        expect(() => files.read("folder.json")).toThrow();
      } finally {
        parentOwner.mockRestore();
      }
      mkdirSync(join(home, "device-access"), { mode: 0o700 });
      writeFileSync(join(home, "device-access/audit.jsonl.new"), "interrupted");
      chmodSync(home, 0o777);
      expect(() => files.appendAudit?.("{}")).toThrow();
      chmodSync(home, 0o700);
      files.appendAudit?.("{}");
      const directory = join(home, "device-access");
      chmodSync(directory, 0o755);
      expect(() => files.appendAudit?.("{}")).toThrow();
      chmodSync(directory, 0o700);
      const uid = process.getuid!();
      const mocked = spyOn(process, "getuid").mockReturnValue(uid + 1);
      try {
        expect(() => files.appendAudit?.("{}")).toThrow();
      } finally {
        mocked.mockRestore();
      }
      for (const path of [
        join(home, "device-access/audit.jsonl"),
        join(home, "device-access"),
      ]) {
        chmodSync(path, 0o777);
        expect(() => files.appendAudit?.("{}")).toThrow();
        rmSync(path, { recursive: true });
        symlinkSync(home, path);
        expect(() => files.appendAudit?.("{}")).toThrow();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  5000,
);

import * as deviceAccess from "../../src/assembly/device.ts";
test("account lookup ignores changed HOME unless device storage is explicitly moved", () => {
  const temp = mkdtempSync(join(tmpdir(), "account-"));
  const old = process.env.HOME;
  try {
    process.env.HOME = join(temp, "alternate");
    const lookup = () => ({ homedir: temp });
    for (const value of ["", "  "])
      expect(
        deviceAccess.accessRoot({ FORGE_DEVICE_ROOT: value }, lookup),
      ).toBe(join(temp, ".forge"));
    expect(deviceAccess.accessRoot({}, lookup)).toBe(join(temp, ".forge"));
    expect(
      deviceAccess.accessRoot(
        { FORGE_DEVICE_ROOT: join(temp, "override") },
        lookup,
      ),
    ).toBe(join(temp, "override"));
  } finally {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    rmSync(temp, { recursive: true });
  }
}, 5000);

import { createMcpHandlers } from "../../src/surface/mcp.ts";
test("hidden explicit device calls count once while discovery stays silent", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-count-"));
  const host = await createAssembly({ root, deviceRoot: root, project: false });
  try {
    const handlers = createMcpHandlers(host.mcpCatalog);
    const counter = join(root, "device-access/refused.txt");
    handlers.listTools();
    await dispatch(
      host.catalog,
      "catalog.describe",
      { op: "device.read" },
      { caller: "human" },
    );
    await dispatch(
      host.catalog,
      "catalog.search",
      { query: "device" },
      { caller: "human" },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readdirSync(root)).not.toContain("device-access");
    await handlers.callTool("device_read", {});
    await handlers.callTool("catalog_call", { op: "device.list" });
    await dispatch(
      host.catalog,
      "catalog.call",
      { op: "device.read" },
      { caller: "human" },
    );
    await runHook(
      host.catalog,
      "device.list",
      (async function* () {
        yield await Promise.resolve(Buffer.from("{}"));
      })(),
    );
    await dispatch(host.catalog, "device.unknown", {}, { caller: "agent" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readFileSync(counter, "utf8").slice(0, 10)).toBe("0000000005");
  } finally {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test.skipIf(process.platform !== "linux")(
  "daemon decline and unattended foreground each count once even for invalid or oversized input",
  async () => {
    const engine = createForgeEngine();
    const root = mkdtempSync(join(tmpdir(), "device-cli-"));
    try {
      for (const argv of [
        ["--input", "{}", "device", "choose", "--unknown"],
        ["--json", "device", "list"],
        ["device.list"],
        ["--input", "-", "device", "read"],
      ]) {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          FORGE_DAEMON: "existing",
        };
        for (const key of [
          "HOME",
          "USERPROFILE",
          "FORGE_HOME",
          "FORGE_DEVICE_ROOT",
          "XDG_CONFIG_HOME",
        ])
          env[key] = mkdtempSync(join(root, "temp-"));
        const store = env.FORGE_DEVICE_ROOT!;
        expect(
          await engine.run({
            argv,
            cwd: root,
            env: { FORGE_DEVICE_ROOT: store },
          }),
        ).toMatchObject({ kind: "decline", reason: "foreground" });
        await new Promise<void>((resolve) => setImmediate(resolve));
        const counter = join(store, "device-access/refused.txt");
        expect(readFileSync(counter, "utf8").slice(0, 10)).toBe("0000000001");
        const child = spawnSync(
          "node",
          [
            fileURLToPath(new URL("../../bin/forge.ts", import.meta.url)),
            ...argv,
          ],
          {
            cwd: root,
            env,
            input: argv.includes("-") ? "x".repeat(1048577) : "",
          },
        );
        expect(child.status).toBe(argv.includes("--unknown") ? 6 : 1);
        expect(readdirSync(join(store, "device-access"))).toEqual([
          "refused.txt",
        ]);
        expect(readFileSync(counter, "utf8").slice(0, 10)).toBe("0000000002");
        expect(readdirSync(store)).not.toContain("device-id");
      }
    } finally {
      await engine.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
test("agent callers and background humans cannot reach a prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-callers-"));
  try {
    for (const caller of ["agent", "human"] as const) {
      const result = await deviceCall(
        { ...request("device.forget", {}), caller },
        caller === "agent",
        root,
        root,
        () => Promise.resolve(undefined),
        { home: root, attended: () => true },
      );
      expect(result.ok).toBe(false);
    }
    expect(readdirSync(join(root, "device-access"))).toEqual(["refused.txt"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("Mac and Windows explain Linux-only access before prompting", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-platform-"));
  try {
    for (const platform of ["darwin", "win32"] as const) {
      let checked = false;
      const result = await deviceCall(
        request("device.forget", {}),
        true,
        root,
        root,
        () => Promise.resolve(undefined),
        {
          home: root,
          platform,
          attended: () => {
            checked = true;
            return true;
          },
        },
      );
      expect(result).toMatchObject({
        ok: false,
        error: { message: "Device access works only on Linux." },
      });
      expect(checked).toBe(false);
      expect(readdirSync(join(root, "device-access"))).toEqual(["refused.txt"]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);

test("failed account lookup cannot change a hidden tool refusal", async () => {
  const root = mkdtempSync(join(tmpdir(), "device-count-"));
  const host = await createAssembly({
    root,
    deviceRoot: root,
    project: false,
    accessStorage() {
      throw new Error("account unavailable");
    },
  });
  try {
    expect(
      await createMcpHandlers(host.mcpCatalog).callTool("device_read", {}),
    ).toBeUndefined();
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

import { confirmDevice } from "../../src/assembly/index.ts";
import { consumeOwnerApproval } from "../../src/assembly/approval.ts";
import { digest } from "../../src/core/trust/index.ts";

test("device confirmation stores a single exact expiring proof in access storage", async () => {
  const root = mkdtempSync(join(tmpdir(), "confirmation-"));
  const storage = join(root, "private");
  mkdirSync(storage, { mode: 0o700 });
  const input = { name: "sample" };
  const bound = request("device.read", input);
  const context = { actor: { kind: "human" as const, id: "local-cli" } };
  let limit = 0;
  const confirm = (accept = true) =>
    confirmDevice(
      { ...bound, context },
      "read sample",
      storage,
      root,
      undefined,
      (ask, code, deadline) => {
        expect(ask).toBe("read sample");
        limit = deadline;
        return Promise.resolve(accept ? code : "wrong");
      },
    );
  try {
    expect(await confirm(false)).toBeUndefined();
    const proof = await confirm();
    expect(readdirSync(storage)).toContain("trust.sqlite");
    expect(consumeOwnerApproval(proof!, bound.op, { name: "other" })).toBe(
      false,
    );
    expect(consumeOwnerApproval(proof!, bound.op, input)).toBe(true);
    expect(consumeOwnerApproval(proof!, bound.op, input)).toBe(false);
    const expired = await confirm();
    const clock = spyOn(performance, "now").mockReturnValue(limit);
    try {
      expect(consumeOwnerApproval(expired!, bound.op, input)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

import { deviceCommand } from "../../src/assembly/device-command.ts";
import { localCall } from "../../src/assembly/index.ts";
test("only a CLI-marked request prompts once and stores approval outside changed HOME without contacting the daemon", () => {
  for (const argv of [
    ["device.forget"],
    ["--json", "device", "forget"],
    ["device", "forget"],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "foreground-"));
    try {
      const home = join(root, "home"),
        store = join(root, "store");
      mkdirSync(home);
      const child = spawnSync(
        "node",
        [
          "--import",
          new URL("./device-cli-fixture.mjs", import.meta.url).href,
          fileURLToPath(new URL("../../bin/forge.ts", import.meta.url)),
          ...argv,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            FORGE_DEVICE_ROOT: join(home, ".forge"),
            FORGE_DAEMON: "existing",
          },
        },
      );
      expect(child.stderr.match(/Confirmation: type/g)).toHaveLength(1);
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual([false, true, false]);
      expect(readdirSync(store)).toContain("trust.sqlite");
      expect(readdirSync(home, { recursive: true })).not.toContain(
        ".forge/trust.sqlite",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 30000);
test("telemetry skips device failures and records ordinary failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "telemetry-"));
  const host = await createAssembly({ root, deviceRoot: root, project: false });
  const capture = spyOn(host.reportCapture, "capture").mockImplementation(
    () => {},
  );
  try {
    const report = localCall(host).onReportFailure!;
    for (const op of ["device.read", "issue.create"])
      report({ op, kind: "bug", code: "INTERNAL", message: "fixture" });
    expect(capture.mock.calls.map(([failure]) => failure.op)).toEqual([
      "issue.create",
    ]);
  } finally {
    capture.mockRestore();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);
function cliHost() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "device-list-")));
  const store = join(root, "store");
  const home = join(root, "home");
  mkdirSync(home);
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    HOME: home,
    USERPROFILE: home,
    FORGE_DEVICE_ROOT: store,
    FORGE_DAEMON: "0",
  };
  return {
    root,
    store,
    env,
    cli(argv: readonly string[], input = "") {
      const child = spawnSync(
        "node",
        [
          fileURLToPath(new URL("../../bin/forge.ts", import.meta.url)),
          ...argv,
        ],
        { cwd: root, env, input, encoding: "utf8", timeout: 20_000 },
      );
      expect(child.error).toBeUndefined();
      return child;
    },
  };
}

test("only a command line that names the device noun is a device command", () => {
  const none = (...argv: string[]) =>
    expect(deviceCommand(argv), argv.join(" ")).toBeUndefined();
  const some = (runs: boolean, op: string, ...argv: string[]) =>
    expect(deviceCommand(argv), argv.join(" ")).toEqual({ op, runs });
  some(true, "device.read", "device", "read", "name");
  some(true, "device.read", "device.read", "name");
  some(true, "device.choose", "--input", "{}", "--json", "device", "choose");
  some(false, "device.", "device");
  some(false, "device.", "help", "device");
  some(false, "device.read", "help", "device", "read");
  some(false, "device.", "device", "--help");
  some(false, "device.read", "device.read", "-h");
  some(false, "device.read", "catalog", "describe", "device.read");
  some(false, "device.read", "--json", "catalog.describe", "device.read");
  none();
  none("--help");
  none("help");
  none("catalog", "list");
  none("catalog", "list", "--full");
  none("catalog", "search", "device");
  none("catalog", "call", "device.read");
  none("help", "catalog", "describe", "device.read");
  none("issue", "create", "device");
  none("issue", "create", "--input", "device");
  none("devices", "list");
  none("--hook", "device.list");
  none("--hook", "catalog.describe", "device.read");
  none("--mcp", "device");
}, 5000);

test("help and catalog lists are the same with and without the background process and leave out device commands", async () => {
  const { root, env, cli } = cliHost();
  const engine = createForgeEngine();
  try {
    for (const argv of [
      ["--help"],
      ["-h"],
      ["help"],
      ["--help", "--json"],
      ["catalog", "list"],
      ["catalog", "list", "--full"],
      ["catalog", "search", "device"],
    ]) {
      const direct = cli(argv);
      expect(direct.status).toBe(0);
      expect(await engine.run({ argv, cwd: root, env })).toEqual({
        v: 1,
        kind: "done",
        exitCode: 0,
        stdout: direct.stdout,
      });
      expect(direct.stdout).not.toMatch(/device\.(choose|forget|list|read)/);
      expect(direct.stdout).not.toMatch(/^ {2}device\s/m);
    }
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

test("a person finds the device commands by naming them and that alone stores nothing", () => {
  const { root, store, cli } = cliHost();
  try {
    for (const argv of [
      ["help", "device"],
      ["device", "--help"],
    ]) {
      const help = cli(argv);
      expect(help.status).toBe(0);
      expect(digest(help.stdout)).toBe(
        "sha256:488ec1a296a8e627ae3deda94b9a30c73c9a4c43fc9c5aac468796ca3aa58e24",
      );
    }
    for (const { op } of deviceCommands) {
      const described = cli(["catalog", "describe", op]);
      expect(described.status).toBe(0);
      expect(JSON.parse(described.stdout)).toMatchObject({ result: { op } });
    }
    expect(existsSync(join(store, "device-access"))).toBe(false);
    expect(existsSync(join(store, "device-id"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

test("a hook process cannot list, describe or run device commands", () => {
  const { root, store, cli } = cliHost();
  try {
    expect(cli(["--hook", "catalog.list"], "{}").stdout).not.toContain(
      "device.",
    );
    for (const [op, input] of [
      ["catalog.describe", { op: "device.read" }],
      ["catalog.call", { op: "device.list", input: {} }],
      ["device.list", {}],
    ] as const) {
      const hook = cli(["--hook", op], JSON.stringify(input));
      expect(JSON.parse(hook.stdout)).toMatchObject({
        ok: false,
        error: { code: "UNKNOWN_COMMAND" },
      });
    }
    expect(readdirSync(join(store, "device-access"))).toEqual(["refused.txt"]);
    expect(readdirSync(store)).not.toContain("device-id");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

test("an agent caller cannot list, describe or run commands a person can see", async () => {
  const invoked: string[] = [];
  const catalog = {
    list: () => deviceCommands,
    invoke(call: InvocationRequest) {
      invoked.push(call.op);
      return Promise.reject(new Error("invoked"));
    },
  };
  const agent = { caller: "agent", foreground: true } as const;
  const listed = await dispatch(catalog, "catalog.list", {}, agent);
  expect(JSON.stringify(listed)).not.toContain("device.");
  for (const { op } of deviceCommands)
    for (const result of [
      await dispatch(catalog, "catalog.describe", { op }, agent),
      await dispatch(catalog, "catalog.call", { op, input: {} }, agent),
      await dispatch(catalog, op, {}, agent),
    ])
      expect(result.ok).toBe(false);
  expect(invoked).toEqual([]);
}, 5000);

test("the background process refuses a wrapped device call and counts it under the caller's relative folder", async () => {
  const { root, env } = cliHost();
  const engine = createForgeEngine();
  try {
    const wrapped = await engine.run({
      argv: ["catalog.call", "--input", '{"op":"device.read","input":{}}'],
      cwd: root,
      env: { ...env, FORGE_DEVICE_ROOT: "relative" },
    });
    expect(wrapped).toMatchObject({ kind: "done" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const folder = join(root, "relative");
    expect(readdirSync(join(folder, "device-access"))).toEqual(["refused.txt"]);
    expect(
      readFileSync(join(folder, "device-access/refused.txt"), "utf8"),
    ).toStartWith("0000000001 ");
    expect(readdirSync(folder)).not.toContain("device-id");
  } finally {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("direct and queued refusals survive a briefly held lock", async () => {
  const root = mkdtempSync(join(tmpdir(), "locked-"));
  const files = createDeviceFiles(
    { deviceRoot: root },
    undefined,
    "device-access",
  );
  const lock = files.lock();
  try {
    deviceAccess.countRefusal(root, "device.read");
    await deviceCall(
      request("device.list", {}),
      true,
      root,
      root,
      () => Promise.resolve(undefined),
      { home: root, attended: () => false },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    lock.release();
  }
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(files.read("refused.txt")?.slice(0, 10)).toBe("0000000002");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 5000);
