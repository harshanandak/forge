import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createForgeEngine } from "../../src/assembly/engine.ts";
import { AGENT_MARKERS } from "../../src/assembly/identity.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { initProjectManifest } from "../../src/assembly/project-manifest.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { dispatch } from "../../src/surface/dispatch.ts";
import { relay } from "../fixtures/owner-approval.ts";
import { withoutAgentEnv } from "../support/agent-env.ts";

setDefaultTimeout(120_000);

const DIRECT = "requires a direct foreground Forge CLI invocation";
const TERMINAL = "Type it yourself in a terminal";
const bin = resolve(import.meta.dirname, "../../bin/forge.ts");
const node = Bun.which("node")!;
const posix = process.platform !== "win32";
const sandboxes: string[] = [];

const HANDLER = `const seen = ({ services }) => services.state.get("opened")?.value ?? 0;
module.exports = {
  "vault.open": ({ input, services }) => {
    const record = services.state.get("opened");
    const opened = (record?.value ?? 0) + 1;
    services.state.put("opened", opened, { expectRevision: record?.revision ?? 0 });
    return { opened, folder: input.folder };
  },
  "vault.count": (call) => ({ opened: seen(call) }),
  "vault.relay": async ({ input, services }) => {
    const node = services.process.resolve(input.node, input.env);
    const run = await services.process.run(node, input.args, {
      cwd: input.cwd, env: input.env, timeoutMs: 30000, maxOutputBytes: 100000,
    });
    return { reply: Buffer.from(run.stdout).toString("utf8") };
  },
};
`;

const operation = (extra: object = {}) => ({
  input: "any.json",
  output: "any.json",
  context: "device",
  timeoutMs: 40_000,
  effects: [] as string[],
  idempotent: true,
  callers: ["human", "agent"],
  stability: "stable",
  ...extra,
});

function writeBlock(root: string, open: object = {}) {
  const folder = join(root, "vault");
  mkdirSync(folder, { recursive: true });
  const json = (name: string, value: unknown) =>
    writeFileSync(join(folder, name), JSON.stringify(value));
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: "example.org/vault",
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: [
      { slot: "state", interface: "forge.state@1" },
      { slot: "process", interface: "forge.process@1" },
    ],
    operations: {
      "vault.open": operation({
        input: "open.json",
        effects: ["vault:write"],
        foregroundOnly: true,
        callers: ["human"],
        ...open,
      }),
      "vault.count": operation(),
      "vault.relay": operation({ effects: ["external:process"] }),
    },
  });
  json("any.json", { type: "object" });
  json("open.json", {
    type: "object",
    properties: { folder: { type: "string" } },
    required: ["folder"],
    additionalProperties: false,
  });
  const docs = { title: "Vault", summary: "Work with the vault." };
  json("docs.json", {
    operations: {
      "vault.open": docs,
      "vault.count": docs,
      "vault.relay": docs,
    },
  });
  writeFileSync(join(folder, "index.cjs"), HANDLER);
}

function ok(reply: ResultEnvelope) {
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  return reply.result as Record<string, unknown>;
}

