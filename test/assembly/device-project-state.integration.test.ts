import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { blockCapture } from "../../src/assembly/capture.ts";
import { createCloudLogin } from "../../src/assembly/cloud-login.ts";
import { firstPartyBlocks } from "../../src/assembly/first-party.ts";
import { createAssembly, localContext } from "../../src/assembly/index.ts";
import { deviceProjectNamespace } from "../../src/assembly/state-namespace.ts";
import type { ResultEnvelope } from "../../src/generated/types.ts";
import { inlineWorkPrimitives } from "../../tools/bundle-work-primitives.ts";
import { relay } from "../fixtures/owner-approval.ts";
import * as fx from "./cloud-fixture.ts";

setDefaultTimeout(60_000);

const DEVICE = "forge.device-project-state@1";
const PROJECT = "forge.state@1";
const SECRET = "only-on-this-device";
const REFUSED = {
  ok: false,
  error: {
    code: "UNAVAILABLE",
    message: expect.stringContaining("connected to Forge cloud") as string,
  },
};
const HANDLER = `const store = (services) => services.device ?? services.project;
module.exports = {
  "NOUN.save": ({ input, services }) => {
    const state = store(services);
    state.put(input.key, input.text, { expectRevision: state.get(input.key)?.revision ?? 0 });
    return {};
  },
  "NOUN.read": ({ input, services }) => {
    const state = store(services);
    if (input.sneak) state.put("sneaked", 1, { expectRevision: 0 });
    return {
      keys: state.list().map(({ key }) => key),
      ...(input.key && { value: state.get(input.key)?.value ?? null }),
    };
  },
};
`;

interface BlockOptions {
  readonly requires?: readonly string[];
  readonly context?: string;
  readonly extra?: object;
}

function writeBlock(root: string, noun: string, options: BlockOptions = {}) {
  const target = join(root, noun);
  mkdirSync(target, { recursive: true });
  const json = (name: string, value: unknown) =>
    writeFileSync(join(target, name), JSON.stringify(value));
  const operation = (effects: string[]) => ({
    input: "schema.json",
    output: "schema.json",
    context: options.context ?? "project",
    timeoutMs: 5000,
    effects,
    idempotent: true,
    callers: ["human", "agent"],
    stability: "stable",
  });
  json("forge.block.json", {
    schemaVersion: "forge.block/1",
    id: `example.org/${noun}`,
    version: "1.0.0",
    authorAbi: "forge.author/v2",
    profile: "trusted-action/v2",
    entry: "index.cjs",
    docs: "docs.json",
    requires: (options.requires ?? [DEVICE]).map((name) => ({
      slot: name === DEVICE ? "device" : "project",
      interface: name,
    })),
    operations: {
      [`${noun}.save`]: operation([`${noun}:write`]),
      [`${noun}.read`]: operation([]),
    },
    ...options.extra,
  });
  json("schema.json", { type: "object" });
  json("docs.json", {
    operations: {
      [`${noun}.save`]: { title: "Save", summary: "Save a record." },
      [`${noun}.read`]: { title: "Read", summary: "Read records." },
    },
  });
  writeFileSync(join(target, "index.cjs"), HANDLER.replaceAll("NOUN", noun));
}

function done(reply: ResultEnvelope) {
  if (!reply.ok) throw new Error(JSON.stringify(reply));
  return reply.result as Record<string, unknown>;
}

async function stageWork(into: string) {
  const source = fileURLToPath(firstPartyBlocks["forge/work"]!);
  cpSync(source, into, {
    recursive: true,
    filter: (path) => !path.endsWith(".cts"),
  });
  writeFileSync(
    join(into, "entry.cjs"),
    await inlineWorkPrimitives(
      new Bun.Transpiler({ loader: "ts" }).transformSync(
        readFileSync(join(source, "entry.cts"), "utf8"),
      ),
      join(source, "record-primitives.ts"),
    ),
  );
  const open = blockCapture.open.bind(blockCapture);
  return spyOn(blockCapture, "open").mockImplementation((path) =>
    open(path === source ? into : path),
  );
}

