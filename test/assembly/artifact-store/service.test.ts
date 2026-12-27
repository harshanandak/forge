import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createArtifactStoreService,
  MAX_ARTIFACT_BYTES,
  type ArtifactStoreService,
} from "../../../src/assembly/artifact-store-service.ts";

const posixTest = process.platform === "win32" ? test.skip : test;
const effects = ["artifact-store:read", "artifact-store:write"];
const digestOf = (bytes: Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
const data = bytes.toString("base64");
const options = { expectedDigest: digestOf(bytes), maxBytes: 100 };
let deviceRoot: string;

beforeEach(() => {
  deviceRoot = realpathSync(mkdtempSync(join(tmpdir(), "artifact-service-")));
});
afterEach(() => rmSync(deviceRoot, { recursive: true, force: true }));

function service(
  owner: Partial<Parameters<typeof createArtifactStoreService>[1]> = {},
  scope: Partial<Parameters<typeof createArtifactStoreService>[0]> = {},
): ArtifactStoreService {
  return createArtifactStoreService(
    {
      op: "probe.run",
      effects,
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
      processContainment: "supervised",
      ...scope,
    },
    {
      deviceRoot,
      namespace: "example.org/one",
      project: "project-one",
      cloudBound: false,
      ...owner,
    },
  );
}
const code = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
  return "RESOLVED";
};

posixTest(
  "binary bytes round-trip, then delete leaves nothing",
  async () => {
    const store = service();
    const key = randomUUID();
    expect(await store.put(key, data, options)).toEqual({
      digest: options.expectedDigest,
      size: bytes.length,
      created: true,
    });
    expect(await store.stat(key)).toEqual({ size: bytes.length });
    expect(await store.get(key, options)).toEqual({ size: bytes.length, data });
    expect(await store.delete(key)).toBe(true);
    expect(await store.stat(key)).toBeUndefined();
    expect(await store.delete(key)).toBe(false);
  },
  5000,
);

for (const [label, other] of [
  ["block", { namespace: "example.org/two" }],
  ["project", { project: "project-two" }],
] as const)
  posixTest(
    `another ${label} cannot see, read or delete the bytes`,
    async () => {
      const key = randomUUID();
      await service().put(key, data, options);
      const stranger = service(other);
      expect(await stranger.stat(key)).toBeUndefined();
      expect(await code(() => stranger.get(key, options))).toBe("NOT_FOUND");
      expect(await stranger.delete(key)).toBe(false);
      expect(await service().stat(key)).toEqual({ size: bytes.length });
    },
    5000,
  );

posixTest(
  "a wrong digest is refused on write and on read",
  async () => {
    const store = service();
    const key = randomUUID();
    const wrong = { ...options, expectedDigest: digestOf(Buffer.from("x")) };
    expect(await code(() => store.put(key, data, wrong))).toBe("VERIFY_FAILED");
    expect(await store.stat(key)).toBeUndefined();
    await store.put(key, data, options);
    expect(await code(() => store.get(key, wrong))).toBe("VERIFY_FAILED");
  },
  5000,
);

posixTest(
  "a read or write without a digest is refused",
  async () => {
    const store = service();
    const key = randomUUID();
    await store.put(key, data, options);
    const missing = { maxBytes: 100 } as typeof options;
    expect(await code(() => store.get(key, missing))).toBe("INPUT_INVALID");
    expect(await code(() => store.put(key, data, missing))).toBe(
      "INPUT_INVALID",
    );
  },
  5000,
);

posixTest(
  "a caller limit is enforced on write and on read",
  async () => {
    const store = service();
    const key = randomUUID();
    const small = { ...options, maxBytes: bytes.length - 1 };
    expect(await code(() => store.put(key, data, small))).toBe(
      "LIMIT_EXCEEDED",
    );
    await store.put(key, data, options);
    expect(await code(() => store.get(key, small))).toBe("LIMIT_EXCEEDED");
  },
  5000,
);

posixTest(
  "a block cannot raise the service size cap",
  async () => {
    const large = Buffer.alloc(MAX_ARTIFACT_BYTES + 1);
    const run = () =>
      service().put(randomUUID(), large.toString("base64"), {
        expectedDigest: digestOf(large),
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
    expect(await code(run)).toBe("LIMIT_EXCEEDED");
  },
  20_000,
);

posixTest(
  "text that is not exact base64 is refused",
  async () => {
    for (const bad of ["not base64!", `${data}\n`, 7 as unknown as string])
      expect(await code(() => service().put(randomUUID(), bad, options))).toBe(
        "INPUT_INVALID",
      );
  },
  5000,
);

posixTest(
  "each method needs its own declared effect",
  async () => {
    const key = randomUUID();
    const reader = service({}, { effects: ["artifact-store:read"] });
    const writer = service({}, { effects: ["artifact-store:write"] });
    for (const run of [
      () => reader.put(key, data, options),
      () => reader.delete(key),
      () => writer.get(key, options),
      () => writer.stat(key),
    ])
      expect(await code(run)).toBe("EFFECT_UNDECLARED");
  },
  5000,
);

posixTest(
  "a cloud-bound project is refused and writes nothing",
  async () => {
    const store = service({ cloudBound: true });
    const key = randomUUID();
    for (const run of [
      () => store.put(key, data, options),
      () => store.get(key, options),
      () => store.stat(key),
      () => store.delete(key),
    ])
      expect(await code(run)).toBe("UNAVAILABLE");
    expect(readdirSync(deviceRoot)).toEqual([]);
  },
  5000,
);

posixTest(
  "a project without an identity is refused",
  async () => {
    const store = service({ project: undefined });
    expect(await code(() => store.stat(randomUUID()))).toBe("CONTEXT_MISSING");
  },
  5000,
);

posixTest(
  "a cancelled call writes nothing",
  async () => {
    const store = service({}, { signal: AbortSignal.abort() });
    expect(await code(() => store.put(randomUUID(), data, options))).toBe(
      "SERVICE_EXPIRED",
    );
    expect(readdirSync(deviceRoot)).toEqual([]);
  },
  5000,
);

test("Windows is refused clearly", async () => {
  const store = service({ platform: "win32" });
  expect(await code(() => store.stat(randomUUID()))).toBe("UNAVAILABLE");
}, 5000);
