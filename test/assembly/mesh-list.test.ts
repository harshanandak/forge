import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import trustSchema from "../../src/blocks/mesh/schemas/trust-input.json" with { type: "json" };
import {
  enableTools,
  foreground,
  listenLimits,
} from "../../src/assembly/mesh-commands.ts";
import { askTools, toolsPrefix } from "../../src/assembly/mesh-tool-request.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";
import { checkCall, validateRules } from "../../src/assembly/tool-guard.ts";
import starter from "../../templates/mesh-guard-git.json" with { type: "json" };
import { expect, spyOn, test } from "bun:test";
import * as io from "../../src/adapters/fs/durable-io.ts";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  folderEntryKind,
  folderPage,
} from "../../src/adapters/fs/durable-io.ts";
import * as meshConfig from "../../src/assembly/mesh-config.ts";
import {
  readMeshTools,
  checkToolServer,
  disableMeshTools,
  writeMeshTools,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { answerTools } from "../../src/assembly/mesh-tools.ts";
import * as toolServer from "../../src/assembly/tool-server.ts";
import { invalidMeshConfig } from "../../src/contract/mesh-config.ts";
import {
  answerList,
  gatherList,
  meshPath,
} from "../../src/assembly/mesh-list.ts";
import { devices } from "./mesh-devices.ts";
import { renderSkills } from "../../src/surface/skills.ts";
import { candidate } from "../surface/fixtures/catalog.ts";
import manifest from "../../src/blocks/mesh/forge.block.json" with { type: "json" };
import { selectMcpTools, type McpCandidate } from "../../src/contract/mcp.ts";

test("a permission error survives the listing exchange", async () => {
  const fleet = devices();
  try {
    const { root } = fleet.device("desk");
    writeMeshNodeConfig(root, { v: 1, files: true });
    const handle = answerList(root, () => {
      throw Object.assign(new Error(), { code: "EACCES" });
    });
    const peer = {
      nodeId: "laptop",
      role: "worker" as const,
      publicKey: generateKeyPairSync("ed25519").publicKey,
    };
    const result = await gatherList(
      { exchange: async (request, signal) => handle(request, peer, signal) },
      new AbortController().signal,
      "~",
    );
    expect(result).toEqual({ error: "Permission denied on that device." });
    const revoke = answerList(root, () => {
      writeMeshNodeConfig(root, { v: 1, files: false });
      return Promise.resolve({
        entries: [{ name: "private", kind: "file" as const }],
      });
    });
    expect(
      await gatherList(
        { exchange: async (request, signal) => revoke(request, peer, signal) },
        new AbortController().signal,
        "~",
      ),
    ).toEqual({ error: "File listing is turned off on that device." });
  } finally {
    fleet.remove();
  }
}, 15000);

test("mesh reads are CLI only and attended commands stay human only", () => {
  const entries = Object.entries(manifest.operations).map(([op, d]) => ({
    ...candidate(op, d as McpCandidate["declaration"]),
    builtin: true,
    blockId: manifest.id,
  }));
  const previous = entries.filter(
    (entry) => !/^mesh\.(tools|guard)-/.test(entry.op),
  );
  expect(entries.length - previous.length).toBe(7);
  expect(JSON.stringify(selectMcpTools(entries))).toBe(
    JSON.stringify(selectMcpTools(previous)),
  );
  const text = renderSkills(entries)[0]!.text;
  const long = renderSkills(
    entries.filter((c) => c.op === "mesh.list"),
    "x".repeat(60),
  );
  expect(long.map((file) => file.text).join("")).not.toContain(
    "- MCP: `catalog_call`",
  );
  const [cli, human] = text.split("## Human only");
  expect(cli).toContain("`mesh.list`");
  expect(cli).toContain("CLI only");
  expect(cli).toContain("mesh.guard-check");
  expect(cli).toContain("mesh.tools-call");
  expect(cli).toContain("mesh.tools-list");
  expect(human).toContain("mesh.guard-set");
  expect(human).toContain("mesh.files");
  expect(human).toContain("mesh.trust");
  expect(human).not.toContain("mesh.list`");
}, 5000);

test.if(process.platform !== "win32" && process.getuid?.() !== 0)(
  "one entry that cannot be read does not hide the rest of the folder",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "forge-list-"));
    try {
      writeFileSync(join(folder, "a"), "abc");
      expect((await folderPage(folder, "", 10)).entries).toEqual([
        {
          name: "a",
          kind: "file",
          size: 3,
          modifiedMs: expect.any(Number) as number,
        },
      ]);
      chmodSync(folder, 0o400);
      expect(await folderPage(folder, "", 10)).toEqual({
        entries: [{ name: "a", kind: "file" }],
      });
    } finally {
      chmodSync(folder, 0o700);
      rmSync(folder, { recursive: true, force: true });
    }
  },
  5000,
);

