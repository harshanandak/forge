import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { answerDevices, foreground } from "../../src/assembly/mesh-commands.ts";
import * as meshConfig from "../../src/assembly/mesh-config.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import manifest from "../../src/blocks/mesh/forge.block.json" with { type: "json" };
import copyInput from "../../src/blocks/mesh/schemas/copy-input.json" with { type: "json" };
import { ForgeFailure } from "../../src/contract/failure.ts";
import { selectMcpTools, type McpCandidate } from "../../src/contract/mcp.ts";
import { renderSkills } from "../../src/surface/skills.ts";
import { spawnCapture } from "../spawn-capture.ts";
import { candidate } from "../surface/fixtures/catalog.ts";
import { forge, node } from "./mesh-devices.ts";

setDefaultTimeout(30_000);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = realpathSync.native(mkdtempSync(join(homedir(), "copy-cli-")));
  dirs.push(dir);
  const root = join(dir, "me");
  const other = join(dir, "pc");
  const key = async (nodeId: string) => ({
    nodeId,
    role: "worker" as const,
    publicKeyPem: (
      await meshIdentity(join(dir, nodeId)).acquire()
    ).publicKeyPem(),
  });
  const me = await key("me");
  const pc = await key("pc");
  const base = {
    v: 1,
    enabled: true,
    files: true,
    role: "worker",
    transports: { lan: { enabled: true } },
  };
  writeMeshNodeConfig(other, { ...base, nodeId: "pc", peers: [me] });
  function configure(port = 12345, remoteFiles = true) {
    writeMeshNodeConfig(other, {
      ...base,
      files: remoteFiles,
      nodeId: "pc",
      peers: [me],
    });
    writeMeshNodeConfig(root, {
      ...base,
      files: false,
      nodeId: "me",
      peers: [{ ...pc, lan: { host: "127.0.0.1", port } }],
    });
  }
  configure();
  const signal = new AbortController().signal;
  async function run(from: string, to: string) {
    const out = await spawnCapture(node, [forge, "mesh", "copy", from, to], {
      cwd: dir,
      env: {
        ...process.env,
        HOME: dir,
        USERPROFILE: dir,
        FORGE_DEVICE_ROOT: root,
        FORGE_DAEMON: "0",
      },
      timeout: 20_000,
    });
    const start = out.stdout.indexOf('{"ok"');
    if (start < 0)
      throw new Error(`No result in: ${out.stdout}\n${out.stderr}`);
    return {
      exitCode: out.status,
      envelope: JSON.parse(out.stdout.slice(start)) as Record<string, unknown>,
    };
  }
  return {
    root,
    other,
    dir,
    a: join(dir, "a"),
    b: join(dir, "b"),
    signal,
    configure,
    run,
    close: async () => {},
  };
}

const supported = test.skipIf(!["linux", "win32"].includes(process.platform));

test("mesh.copy is CLI only and listed outside human-only in skills", () => {
  const entries = Object.entries(manifest.operations).map(([op, d]) => ({
    ...candidate(op, d as McpCandidate["declaration"]),
    builtin: true,
    blockId: manifest.id,
  }));
  expect(selectMcpTools(entries).tools.map((t) => t.name)).toEqual([]);
  const [cli, human] = renderSkills(entries)[0]!.text.split("## Human only");
  expect(cli).toContain("`mesh.copy`");
  expect(cli).toContain("CLI only");
  expect(human).not.toContain("`mesh.copy`");
}, 5_000);

supported(
  "CLI copies a file from the other device and a folder to the other device",
  async () => {
    const env = await setup();
    const server = await answerDevices(
      env.other,
      0,
      env.signal,
      undefined,
      true,
    );
    try {
      env.configure(server.port);
      const data = Buffer.from([0, 7, 255]);
      writeFileSync(env.a, data);
      const pull = await env.run("pc:" + env.a, env.b);
      expect(pull.exitCode).toBe(0);
      expect(pull.envelope).toMatchObject({
        ok: true,
        result: { files: 1, bytes: 3, from: "pc:" + env.a, to: env.b },
      });
      expect(readFileSync(env.b)).toEqual(data);

      const folder = join(env.dir, "tree");
      const remote = join(env.dir, "remote-tree");
      mkdirSync(join(folder, "empty"), { recursive: true, mode: 0o700 });
      writeFileSync(join(folder, "one.txt"), "hello");
      writeFileSync(join(folder, "two.txt"), "!");
      const push = await env.run(folder, "pc:" + remote);
      expect(push.exitCode).toBe(0);
      expect(push.envelope).toMatchObject({
        ok: true,
        result: { files: 2, bytes: 6, from: folder, to: "pc:" + remote },
      });
      expect(readFileSync(join(remote, "one.txt"), "utf8")).toBe("hello");
      expect(readFileSync(join(remote, "two.txt"), "utf8")).toBe("!");
      expect(existsSync(join(remote, "empty"))).toBe(true);
    } finally {
      await server.close();
      await env.close();
    }
  },
);

