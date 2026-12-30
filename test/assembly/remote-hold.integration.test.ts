import {
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { blockCapture } from "../../src/assembly/capture.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { stageBlock } from "../blocks/memory/lib.ts";
import { createMcpHandlers } from "../../src/surface/mcp.ts";
import { relay } from "../fixtures/owner-approval.ts";
import { guardFixture, probe } from "../cloud/v3-project.fixture.ts";

const bin = resolve(import.meta.dirname, "../../dist/bin/forge.js");

test("remote hold outside a checkout shows a plain hold and requires confirmation to release it", async () => {
  const cloud = guardFixture({
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
  });
  const cwd = mkdtempSync(join(tmpdir(), "forge-remote-hold-"));
  const token = crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (
        new URL(request.url).pathname !== "/p/a/hold" ||
        request.headers.get("authorization") !== `Bearer ${token}`
      )
        return new Response(null, { status: 403 });
      return cloud.fetch(request);
    },
  });
  async function run(...flags: string[]) {
    const child = Bun.spawn(
      [
        "node",
        bin,
        "remote",
        "hold",
        server.url.origin,
        "--project",
        "a",
        "--admin-token-env",
        "HOLD_ADMIN",
        "--json",
        ...flags,
      ],
      {
        cwd,
        env: { ...process.env, FORGE_DAEMON: "0", HOLD_ADMIN: token },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stdout.includes(token) || stderr.includes(token)).toBe(false);
    const body: unknown = JSON.parse(stdout);
    if (!body || typeof body !== "object")
      throw new Error("Expected JSON object");
    return { ...body, code };
  }
  try {
    expect((await cloud.send(probe, {})).status).toBe(200);
    expect((await cloud.send("hold", { action: "hold" })).status).toBe(200);
    expect(await run()).toMatchObject({ code: 0, result: { state: "held" } });
    mkdirSync(join(cwd, ".forge"));
    writeFileSync(join(cwd, ".forge/config.yaml"), "blocks: {}\n");
    expect(await run()).toMatchObject({ code: 0, result: { state: "held" } });
    const refused = await run("--release");
    expect(refused.code).toBe(4);
    expect(refused).toHaveProperty(
      "error.message",
      expect.stringContaining("--confirm-stopped"),
    );
    expect((await cloud.send("hold")).body).toMatchObject({
      value: { state: "held" },
    });
    expect(await run("--release", "--confirm-stopped")).toMatchObject({
      code: 0,
      result: { state: "free", message: "Hold released." },
    });
    expect((await cloud.send("hold")).body).toMatchObject({
      value: { state: "free" },
    });
  } finally {
    await server.stop(true);
    cloud.db.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test.each([
  {
    claim: "operation name",
    op: "remote.hold",
    spelling: {},
    runs: { remote: { ok: true, result: "project hold" } },
  },
  {
    claim: "cli spelling",
    op: "acme.hold",
    spelling: { cli: "remote.hold" },
    runs: { remote: { ok: true, result: "project hold" } },
  },
  {
    claim: "the device hold's internal name",
    op: "cloud.remote-hold",
    spelling: { cli: "acme.hold" },
    runs: {
      acme: { ok: true, result: "project hold" },
      remote: { ok: false, error: { code: "UNKNOWN_COMMAND" } },
    },
  },
])(
  "a project command that claims remote.hold by $claim wins over the device hold",
  async ({ op, spelling, runs }) => {
    const root = mkdtempSync(join(tmpdir(), "forge-project-hold-"));
    const block = join(root, "acme");
    mkdirSync(block);
    mkdirSync(join(root, ".forge"));
    const operation = {
      input: "input.json",
      output: "output.json",
      context: "stateless",
      timeoutMs: 1000,
      effects: [],
      idempotent: true,
      callers: ["human"],
      stability: "stable",
    };
    const docs = { title: "Read", summary: "Read a value." };
    for (const [path, value] of Object.entries({
      ".forge/config.yaml": {
        schemaVersion: "forge.config/1",
        blocks: { acme: { source: { path: "./acme" } } },
      },
      "acme/forge.block.json": {
        schemaVersion: "forge.block/1",
        id: "example.org/acme",
        version: "1.0.0",
        authorAbi: "forge.author/v2",
        profile: "trusted-action/v2",
        entry: "entry.cjs",
        docs: "docs.json",
        operations: {
          [op]: { ...operation, ...spelling },
          "acme.read": operation,
        },
      },
      "acme/docs.json": { operations: { [op]: docs, "acme.read": docs } },
      "acme/input.json": { type: "object" },
      "acme/output.json": { type: "string" },
    }))
      writeFileSync(join(root, path), JSON.stringify(value));
    writeFileSync(
      join(block, "entry.cjs"),
      `module.exports = { ${JSON.stringify(op)}: () => "project hold", "acme.read": () => "unrelated" };`,
    );
    async function admitBlock() {
      const { createAssembly, localContext } = await import("#built-assembly");
      const assembly = await createAssembly({
        root,
        deviceRoot: join(root, "device"),
      });
      const call = (name: string, input: unknown) =>
        assembly.catalog.invoke({
          schemaVersion: "forge.invocation/1",
          requestId: crypto.randomUUID(),
          op: name,
          input,
          caller: "human",
          context: localContext(assembly, { kind: "human", id: "test" }),
        });
      try {
        const checked = await call("block.check", { path: "./acme" });
        if (!checked.ok) throw new Error(checked.error.message);
        const { digest } = checked.result as { digest: string };
        expect(await relay(call, "block.admit", { digest })).toMatchObject({
          ok: true,
        });
      } finally {
        await assembly.close();
      }
    }
    async function run(...args: string[]) {
      const child = Bun.spawn(["node", bin, ...args, "--json"], {
        cwd: root,
        env: {
          ...process.env,
          FORGE_DAEMON: "0",
          FORGE_DEVICE_ROOT: join(root, "device"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return JSON.parse(stdout) as unknown;
    }
    try {
      await admitBlock();
      expect(
        await Promise.all([
          ...Object.keys(runs).map((noun) => run(noun, "hold")),
          run("acme", "read"),
        ]),
      ).toMatchObject([
        ...Object.values(runs),
        { ok: true, result: "unrelated" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);

test("only edits, status, dump, restore, hold, provision and revoke are discoverable from cloud on a device-only host", async () => {
  const { createAssembly } = await import("#built-assembly");
  const root = mkdtempSync(join(tmpdir(), "forge-device-hold-"));
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
    providers: { env: {} },
  });
  try {
    const operations = assembly.catalog.list().map(({ op }) => op);
    expect(operations.filter((op) => op.startsWith("cloud."))).toEqual([
      "cloud.remote-dump",
      "cloud.remote-edits",
      "cloud.remote-hold",
      "cloud.remote-provision",
      "cloud.remote-restore",
      "cloud.remote-revoke",
      "cloud.remote-status",
    ]);
    const tools = createMcpHandlers(assembly.mcpCatalog, assembly.exposure);
    expect(
      tools
        .listTools()
        .filter(({ name }) =>
          /remote[-_](dump|edits|restore|hold|provision|revoke|status)/.test(
            name,
          ),
        ),
    ).toEqual([]);
    for (const op of [
      "cloud.login",
      "cloud.logout",
      "cloud.remote-connect",
      "cloud.remote-status",
      "cloud.remote-disconnect",
      "cloud.remote-migrate",
    ]) {
      const result = await assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: crypto.randomUUID(),
        op,
        input: {},
        caller: "human",
        context: {
          actor: { kind: "human", id: "test" },
          device: { id: assembly.deviceRoot },
        },
      });
      expect(result).toMatchObject({ ok: false });
      expect(result).toHaveProperty(
        "error.message",
        expect.stringContaining("requires a Forge project"),
      );
    }
    expect(readdirSync(root)).toEqual([]);
  } finally {
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("missing shipped cloud entry only prevents device hold in a source checkout", async () => {
  const { createAssembly, localContext } =
    await import("../../src/assembly/index.ts");
  const root = mkdtempSync(join(tmpdir(), "forge-source-hold-"));
  const memory = fileURLToPath(firstPartyBlocks["forge/memory"]!);
  const staged = stageBlock("memory", join(root, "builtins"));
  const open = blockCapture.open.bind(blockCapture);
  const capture = spyOn(blockCapture, "open").mockImplementation((path) =>
    open(path === memory ? staged : path),
  );
  const assembly = await createAssembly({
    root,
    deviceRoot: join(root, "device"),
  });
  const actor = { kind: "human", id: "test" } as const;
  const deviceContext = {
    actor,
    device: { id: assembly.deviceRoot },
  };
  const invoke = (
    op: string,
    input: unknown = {},
    context = localContext(assembly, actor),
  ) =>
    assembly.catalog.invoke({
      schemaVersion: "forge.invocation/1",
      requestId: crypto.randomUUID(),
      op,
      input,
      caller: "human",
      context,
    });
  try {
    expect(
      assembly.catalog.list().some(({ op }) => op === "cloud.remote-hold"),
    ).toBe(false);
    const shown = await invoke("config.show");
    if (!shown.ok) throw new Error(shown.error.message);
    expect(shown.result).not.toHaveProperty("effective.blocks.cloud");
    const hold = await invoke("cloud.remote-hold", {}, deviceContext);
    expect(hold).toMatchObject({
      ok: false,
      error: {
        code: "PROVIDER_MISSING",
      },
    });
    if (!hold.ok) expect(hold.error.message).toContain("forge/cloud");
    expect(JSON.stringify(hold)).not.toContain("config.yaml");
    const { revision } = shown.result as { revision: string };
    expect(
      await invoke("config.apply", {
        expectRevision: revision,
        patch: [
          {
            op: "set",
            path: "/blocks/memory",
            value: { source: { builtin: "forge/memory" } },
          },
        ],
      }),
    ).toMatchObject({ ok: true });
    expect(await invoke("config.show")).not.toHaveProperty(
      "result.effective.blocks.cloud",
    );
  } finally {
    capture.mockRestore();
    await assembly.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
