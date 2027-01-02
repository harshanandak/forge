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
import { createAssembly } from "../../src/assembly/index.ts";
import { answerDevices } from "../../src/assembly/mesh-commands.ts";
import * as meshConfig from "../../src/assembly/mesh-config.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import manifest from "../../src/blocks/mesh/forge.block.json" with { type: "json" };
import { selectMcpTools, type McpCandidate } from "../../src/contract/mcp.ts";
import { runCli } from "../../src/surface/cli.ts";
import { renderSkills } from "../../src/surface/skills.ts";
import { candidate } from "../surface/fixtures/catalog.ts";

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
  const assembly = await createAssembly({
    root: dir,
    deviceRoot: root,
    project: false,
  });
  const signal = new AbortController().signal;
  async function run(from: string, to: string, abort: AbortSignal = signal) {
    return runCli(assembly.catalog, ["mesh", "copy", from, to], {
      caller: "human",
      context: {
        actor: { kind: "human", id: "local-cli" },
        device: { id: "me" },
      },
      signal: abort,
    });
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
    close: () => assembly.close(),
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
      const response = await env.run(env.a, "pc:" + env.b, stop.signal);
      expect(response.exitCode).toBe(1);
      expect(response.envelope).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message:
            'Copy interrupted. Entry: "second" Target incomplete. Files received: ["first"]',
        },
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