function setup() {
  const s = fx.sandbox();
  const clk = fx.clock(Date.now());
  const net = fx.network(
    () => fx.json(fx.startBody()),
    () => fx.approved(fx.credentialJson(clk.now())),
    () => fx.json({ ok: false }, 503),
  );
  const env = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "",
    HOME: s.home,
    USERPROFILE: s.home,
    FORGE_DEVICE_ID: "dev-1",
    FORGE_NO_BROWSER: "1",
  };
  const login = createCloudLogin({
    root: s.root,
    home: s.home,
    deviceRoot: s.deviceRoot,
    env,
    signal: new AbortController().signal,
    fetch: net.fetch,
    now: clk.now,
    wait: (ms, signal) => clk.wait(ms, signal),
    progress: () => {},
  });

  async function open(root = s.root, deviceRoot = s.deviceRoot) {
    const assembly = await createAssembly({
      root,
      deviceRoot,
      providers: { env, cloudLogin: { fetch: net.fetch } },
    });
    let sequence = 0;
    const call = (op: string, input: unknown = {}) =>
      assembly.catalog.invoke({
        schemaVersion: "forge.invocation/1",
        requestId: `r-${++sequence}`,
        op,
        input,
        caller: "human",
        context: localContext(assembly, { kind: "human", id: "test" }),
      });
    return { call, close: () => assembly.close() };
  }

  async function use<T>(
    run: (call: Awaited<ReturnType<typeof open>>["call"]) => Promise<T>,
    root?: string,
    deviceRoot?: string,
  ): Promise<T> {
    const opened = await open(root, deviceRoot);
    try {
      return await run(opened.call);
    } finally {
      await opened.close();
    }
  }

  function configure(root = s.root, blocks: object = {}) {
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(
      join(root, ".forge", "config.yaml"),
      JSON.stringify({
        schemaVersion: "forge.config/1",
        blocks,
      }),
    );
  }
  configure();

  return {
    ...s,
    net,
    use,
    enableWork: () =>
      configure(s.root, { work: { source: { builtin: "forge/work" } } }),
    connect: () => login.login({ origin: fx.ORIGIN, project: fx.PROJECT }),
    disconnect: () => login.logout({}),
    project(name: string, id: string) {
      const root = join(s.dir, name);
      configure(root);
      writeFileSync(
        join(root, ".forge", "project.json"),
        JSON.stringify({ schema: 1, id }),
      );
      return root;
    },
    async install(
      noun: string,
      options: BlockOptions & {
        readonly root?: string;
        readonly deviceRoot?: string;
        readonly grant?: false;
      } = {},
    ) {
      const { root = s.root, deviceRoot = s.deviceRoot } = options;
      writeBlock(root, noun, options);
      const path = `./${noun}`;
      const digest = await use(
        async (call) => {
          const checked = done(await call("block.check", { path }));
          const config = join(root, ".forge", "config.yaml");
          if (!readFileSync(config, "utf8").includes(path))
            done(await call("block.add", { path }));
          return checked.digest as string;
        },
        root,
        deviceRoot,
      );
      await use(
        async (call) => {
          done(await relay(call, "block.admit", { digest }));
          if (options.grant !== false)
            done(
              await relay(call, "config.grant", {
                digest,
                effects: [`${noun}:write`],
              }),
            );
        },
        root,
        deviceRoot,
      );
    },
  };
}

function scenario(
  name: string,
  run: (f: ReturnType<typeof setup>) => Promise<void>,
) {
  test(name, async () => {
    const f = setup();
    try {
      await run(f);
    } finally {
      f.close();
    }
  });
}

const save = { key: "row/1", text: SECRET };