test("repeated separators after tilde stay relative to home", () => {
  expect(meshPath("~//etc")).toBe(join(homedir(), "etc"));
}, 5000);

test("lstat supplies an unknown directory entry kind", () => {
  const unknown = {
    isFile: () => false,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };
  const file = { ...unknown, isFile: () => true };
  expect(folderEntryKind(unknown, file)).toBe("file");
  expect(folderEntryKind(file)).toBe("file");
}, 5000);

test.if(process.platform === "linux")(
  "invalid bytes stay distinct across pages alongside a literal escape",
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "forge-list-"));
    const paths = [128, 129].map((byte) =>
      Buffer.concat([Buffer.from(join(folder, "file-")), Buffer.from([byte])]),
    );
    try {
      for (const path of paths) writeFileSync(path, "odd");
      writeFileSync(join(folder, "file-\\x80"), "real");
      const first = await folderPage(folder, "", 2);
      expect(first.cursor).toBe(
        "file-\\x80 [invalid UTF-8 / Forge cannot open]",
      );
      const next = await folderPage(folder, first.cursor!, 2);
      expect([...first.entries, ...next.entries]).toEqual([
        {
          name: "file-\\x80",
          kind: "file",
          size: 4,
          modifiedMs: expect.any(Number) as number,
        },
        { name: first.cursor!, kind: "other" },
        {
          name: "file-\\x81 [invalid UTF-8 / Forge cannot open]",
          kind: "other",
        },
      ]);
      expect(next.cursor).toBeUndefined();
    } finally {
      for (const path of paths) rmSync(path, { force: true });
      rmSync(folder, { recursive: true, force: true });
    }
  },
  5000,
);

const server = { name: "desk", program: process.execPath, args: [] };
test("mesh trust names only enabled settings and tool access", async () => {
  const fleet = devices();
  try {
    const { root } = fleet.device("desk");
    await meshIdentity(root).acquire();
    const key = generateKeyPairSync("ed25519")
      .publicKey.export({ type: "spki", format: "der" })
      .toString("base64");
    const op = "mesh.trust";
    for (const settings of [false, true]) {
      writeMeshNodeConfig(root, {
        v: 1,
        nodeId: "desk",
        role: "hub",
        peers: [],
        ...(settings && { settings: root }),
      });
      for (const tools of [false, true]) {
        writeMeshTools(root, server, tools);
        let question = "";
        await expect(
          foreground.get(op)!(
            {
              schemaVersion: "forge.invocation/1",
              requestId: "trust",
              op,
              input: { name: "laptop", role: "worker", key },
              caller: "human",
              context: {
                actor: { kind: "human", id: "owner" },
                device: { id: root },
              },
            },
            { ...candidate(op), inputSchema: trustSchema },
            {
              root,
              stateRoot: root,
              manifestRoot: root,
              deviceRoot: root,
              attendedApproval: (ask, display) => {
                question = display ?? ask;
                return Promise.resolve(undefined);
              },
            },
          ),
        ).rejects.toThrow(/Only a person/);
        expect(
          question.includes("fetch committed settings and their history"),
        ).toBe(settings);
        expect(question.includes("use shared tools")).toBe(tools);
      }
    }
  } finally {
    fleet.remove();
  }
}, 10000);
test("sensitive flag values are refused without disclosure", () => {
  for (const name of [
    "password",
    "passwd",
    "secret",
    "token",
    "api-key",
    "apikey",
    "access-token",
  ]) {
    for (const args of [[`--${name}`, "plum"], [`--${name}=plum`]]) {
      expect(() => checkToolServer({ ...server, args })).toThrow(
        /^INPUT_INVALID: Secrets do not belong in tool arguments\.$/,
      );
    }
  }
  checkToolServer({ ...server, args: ["--color", "plum"] });
  for (const arg of ["MY_TOKEN=plum", "API_KEY=plum"])
    expect(() => checkToolServer({ ...server, args: [arg] })).toThrow(
      /^INPUT_INVALID: Secrets do not belong in tool arguments\.$/,
    );
}, 5000);