async function fixture(trust: "none" | "admitted" | "granted") {
  const root = mkdtempSync(join(tmpdir(), "forge-attended-"));
  sandboxes.push(root);
  const deviceRoot = join(root, "device");
  mkdirSync(join(root, ".forge"));
  writeFileSync(
    join(root, ".forge/config.yaml"),
    "schemaVersion: forge.config/1\nblocks: {}\n",
  );
  initProjectManifest(root);
  writeBlock(root);
  const env = Object.fromEntries(
    Object.entries({
      ...process.env,
      FORGE_DEVICE_ROOT: deviceRoot,
      FORGE_DAEMON: "0",
    }).filter(([name]) => ![...AGENT_MARKERS, "FORGE_HARNESS"].includes(name)),
  ) as Record<string, string>;
  const withAssembly = async <T>(
    run: (assembly: Awaited<ReturnType<typeof createAssembly>>) => Promise<T>,
  ) => {
    const assembly = await createAssembly({ root, deviceRoot });
    try {
      return await run(assembly);
    } finally {
      await assembly.close();
    }
  };
  const call = (
    op: string,
    input: unknown,
    extra: object = {},
    mcp = false,
  ): Promise<ResultEnvelope> =>
    withAssembly((assembly) =>
      (mcp ? assembly.mcpCatalog : assembly.catalog).invoke({
        schemaVersion: "forge.invocation/1",
        requestId: crypto.randomUUID(),
        op,
        input,
        caller: "human",
        context: localContext(assembly, { kind: "human", id: "test" }),
        ...extra,
      }),
    );
  const { digest } = ok(await call("block.check", { path: "./vault" }));
  ok(await call("block.add", { path: "./vault" }));
  if (trust !== "none") ok(await relay(call, "block.admit", { digest }));
  if (trust === "granted")
    ok(
      await relay(call, "config.grant", {
        digest,
        effects: ["vault:write", "external:process"],
      }),
    );
  const piped = (args: readonly string[]) => {
    const child = spawnSync(node, [bin, ...args], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    return JSON.parse(child.stdout) as ResultEnvelope;
  };
  const typed = async (
    args: readonly string[],
    redirect = "",
    extra: Readonly<Record<string, string>> = {},
  ) => {
    let output = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn(
      ["sh", "-c", `"$@" ${redirect}`, "sh", node, bin, ...args, "--json"],
      {
        cwd: root,
        env: { ...env, ...extra },
        terminal: {
          cols: 4000,
          data: (_terminal, data) => {
            output += decoder.decode(data, { stream: true });
          },
        },
      },
    );
    await child.exited;
    const saved = Bun.file(join(root, "stdout"));
    for (let tries = 0; output === "" && tries < 50; tries++) {
      if (await saved.exists()) output = await saved.text();
      else await Bun.sleep(20);
    }
    child.terminal?.close();
    return JSON.parse(output.slice(output.indexOf("{"))) as ResultEnvelope;
  };
  return {
    root,
    env,
    call,
    typed,
    piped,
    withAssembly,
    opened: async () => ok(await call("vault.count", {})).opened,
  };
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  f = await fixture("granted");
});
afterAll(() => {
  for (const sandbox of sandboxes)
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
});

async function refused(
  run: () => Promise<unknown>,
  message = DIRECT,
): Promise<void> {
  const before = await f.opened();
  expect(JSON.stringify(await run())).toContain(message);
  expect(await f.opened()).toBe(before);
}

