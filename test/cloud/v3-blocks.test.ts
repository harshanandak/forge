import { timingSafeEqual } from "node:crypto";
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  setSystemTime,
  test,
} from "bun:test";
import type { SqlDatabase } from "../../src/ports/store.ts";
import {
  blockEffect,
  validateBlockManifest,
} from "../../src/blocks/cloud/hosted-records.ts";
import { registryAccepts } from "../../cloud/src/issue-list.ts";
import { listV3Blocks } from "../../cloud/src/v3-block-reads.ts";
import type { V3Image } from "../../cloud/src/v3-store.ts";
import { guardFixture, newKey, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

setDefaultTimeout(30_000);

const time = Date.parse("2026-11-20T12:00:00.000Z");
const env = {
  FORGE_CLOUD_PROJECT: "a",
  FORGE_CLOUD_ID_PREFIX: "forge",
  ADMIN_TOKEN: newKey(),
};
const actor = { kind: "agent", id: "fixture" } as const;

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Json = Record<string, unknown>;

async function open() {
  const f = guardFixture({ ...env });
  expect((await f.send(probe, {})).status).toBe(200);
  const issued = await f.send("devices", {
    device: "laptop",
    session: "fixture",
    ttlMs: 3_600_000,
  });
  expect(issued.status).toBe(200);
  const token = (issued.body as { value: { token: string } }).value.token;
  const headers = { authorization: `Bearer ${token}` };
  const run = async (body: object) => {
    const reply = await f.sendText("command", body, headers);
    return { status: reply.status, body: JSON.parse(reply.text) as Json };
  };
  return { f, run };
}

const manifest = {
  id: "example.org/hello",
  version: "1.0.0",
  operations: [
    {
      name: "hello.say",
      description: "Say hello",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      },
    },
  ],
};
const register = (requestId: string, input: object) => ({
  op: "cloud.block-register",
  requestId,
  input,
  context: { actor },
});
const list = (requestId: string) => ({
  op: "cloud.block-list",
  requestId,
  input: {},
  context: { actor },
});
const show = (requestId: string, input: object) => ({
  op: "cloud.block-show",
  requestId,
  input,
  context: { actor },
});
const invoke = (requestId: string, input: object) => ({
  op: "cloud.block-invoke",
  requestId,
  input,
  context: { actor },
});

test("block.register stores a manifest and block.list returns it with a digest", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const registered = await run(register("reg-1", manifest));
  expect(registered.status).toBe(200);
  const result = registered.body.result as Json;
  expect(result).toMatchObject({
    id: "example.org/hello",
    version: "1.0.0",
    status: "registered",
  });
  expect(String(result.digest)).toMatch(/^sha256:[0-9a-f]{64}$/);
  const listed = await run(list("list-1"));
  expect(listed.status).toBe(200);
  const blocks = (listed.body.result as Json).blocks as Json[];
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).toMatchObject({
    id: "example.org/hello",
    version: "1.0.0",
    digest: result.digest,
    latest: true,
  });
  const operations = blocks[0]!.operations as Json[];
  expect(operations[0]).toMatchObject({ name: "hello.say", readOnly: false });
  const shown = await run(show("show-1", { id: "example.org/hello" }));
  expect(shown.status).toBe(200);
  expect((shown.body.result as Json).operations).toEqual(operations);
}, 30_000);

test("re-registering the same digest is exists and a different digest conflicts", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect((await run(register("reg-1", manifest))).status).toBe(200);
  const again = await run(register("reg-2", manifest));
  expect(again.status).toBe(200);
  expect(again.body.result).toMatchObject({ status: "exists" });
  const changed = await run(
    register("reg-3", {
      ...manifest,
      operations: [
        { ...manifest.operations[0], description: "Say hello differently" },
      ],
    }),
  );
  expect(changed.status).toBe(409);
  expect((changed.body.error as Json).code).toBe("INPUT_CONFLICT");
  const listed = await run(list("list-1"));
  expect((listed.body.result as Json).blocks as Json[]).toHaveLength(1);
}, 30_000);

test("a newer version becomes latest and older versions stay listed", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect((await run(register("reg-1", manifest))).status).toBe(200);
  expect(
    (await run(register("reg-2", { ...manifest, version: "1.1.0" }))).status,
  ).toBe(200);
  const listed = await run(list("list-1"));
  const blocks = (listed.body.result as Json).blocks as Json[];
  expect(blocks.map((block) => [block.version, block.latest])).toEqual([
    ["1.0.0", false],
    ["1.1.0", true],
  ]);
  const shown = await run(
    show("show-old", { id: "example.org/hello", version: "1.0.0" }),
  );
  expect((shown.body.result as Json).version).toBe("1.0.0");
}, 30_000);

test("prerelease suffixes order versions past the first hyphen", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect(
    (await run(register("reg-a1", { ...manifest, version: "1.0.0-alpha-1" })))
      .status,
  ).toBe(200);
  expect(
    (await run(register("reg-a2", { ...manifest, version: "1.0.0-alpha-2" })))
      .status,
  ).toBe(200);
  const listed = await run(list("list-prerelease"));
  const blocks = (listed.body.result as Json).blocks as Json[];
  expect(blocks.map((block) => [block.version, block.latest])).toEqual([
    ["1.0.0-alpha-1", false],
    ["1.0.0-alpha-2", true],
  ]);
  const shown = await run(show("show-prerelease", { id: "example.org/hello" }));
  expect((shown.body.result as Json).version).toBe("1.0.0-alpha-2");
}, 30_000);

