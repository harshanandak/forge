import { afterEach, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import * as durableIo from "../../src/adapters/fs/durable-io.ts";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import {
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import {
  resolvePinnedPeer,
  validateMeshNodeConfig,
} from "../../src/contract/mesh-config.ts";

const posix = process.platform !== "win32";
const roots: string[] = [];
function sandbox() {
  const base = mkdtempSync(join(tmpdir(), "mesh-identity-"));
  roots.push(base);
  const root = join(base, "device");
  return { base, root, file: join(root, "mesh", "node-key.pem") };
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
async function refusal(run: () => unknown): Promise<ForgeFailure> {
  try {
    await run();
  } catch (error) {
    expect(error instanceof ForgeFailure).toBe(true);
    return error as ForgeFailure;
  }
  throw new Error("expected a refusal");
}
const pkcs8 = { format: "pem", type: "pkcs8" } as const;
const edPem = () =>
  generateKeyPairSync("ed25519").privateKey.export(pkcs8).toString();
const secretOf = (pem: string) => pem.split("\n")[1] ?? "";
function shown(value: unknown): string {
  return [
    value instanceof Error ? `${value.stack}${value.message}` : "",
    JSON.stringify(value),
    JSON.stringify({ ...(value as object) }),
    inspect(value, { depth: null, showHidden: true, getters: true }),
    Bun.inspect(value),
  ].join("\n");
}

test("read creates nothing before the first key", () => {
  const { base, root } = sandbox();
  expect(meshIdentity(root).read()).toBeUndefined();
  expect(readdirSync(base)).toEqual([]);
}, 20_000);

test("acquire makes one Ed25519 key and every later call returns it", async () => {
  const { root, file } = sandbox();
  const first = await meshIdentity(root).acquire();
  const saved = readFileSync(file);
  const later = [
    await meshIdentity(root).acquire(),
    meshIdentity(root).read()!,
  ];
  expect(first.privateKey.asymmetricKeyType).toBe("ed25519");
  for (const key of later) {
    expect(key.publicKeyPem()).toBe(first.publicKeyPem());
    const data = Buffer.from("proof");
    const signature = sign(null, data, key.privateKey);
    expect(
      verify(null, data, createPublicKey(first.publicKeyPem()), signature),
    ).toBe(true);
  }
  expect(readFileSync(file).equals(saved)).toBe(true);
  expect(readdirSync(join(root, "mesh"))).toEqual(["node-key.pem"]);
}, 20_000);

for (const keyFirst of [true, false])
  test(`a new device folder holds both files when the ${keyFirst ? "key" : "settings"} came first`, async () => {
    const { root } = sandbox();
    if (keyFirst) await meshIdentity(root).acquire();
    writeMeshNodeConfig(root, { v: 1, nodeId: "self" });
    const key = await meshIdentity(root).acquire();
    expect(readMeshNodeConfig(root).nodeId).toBe("self");
    expect(meshIdentity(root).read()?.publicKeyPem()).toBe(key.publicKeyPem());
  }, 20_000);

test("another device can pin the public key unchanged", async () => {
  const key = await meshIdentity(sandbox().root).acquire();
  const publicKeyPem = key.publicKeyPem();
  const config = validateMeshNodeConfig({
    v: 1,
    enabled: true,
    role: "hub",
    nodeId: "self",
    peers: [{ nodeId: "other", role: "worker", publicKeyPem }],
  });
  expect(config.peers[0]?.publicKeyPem).toBe(publicKeyPem);
  expect(resolvePinnedPeer(config, "other")?.publicKey.type).toBe("public");
}, 20_000);

for (const [label, content] of Object.entries<() => string>({
  empty: () => "",
  damaged: () => edPem().replace("MC4", "MC5"),
  "the wrong type": () =>
    generateKeyPairSync("x25519").privateKey.export(pkcs8).toString(),
  "a public key": () =>
    createPublicKey(createPrivateKey(edPem()))
      .export({ format: "pem", type: "spki" })
      .toString(),
  "followed by other data": () => `${edPem()}extra`,
  oversized: () => edPem().padEnd(1_048_577, "\n"),
}))
  test(`a key file that is ${label} is refused and left unchanged`, async () => {
    const { base, root, file } = sandbox();
    await meshIdentity(root).acquire();
    const bad = content();
    writeFileSync(file, bad);
    for (const run of [
      () => meshIdentity(root).read(),
      () => meshIdentity(root).acquire(),
    ]) {
      const failure = await refusal(run);
      expect(failure.error.code).toBe("ACCOUNT_INTEGRITY");
      expect(failure.error.message).toContain("mesh key");
      const text = shown(failure);
      expect(text.includes(base)).toBe(false);
      expect(bad !== "" && text.includes(secretOf(bad))).toBe(false);
    }
    expect(readFileSync(file, "utf8") === bad).toBe(true);
  }, 20_000);

test("a folder in place of the key file is refused and kept", async () => {
  const { root, file } = sandbox();
  await meshIdentity(root).acquire();
  rmSync(file);
  mkdirSync(file);
  await refusal(() => meshIdentity(root).acquire());
  expect(statSync(file).isDirectory()).toBe(true);
}, 20_000);

test.skipIf(!posix)(
  "a key or folder open to others, or a linked key, is refused and kept",
  async () => {
    const { base, root, file } = sandbox();
    await meshIdentity(root).acquire();
    const saved = readFileSync(file);
    const folder = join(root, "mesh");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    for (const [path, open, closed] of [
      [file, 0o644, 0o600],
      [folder, 0o755, 0o700],
    ] as const) {
      chmodSync(path, open);
      for (const run of [
        () => meshIdentity(root).read(),
        () => meshIdentity(root).acquire(),
      ]) {
        const { error } = await refusal(run);
        expect(error.message).toContain("open to others");
        expect(JSON.stringify(error)).not.toContain(base);
      }
      chmodSync(path, closed);
    }
    expect(readFileSync(file).equals(saved)).toBe(true);
    const other = join(base, "other");
    writeFileSync(other, saved, { mode: 0o600 });
    rmSync(file);
    symlinkSync(other, file);
    await refusal(() => meshIdentity(root).acquire());
    expect(readFileSync(other).equals(saved)).toBe(true);
  },
  20_000,
);

test.skipIf(!posix)(
  "a device folder that others can change is refused before a key is made or used",
  async () => {
    const { root, file } = sandbox();
    mkdirSync(root);
    chmodSync(root, 0o777);
    await refusal(() => meshIdentity(root).acquire());
    expect(existsSync(join(root, "mesh"))).toBe(false);
    chmodSync(root, 0o755);
    await meshIdentity(root).acquire();
    const saved = readFileSync(file);
    chmodSync(root, 0o777);
    for (const run of [
      () => meshIdentity(root).read(),
      () => meshIdentity(root).acquire(),
    ])
      expect((await refusal(run)).error.message).toContain("open to others");
    expect(readFileSync(file).equals(saved)).toBe(true);
  },
  20_000,
);

test.skipIf(posix)(
  "reading refuses a folder open to others without changing its access",
  async () => {
    const { root, file } = sandbox();
    await meshIdentity(root).acquire();
    rmSync(file);
    const folder = join(root, "mesh");
    const native = windowsPrivateFiles();
    native.protect(
      folder,
      `D:P(A;OICI;FA;;;${native.sid})(A;OICI;FR;;;S-1-5-32-545)`,
    );
    const before = native.read(folder);
    await refusal(() => meshIdentity(root).read());
    expect(native.read(folder)).toBe(before);
  },
  20_000,
);

test("a key whose save could not be confirmed is an error, not a success", async () => {
  const { root, file } = sandbox();
  const rename = durableIo.replaceDurable;
  const spy = spyOn(durableIo, "replaceDurable").mockImplementation(
    (from, to) => {
      rename(from, to);
      if (to === file) throw new Error("directory sync failed");
    },
  );
  try {
    await refusal(() => meshIdentity(root).acquire());
  } finally {
    spy.mockRestore();
  }
  expect(meshIdentity(root).read()).toBeDefined();
}, 20_000);

test("the private key is absent from every printed form", async () => {
  const { root, file } = sandbox();
  const key = await meshIdentity(root).acquire();
  const secret = secretOf(readFileSync(file, "utf8"));
  const { d } = key.privateKey.export({ format: "jwk" });
  for (const value of [key, { key }, meshIdentity(root)]) {
    const text = shown(value);
    expect(text.includes(secret)).toBe(false);
    expect(text.includes(d!)).toBe(false);
  }
  expect(Object.keys(key)).toEqual([]);
}, 20_000);

test("a failed save names no path or key and releases the lock", async () => {
  const { base, root, file } = sandbox();
  let secret = "";
  const rename = durableIo.replaceDurable;
  const spy = spyOn(durableIo, "replaceDurable").mockImplementation(
    (from, to) => {
      if (to !== file) return rename(from, to);
      secret = secretOf(readFileSync(from, "utf8"));
      throw new Error(`cannot rename ${from} ${secret}`);
    },
  );
  try {
    const text = shown(await refusal(() => meshIdentity(root).acquire()));
    expect(secret.length).toBeGreaterThan(40);
    expect(text.includes(secret) || text.includes(base)).toBe(false);
  } finally {
    spy.mockRestore();
  }
  expect(readdirSync(join(root, "mesh"))).toEqual([]);
  await meshIdentity(root).acquire();
  expect(existsSync(file)).toBe(true);
}, 20_000);

test("two processes starting at once end with one key", async () => {
  const racer = fileURLToPath(
    new URL("./mesh-identity-racer.ts", import.meta.url),
  );
  for (let round = 0; round < 5; round++) {
    const { base, root } = sandbox();
    const go = join(base, "go");
    const ready = ["a", "b"].map((name) => join(base, name));
    const finished = Promise.all(
      ready.map(
        (path) =>
          new Promise<string>((resolve, reject) => {
            const child = spawn("node", [racer, root, path, go], {
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
              timeout: 20_000,
            });
            let out = "";
            let err = "";
            child.stdout.on("data", (chunk) => (out += String(chunk)));
            child.stderr.on("data", (chunk) => (err += String(chunk)));
            child.on("error", reject);
            child.on("close", (code) =>
              code === 0 ? resolve(out) : reject(new Error(err)),
            );
          }),
      ),
    );
    void finished.catch(() => undefined);
    const deadline = Date.now() + 15_000;
    while (!ready.every((path) => existsSync(path)) && Date.now() < deadline)
      await Bun.sleep(5);
    expect(ready.every((path) => existsSync(path))).toBe(true);
    writeFileSync(go, "");
    const [left, right] = await finished;
    expect(left).toContain("BEGIN PUBLIC KEY");
    expect(right).toBe(left);
    expect(meshIdentity(root).read()?.publicKeyPem()).toBe(left);
  }
}, 120_000);