async function atTerminal<T>(run: () => Promise<T>): Promise<T> {
  const streams = [process.stdin, process.stdout, process.stderr];
  const saved = streams.map((stream) =>
    Object.getOwnPropertyDescriptor(stream, "isTTY"),
  );
  for (const stream of streams)
    Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
  try {
    return await withoutAgentEnv(run);
  } finally {
    streams.forEach((stream, index) => {
      const before = saved[index];
      if (before) Object.defineProperty(stream, "isTTY", before);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
}

const OPEN = ["vault", "open", "--folder", "notes"];

test.if(posix)("a person typing the command gets its result", async () => {
  const before = Number(await f.opened());
  expect(ok(await f.typed(OPEN))).toEqual({
    opened: before + 1,
    folder: "notes",
  });
  expect(await f.opened()).toBe(before + 1);
});

test.if(posix)("a typed command still checks its input schema", async () => {
  await refused(() => f.typed(["vault", "open"]), "INPUT_INVALID");
});

test.if(posix).each([
  ["input", "< /dev/null"],
  ["output", "> stdout"],
  ["errors", "2> /dev/null"],
])("redirected %s is refused", async (_name, redirect) => {
  await refused(() => f.typed(OPEN, redirect), TERMINAL);
});

test.if(posix)("an agent session in a terminal is refused", async () => {
  await refused(() => f.typed(OPEN, "", { CLAUDECODE: "1" }), TERMINAL);
});

test("a command without a terminal is refused", async () => {
  await refused(() => Promise.resolve(f.piped(OPEN)), TERMINAL);
});

test("an agent caller is refused", async () => {
  await refused(() =>
    atTerminal(() =>
      f.call("vault.open", { folder: "notes" }, { caller: "agent" }),
    ),
  );
});

test("another block's command is refused, even when a person typed it", async () => {
  const input = {
    node,
    cwd: f.root,
    env: f.env,
    args: [bin, ...OPEN, "--json"],
  };
  const args = ["vault", "relay", "--input", JSON.stringify(input)];
  await refused(
    () => (posix ? f.typed(args) : Promise.resolve(f.piped(args))),
    DIRECT,
  );
});

test("a nested call from a workflow or catalog.call is refused", async () => {
  await refused(() =>
    atTerminal(() => f.call("vault.open", { folder: "notes" })),
  );
  await refused(() =>
    f.withAssembly((assembly) =>
      dispatch(
        assembly.catalog,
        "catalog.call",
        { op: "vault.open", input: { folder: "notes" } },
        { caller: "human", foreground: true },
      ),
    ),
  );
});

test.if(posix)("catalog.call typed in a terminal is refused", async () => {
  const input = JSON.stringify({
    op: "vault.open",
    input: { folder: "notes" },
  });
  await refused(() => f.typed(["catalog", "call", "--input", input]));
});

test.each(["attendance", "foreground"])(
  "a forged %s field is refused",
  async (field) => {
    await refused(
      () => f.call("vault.open", { folder: "notes" }, { [field]: true }),
      "INPUT_INVALID",
    );
    await refused(() =>
      atTerminal(() =>
        f.call("vault.open", { folder: "notes", [field]: true }),
      ),
    );
  },
);

test("MCP neither lists nor runs it", async () => {
  await refused(() =>
    atTerminal(() => f.call("vault.open", { folder: "notes" }, {}, true)),
  );
  const rpc = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list", params: {} },
    {
      id: 3,
      method: "tools/call",
      params: { name: "vault_open", arguments: { folder: "notes" } },
    },
    {
      id: 4,
      method: "tools/call",
      params: {
        name: "catalog_call",
        arguments: { op: "vault.open", input: { folder: "notes" } },
      },
    },
  ];
  await refused(() => {
    const { stdout } = spawnSync(node, [bin, "--mcp"], {
      cwd: f.root,
      env: f.env,
      encoding: "utf8",
      input: rpc
        .map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
        .join(""),
    });
    const replies = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result?: object });
    const reply = (id: number) =>
      JSON.stringify(replies.find((found) => found.id === id));
    expect(reply(2)).toContain('"vault_count"');
    expect(reply(2)).not.toContain("vault_open");
    expect(reply(3)).not.toContain('"opened"');
    return Promise.resolve(reply(4));
  });
});

test("the warm engine declines it", async () => {
  const engine = createForgeEngine();
  try {
    await refused(
      () => engine.run({ argv: OPEN, cwd: f.root, env: f.env }),
      '"decline"',
    );
  } finally {
    await engine.close();
  }
});

test.if(posix).each([
  ["none", "ADMISSION_REQUIRED"],
  ["admitted", "GRANT_REQUIRED"],
] as const)(
  "a typed command with trust %s is refused as %s",
  async (trust, code) => {
    const other = await fixture(trust);
    expect(await other.typed(OPEN)).toMatchObject({
      ok: false,
      error: { code },
    });
  },
);

test.each([
  [{ callers: ["human", "agent"] }, "only a person can run"],
  [{ retryKey: true }, "cannot be retried"],
])("check and add refuse %o on a foreground operation", async (extra, why) => {
  const other = await fixture("none");
  writeBlock(other.root, extra);
  for (const op of ["block.check", "block.add"]) {
    const reply = await other.call(op, { path: "./vault" });
    expect(reply).toMatchObject({ error: { code: "INPUT_INVALID" } });
    const shown = JSON.stringify(reply);
    expect(shown).toContain(why);
    expect(shown).toContain("block manifest of example.org/vault");
    expect(shown.replaceAll("\\\\", "/")).not.toContain(
      other.root.replaceAll("\\", "/"),
    );
  }
});