supported(
  "CLI rejects both local, both remote, and unknown device operands with exit code 6",
  async () => {
    const env = await setup();
    try {
      for (const [from, to] of [
        [env.a, env.b],
        ["pc:" + env.a, "pc:" + env.b],
        ["unknown:" + env.a, env.b],
      ] as const) {
        const response = await env.run(from, to);
        expect(response.exitCode).toBe(6);
        expect(response.envelope).toMatchObject({
          ok: false,
          error: {
            code: "INPUT_INVALID",
            message: "Give exactly one paired device.",
          },
        });
      }
    } finally {
      await env.close();
    }
  },
);

supported(
  "CLI reports listener without --copy, sharing off, and existing target",
  async () => {
    const env = await setup();
    const noCopy = await answerDevices(
      env.other,
      0,
      env.signal,
      undefined,
      false,
    );
    try {
      env.configure(noCopy.port, true);
      writeFileSync(env.a, "data");
      const missingCopy = await env.run("pc:" + env.a, env.b);
      expect(missingCopy.exitCode).toBe(1);
      expect(missingCopy.envelope).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message:
            "pc: Copy permission is missing. Run forge mesh listen --copy there.",
        },
      });
    } finally {
      await noCopy.close();
    }

    const withCopy = await answerDevices(
      env.other,
      0,
      env.signal,
      undefined,
      true,
    );
    try {
      env.configure(withCopy.port, false);
      const sharingOff = await env.run("pc:" + env.a, env.b);
      expect(sharingOff.exitCode).toBe(1);
      expect(sharingOff.envelope).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message:
            "pc: Sharing off. Enable mesh files and restart with --copy.",
          repair:
            "Run forge mesh files on, then forge mesh listen --copy on the other device.",
        },
      });

      env.configure(withCopy.port, true);
      writeFileSync(env.b, "keep");
      const exists = await env.run("pc:" + env.a, env.b);
      expect(exists.exitCode).toBe(1);
      expect(exists.envelope).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "here: Target already exists.",
        },
      });
      expect(readFileSync(env.b, "utf8")).toBe("keep");
    } finally {
      await withCopy.close();
      await env.close();
    }
  },
);

supported(
  "CLI reports received files when cancelled halfway through a folder",
  async () => {
    const env = await setup();
    const server = await answerDevices(
      env.other,
      0,
      env.signal,
      undefined,
      true,
    );
    const stop = new AbortController();
    const readLive = meshConfig.readLiveMeshNodeConfig;
    const spy = spyOn(meshConfig, "readLiveMeshNodeConfig").mockImplementation(
      (deviceRoot) => {
        if (deviceRoot === env.root && existsSync(join(env.b, "first")))
          stop.abort();
        return readLive(deviceRoot);
      },
    );
    try {
      env.configure(server.port, true);
      mkdirSync(env.a, { mode: 0o700 });
      writeFileSync(join(env.a, "first"), "one");
      writeFileSync(join(env.a, "second"), "two");
      const runCopy = foreground.get("mesh.copy")!;
      let caught: unknown;
      try {
        await runCopy(
          {
            schemaVersion: "forge.invocation/1",
            requestId: "copy-cancel",
            op: "mesh.copy",
            caller: "human",
            input: { from: env.a, to: "pc:" + env.b },
            context: {
              actor: { kind: "human", id: "local-cli" },
              device: { id: "me" },
            },
          },
          {
            ...candidate(
              "mesh.copy",
              manifest.operations["mesh.copy"] as McpCandidate["declaration"],
            ),
            inputSchema: copyInput as McpCandidate["inputSchema"],
          },
          {
            root: env.dir,
            stateRoot: env.dir,
            manifestRoot: env.dir,
            deviceRoot: env.root,
          },
          stop.signal,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ForgeFailure);
      expect((caught as ForgeFailure).error).toMatchObject({
        code: "UNAVAILABLE",
        message:
          'Copy interrupted. Entry: "second" Target incomplete. Files received: ["first"]',
      });
      expect(readFileSync(join(env.b, "first"), "utf8")).toBe("one");
      expect(existsSync(join(env.b, "second"))).toBe(false);
    } finally {
      spy.mockRestore();
      await server.close();
      await env.close();
    }
  },
);