for (const kind of ["hard link", "folder"])
  test(`tools refuse a ${kind} and off removes only a file entry`, () => {
    const fleet = devices();
    try {
      const { root } = fleet.device("desk");
      const file = join(root, "mesh-tools.json");
      const other = join(root, "other");
      writeMeshTools(root, server, true);
      if (kind === "folder") {
        rmSync(file);
        mkdirSync(file);
      } else linkSync(file, other);
      expect(readMeshTools(root)).toBeUndefined();
      expect(() => readMeshTools(root, true)).toThrow(/mesh-tools.json/);
      if (kind === "folder") {
        expect(() => disableMeshTools(root)).toThrow();
        expect(existsSync(file)).toBe(true);
      } else {
        expect(disableMeshTools(root)).toBe("removed");
        expect(existsSync(other)).toBe(true);
        rmSync(other);
        expect(existsSync(file)).toBe(false);
      }
    } finally {
      fleet.remove();
    }
  }, 15000);

test("a transient read error cannot restore access after off", () => {
  const fleet = devices();
  try {
    const { root } = fleet.device("desk");
    writeMeshTools(root, server, true);
    const read = spyOn(io, "readPrivateText").mockImplementationOnce(() => {
      throw Object.assign(new Error(), { code: "EACCES" });
    });
    try {
      expect(disableMeshTools(root)).toBe("removed");
    } finally {
      read.mockRestore();
    }
    expect(readMeshTools(root)).toBeUndefined();
  } finally {
    fleet.remove();
  }
}, 15000);

test("tool settings record the supplied clock and fail closed on damage", () => {
  const fleet = devices();
  try {
    const { root } = fleet.device("desk");
    expect(disableMeshTools(root)).toBeUndefined();
    writeMeshTools(root, server, true, () => 0);
    expect(readMeshTools(root)).toEqual({
      ...server,
      enabled: true,
      since: "1970-01-01T00:00:00.000Z",
    });
    writeFileSync(
      join(root, "mesh-tools.json"),
      JSON.stringify({ ...server, enabled: true, since: "invalid" }),
    );
    expect(readMeshTools(root)).toBeUndefined();
    expect(disableMeshTools(root)).toBe("removed");
    expect(existsSync(join(root, "mesh-tools.json"))).toBe(false);
  } finally {
    fleet.remove();
  }
}, 5000);

test("the Git starter requests approval only when loaded", () => {
  const rules = validateRules(starter);
  const callFor = (command: string) => ({
    server: "desktop-commander",
    tool: "start_process",
    arguments: { shell: "bash", command },
    homeDir: "/home/owner",
    forgeDir: "/home/owner/.forge",
    platform: "linux",
  });
  for (const command of [
    "git push --force",
    "git push -f",
    "git push --force-with-lease",
    "git push --force-with-lease=refs/heads/main",
    "git push --force-with-lease=refs/heads/main:0123",
    'bash -c "git push --force-with-lease=refs/heads/main"',
    "git commit --no-verify",
    "git push --no-verify",
  ]) {
    const call = callFor(command);
    expect(checkCall(call).result).toBe("run");
    expect(checkCall(call, rules).result).toBe("require_approval");
  }
  for (const command of [
    "git push --force-if-includes",
    "git push origin +HEAD:main",
  ])
    expect(checkCall(callFor(command), rules).result).toBe("run");
}, 5000);

test("tool request sizes include the prefix and lost results are never retried", async () => {
  let calls = 0;
  let id = "";
  const connection: DeviceConnection = async (_, _signal, use) =>
    use({
      exchange(request) {
        calls++;
        const body = JSON.parse(
          Buffer.from(request).subarray(toolsPrefix.length).toString(),
        ) as { id: string };
        id = body.id;
        return Promise.reject(new Error("lost"));
      },
    });
  const ask = (tool: string, value: string) =>
    askTools(connection, "desk", tool, { value }, new AbortController().signal);
  await expect(ask("bad\n", "")).rejects.toThrow("control");
  await expect(ask("count", "\u00e9".repeat(131071))).rejects.toThrow(
    "256 KiB",
  );
  expect(calls).toBe(0);
  const error = await ask("count", "").catch((cause: unknown) => cause);
  expect(error).toMatchObject({
    error: {
      retry: "never",
      observed: { id },
      message: expect.stringContaining("result unknown") as string,
    },
  });
  expect(id).toHaveLength(36);
  expect(calls).toBe(1);
  expect(listenLimits.requests?.[toolsPrefix]).toEqual({
    bytes: 262144,
    exchangeMs: 60000,
  });
  expect(listenLimits.exchangeMs).toBe(30000);
}, 5000);
test("tool request depth and node limits are refused before sending", async () => {
  let calls = 0;
  const connection: DeviceConnection = async (_, _signal, use) => {
    calls++;
    return use({
      exchange: () => Promise.reject(new Error("should not send")),
    });
  };
  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 64; i++) deep = { next: deep };
  await expect(
    askTools(connection, "desk", "count", deep, new AbortController().signal),
  ).rejects.toMatchObject({
    error: {
      code: "LIMIT_EXCEEDED",
      message: expect.stringContaining("maxDepth") as string,
    },
  });
  await expect(
    askTools(
      connection,
      "desk",
      "count",
      { data: Array(100000).fill(0) },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    error: {
      code: "LIMIT_EXCEEDED",
      message: expect.stringContaining("maxNodes") as string,
    },
  });
  expect(calls).toBe(0);
}, 5000);
test("owner cancellation preserves the invocation id and never retries", async () => {
  const stop = new AbortController();
  const connection: DeviceConnection = async (_, _signal, use) =>
    use({
      exchange() {
        stop.abort();
        return Promise.reject(new Error("ended"));
      },
    });
  const error = await askTools(
    connection,
    "desk",
    "count",
    {},
    stop.signal,
  ).catch((cause: unknown) => cause);
  expect(error).toMatchObject({
    error: {
      code: "INVOCATION_CANCELLED",
      retry: "never",
      observed: { id: expect.any(String) as string },
    },
  });
}, 5000);