scenario(
  "a cloud-connected project lets a block keep device records and refuses every ordinary project write",
  async (f) => {
    await f.connect();
    await f.install("keeper");
    await f.install("plain", { requires: [PROJECT] });
    await f.use(async (call) => {
      done(await call("keeper.save", save));
      expect(done(await call("keeper.read", save))).toEqual({
        keys: ["row/1"],
        value: SECRET,
      });
      expect(await call("plain.save", save)).toMatchObject(REFUSED);
      const { result } = await call("block.reconcile");
      const { blocks } = result as { blocks: Record<string, unknown>[] };
      const [keeper, plain] = ["keeper", "plain"].map((name) =>
        blocks.find(({ instance }) => instance === name),
      );
      expect(keeper).toMatchObject({ status: "ready" });
      expect(keeper).not.toHaveProperty("cloudBlockedOperations");
      expect(plain).toMatchObject({
        status: "cloud_unsupported",
        cloudBlockedOperations: ["plain.save"],
      });
    });
    for (const requires of [
      [DEVICE, PROJECT],
      [PROJECT, DEVICE],
    ]) {
      await f.install("keeper", { requires });
      await f.use(async (call) => {
        expect(
          await call("keeper.save", { ...save, text: "changed" }),
        ).toMatchObject(REFUSED);
        expect(done(await call("keeper.read", save)).value).toBe(SECRET);
        const { result } = await call("block.reconcile");
        expect(result).toMatchObject({
          blocks: expect.arrayContaining([
            expect.objectContaining({
              instance: "keeper",
              cloudBlockedOperations: ["keeper.save"],
            }),
          ]) as unknown,
        });
      });
    }
  },
);

scenario(
  "device project records survive connecting and disconnecting unchanged",
  async (f) => {
    await f.install("keeper");
    const append = (key: string) =>
      f.use(async (call) => {
        done(await call("keeper.save", { key, text: key }));
        return done(await call("keeper.read")).keys;
      });
    expect(await append("a-before")).toEqual(["a-before"]);
    await f.connect();
    expect(existsSync(f.binding)).toBe(true);
    expect(await append("b-connected")).toEqual(["a-before", "b-connected"]);
    await f.disconnect();
    expect(existsSync(f.binding)).toBe(false);
    expect(await append("c-after")).toEqual([
      "a-before",
      "b-connected",
      "c-after",
    ]);
  },
);

scenario(
  "another block, project or device root sees nothing, and a second clone shares the records",
  async (f) => {
    await f.install("keeper");
    await f.install("other");
    await f.use(async (call) => {
      done(await call("keeper.save", save));
      expect(done(await call("other.read")).keys).toEqual([]);
    });
    const read = (root: string, deviceRoot?: string) =>
      f.use(
        async (call) => done(await call("keeper.read")).keys,
        root,
        deviceRoot,
      );
    const elsewhere = f.project("elsewhere", fx.OTHER_PROJECT_ID);
    await f.install("keeper", { root: elsewhere });
    expect(await read(elsewhere)).toEqual([]);
    const clone = f.project("clone", fx.PROJECT_ID);
    await f.install("keeper", { root: clone });
    expect(await read(clone)).toEqual(["row/1"]);
    const deviceRoot = join(f.dir, "second-device");
    await f.install("keeper", { deviceRoot });
    expect(await read(f.root, deviceRoot)).toEqual([]);
  },
);

scenario(
  "record keys and the block manifest cannot select another namespace",
  async (f) => {
    await f.install("keeper");
    await f.install("other");
    const namespace = deviceProjectNamespace("example.org/keeper", f.root);
    await f.use(async (call) => {
      done(await call("keeper.save", save));
      const keys = [
        "row/1",
        `${namespace}/row/1`,
        `${namespace}:row/1`,
        "../example.org/keeper/row/1",
        "example.org/keeper\u0000row/1",
      ];
      for (const key of keys) {
        const reply = await call("other.read", { key });
        if (reply.ok) expect(done(reply)).toEqual({ keys: [], value: null });
      }
      for (const key of keys) await call("other.save", { key, text: "taken" });
      expect(done(await call("keeper.read", save))).toEqual({
        keys: ["row/1"],
        value: SECRET,
      });
      for (const extra of [
        { id: namespace },
        { namespace },
        {
          requires: [{ slot: "device", interface: DEVICE, namespace }],
        },
      ]) {
        writeBlock(f.root, "forged", { extra });
        expect(await call("block.check", { path: "./forged" })).toMatchObject({
          ok: false,
        });
      }
    });
  },
);