test("invalid manifests are refused and unknown blocks are not found", async () => {
  const { f, run } = await open();
  using _db = f.db;
  const bad = await run(
    register("reg-bad", { id: "Bad Id", version: "1.0.0", operations: [] }),
  );
  expect(bad.status).toBe(400);
  expect((bad.body.error as Json).code).toBe("INPUT_INVALID");
  const missing = await run(show("show-missing", { id: "example.org/nope" }));
  expect(missing.status).toBe(404);
  expect((missing.body.error as Json).code).toBe("NOT_FOUND");
}, 30_000);

test("block.invoke names the local execution boundary", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect((await run(register("reg-1", manifest))).status).toBe(200);
  const invoked = await run(
    invoke("invoke-1", {
      id: "example.org/hello",
      version: "1.0.0",
      operation: "hello.say",
      args: { name: "Ada" },
    }),
  );
  expect(invoked.status).toBe(400);
  const error = invoked.body.error as Json;
  expect(error.code).toBe("CUSTOM_BLOCK_LOCAL_ONLY");
  expect(String(error.message)).toContain("example.org/hello@1.0.0");
  expect(String(error.message)).toContain("hello.say");
  const unknownOp = await run(
    invoke("invoke-2", {
      id: "example.org/hello",
      operation: "hello.nope",
      args: {},
    }),
  );
  expect((unknownOp.body.error as Json).code).toBe("NOT_FOUND");
}, 30_000);

test("registryAccepts refuses new slots at the read budget but allows existing ones", () => {
  expect(registryAccepts(9_999, false)).toBe(true);
  expect(registryAccepts(10_000, false)).toBe(false);
  expect(registryAccepts(10_000, true)).toBe(true);
}, 30_000);

test("versions longer than 64 characters are refused at registration", () => {
  expect(
    validateBlockManifest({
      ...manifest,
      version: `1.0.0-${"a".repeat(70)}`,
    }),
  ).toBeUndefined();
  expect(
    validateBlockManifest({
      ...manifest,
      version: `1.0.0-${"a".repeat(58)}`,
    }),
  ).toBeDefined();
  expect(
    validateBlockManifest({ ...manifest, version: "1.0.0-01" }),
  ).toBeUndefined();
  expect(
    validateBlockManifest({ ...manifest, version: "1.0.0-0" }),
  ).toBeDefined();
  expect(
    validateBlockManifest({ ...manifest, version: "1.0.0-alpha-01" }),
  ).toBeDefined();
}, 30_000);

test("block.list pages by response bytes and continues with next", () => {
  const entries = new Map<string, { readonly value: unknown }>();
  const operations = Array.from({ length: 8 }, (_v, i) => ({
    name: `op${i}`,
    description: `Op ${i}`,
    inputSchema: {
      type: "object",
      properties: {
        pad: { type: "string", description: "x".repeat(7000) },
      },
    },
  }));
  for (let n = 0; n < 24; n++) {
    const validated = validateBlockManifest({
      id: "example.org/big",
      version: `1.0.${n}`,
      operations,
    });
    expect(validated).toBeDefined();
    const slot = blockEffect(validated!, time).writes[0]!;
    entries.set(slot.key, { value: slot.value });
  }
  const image = {
    entries: { block: entries },
    values: new Map(),
  } as unknown as V3Image;
  const db = {} as unknown as SqlDatabase;
  const seen: string[] = [];
  let after: string | undefined;
  let latestFlags: boolean[] = [];
  for (let page = 0; page < 10; page++) {
    const result = listV3Blocks(db, image, {
      ...(after === undefined ? {} : { after }),
    }) as {
      blocks: { version: string; latest: boolean }[];
      truncated: boolean;
      next?: string;
    };
    seen.push(...result.blocks.map((block) => block.version));
    latestFlags = result.blocks.map((block) => block.latest);
    if (!result.truncated) break;
    expect(result.next).toBeDefined();
    after = result.next;
    expect(page).toBeLessThan(9);
  }
  expect(seen).toEqual(Array.from({ length: 24 }, (_v, i) => `1.0.${i}`));
  expect(latestFlags.at(-1)).toBe(true);
  expect(latestFlags.slice(0, -1).every((flag) => flag === false)).toBe(true);
}, 30_000);

test("an exists re-registration checkpoints and restarts cleanly", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect((await run(register("reg-1", manifest))).status).toBe(200);
  const again = await run(register("reg-2", manifest));
  expect(again.status).toBe(200);
  expect(again.body.result).toMatchObject({ status: "exists" });
  let more = true;
  while (more) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    more = (reply.body as { value: { more: boolean } }).value.more;
  }
  f.restart(true);
  const listed = await run(list("list-after-exists"));
  expect(listed.status).toBe(200);
  expect(((listed.body.result as Json).blocks as Json[])[0]).toMatchObject({
    id: "example.org/hello",
    version: "1.0.0",
  });
}, 30_000);

test("registered blocks survive a checkpoint and restart", async () => {
  const { f, run } = await open();
  using _db = f.db;
  expect((await run(register("reg-1", manifest))).status).toBe(200);
  let more = true;
  while (more) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    more = (reply.body as { value: { more: boolean } }).value.more;
  }
  f.restart(true);
  const listed = await run(list("list-after-restart"));
  expect(listed.status).toBe(200);
  const block0 = ((listed.body.result as Json).blocks as Json[])[0]!;
  expect(block0).toMatchObject({ id: "example.org/hello" });
  expect(typeof block0.digest).toBe("string");
  expect(block0.digest).toMatch(/^sha256:/);
}, 30_000);