test("settings failures preserve the operating system cause after publication", () => {
  const fleet = devices();
  const { root } = fleet.device("desk");
  const write = io.writePrivateTextAtomic;
  const cause = Object.assign(new Error("sync failed"), { code: "EIO" });
  const spy = spyOn(io, "writePrivateTextAtomic").mockImplementationOnce(
    (...args) => {
      write(...args);
      throw cause;
    },
  );
  try {
    let failure: unknown;
    try {
      writeMeshTools(root, server, true);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      cause,
      message: expect.stringContaining("EIO") as string,
    });
    expect(readMeshTools(root)?.enabled).toBe(true);
    spy.mockImplementationOnce(() => {
      throw cause;
    });
    expect(() => enableTools(root, server)).toThrow(/access may be on.*EIO/);
  } finally {
    spy.mockRestore();
    fleet.remove();
  }
}, 15000);

test("damaged mesh-node.json refuses tool calls without paths or starting a program", async () => {
  const fleet = devices();
  const { root } = fleet.device("desk");
  const { publicKey } = generateKeyPairSync("ed25519");
  const peer = { nodeId: "caller", role: "worker" as const, publicKey };
  const entry = {
    nodeId: "caller",
    role: "worker",
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }),
  };
  let starts = 0;
  const openSpy = spyOn(toolServer, "open").mockImplementation(() => {
    starts++;
    return Promise.reject(new Error("should not start"));
  });
  const ask = async (handle: ReturnType<typeof answerTools>["handle"]) => {
    const id = crypto.randomUUID();
    const request = Buffer.from(
      toolsPrefix + JSON.stringify({ id, tool: "count", arguments: {} }),
    );
    return JSON.parse(
      Buffer.from(
        await handle(request, peer, new AbortController().signal),
      ).toString(),
    ) as { id: string; error?: string; code?: string };
  };
  try {
    writeMeshTools(root, server, true);
    writeFileSync(join(root, "mesh-node.json"), "{");
    const firstServer = answerTools(root);
    const first = await ask(firstServer.handle);
    await firstServer.close();
    expect(first.error).toBe("Tool access is off or device is unpaired.");
    expect(first.error).not.toContain(root);
    expect(first.error).not.toContain("mesh-node.json");
    expect(starts).toBe(0);

    writeMeshNodeConfig(root, {
      v: 1,
      enabled: true,
      nodeId: "desk",
      role: "hub",
      peers: [entry],
    });
    const realReadConfig = meshConfig.readMeshNodeConfig;
    let reads = 0;
    const configSpy = spyOn(
      meshConfig,
      "readMeshNodeConfig",
    ).mockImplementation((deviceRoot) => {
      if (++reads === 2) invalidMeshConfig();
      return realReadConfig(deviceRoot);
    });
    try {
      const secondServer = answerTools(root);
      const second = await ask(secondServer.handle);
      await secondServer.close();
      expect(second.code).toBe("INVOCATION_CANCELLED");
      expect(second.error).not.toContain(root);
      expect(second.error).not.toContain("mesh-node.json");
      expect(reads).toBe(2);
      expect(starts).toBe(0);
    } finally {
      configSpy.mockRestore();
    }
  } finally {
    openSpy.mockRestore();
    fleet.remove();
  }
}, 15000);