scenario(
  "without the write grant nothing is saved, and only project operations may require the interface",
  async (f) => {
    await f.install("keeper", { grant: false });
    await f.use(async (call) => {
      expect(await call("keeper.save", save)).toMatchObject({
        ok: false,
        error: { code: "GRANT_REQUIRED" },
      });
      expect(await call("keeper.read", { sneak: true })).toMatchObject({
        ok: false,
        error: {
          code: "GRANT_REQUIRED",
          message: "Operation did not declare its record write effect",
        },
      });
      expect(done(await call("keeper.read")).keys).toEqual([]);
      for (const context of ["device", "stateless"]) {
        writeBlock(f.root, "misplaced", { context });
        expect(
          JSON.stringify(await call("block.check", { path: "./misplaced" })),
        ).toContain("requires project context");
      }
    });
  },
);

scenario(
  "a project without an identity is told to create one, and a read creates none",
  async (f) => {
    await f.install("keeper");
    const manifest = join(f.root, ".forge", "project.json");
    const bare = join(f.dir, "bare");
    mkdirSync(join(bare, ".forge"), { recursive: true });
    expect(existsSync(manifest)).toBe(true);
    writeFileSync(
      join(bare, ".forge", "config.yaml"),
      readFileSync(join(f.root, ".forge", "config.yaml")),
    );
    await f.install("keeper", { root: bare });
    await f.use(async (call) => {
      for (const op of ["keeper.read", "keeper.save"])
        expect(await call(op, save)).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            repair: "Run forge project init, then retry.",
          },
        });
    }, bare);
    expect(existsSync(join(bare, ".forge", "project.json"))).toBe(false);
  },
);

scenario(
  "device project records never reach a cloud request, a pending cloud write, the project store or enrollment",
  async (f) => {
    const staged = await stageWork(join(f.dir, "work-stage"));
    try {
      f.enableWork();
      await f.connect();
      await f.install("keeper", {
        extra: {
          distribution: {
            schemaVersion: "forge.distribution/1",
            manifest: { publish: true },
            state: {
              scope: "project",
              protection: "standard",
              schema: "schema.json",
            },
          },
        },
      });
      await f.use(async (call) => {
        const before = f.net.calls.length;
        done(await call("keeper.save", save));
        done(await call("keeper.read", save));
        expect(f.net.calls).toHaveLength(before);
        expect(await call("issue.create", { title: "shared" })).toMatchObject({
          ok: false,
        });
        expect(f.net.calls.length).toBeGreaterThan(before);
        expect(
          await call("block.enroll", { id: "example.org/keeper" }),
        ).toMatchObject({
          ok: false,
          error: {
            code: "INPUT_INVALID",
            message: expect.stringContaining(
              "never leave this device",
            ) as string,
          },
        });
      });
      const sent = JSON.stringify(f.net.calls);
      expect(sent).toContain("shared");
      const cloud = join(f.home, ".forge", "cloud");
      const pending = readFileSync(join(cloud, "pending-writes.json"), "utf8");
      expect(JSON.parse(pending)).toHaveLength(1);
      const saved = readdirSync(cloud, { recursive: true, withFileTypes: true })
        .filter((item) => item.isFile())
        .map((item) => readFileSync(join(item.parentPath, item.name), "utf8"));
      const namespace = deviceProjectNamespace("example.org/keeper", f.root);
      for (const text of [sent, ...saved])
        for (const mark of [SECRET, "row/1", namespace])
          expect(text).not.toContain(mark);
      expect(
        readdirSync(join(f.root, ".forge")).filter((name) =>
          name.startsWith("state.sqlite"),
        ),
      ).toEqual([]);
    } finally {
      staged.mockRestore();
    }
  },
);
