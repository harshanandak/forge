import { acquireSqliteLock } from "../../src/adapters/store-sqlite/index.ts";
import { test, expect, setDefaultTimeout, afterEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { homeMachine } from "../../src/assembly/serve/home-machine.ts";
setDefaultTimeout(30000);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function setup() {
  const parent = mkdtempSync(join(tmpdir(), "forge-machine-"));
  roots.push(parent);
  const root = join(parent, "device");
  return { root, file: join(root, "device-access", "home.json") };
}
const target = { origin: "https://example.org", project: "sample" };
const pin = {
  ...target,
  signingPublicKey: Buffer.alloc(32, 1).toString("base64url"),
  ownerPrincipalId: "owner",
  nonce: "a".repeat(64),
  expiresAt: Date.now() + 60000,
};
test("concurrent starts share one machine and only the first approved owner wins", async () => {
  const { root, file } = setup();
  const [a, b] = await Promise.all([
    homeMachine(root, target),
    homeMachine(root, target),
  ]);
  expect(a.deviceKeyId).toBe(b.deviceKeyId);
  expect(a.signingPublicKey).toBeUndefined();
  await a.commit(pin);
  await expect(b.commit({ ...pin, ownerPrincipalId: "other" })).rejects.toThrow(
    "normal terminal",
  );
  const next = await homeMachine(root, target);
  expect(next.deviceKeyId).toBe(a.deviceKeyId);
  expect(next.signingPublicKey).toBe(pin.signingPublicKey);
  await next.commit({ ...pin, nonce: "b".repeat(64) });
  expect(readFileSync(file, "utf8")).not.toContain('"owner"');
  for (const change of [{ origin: "https://other.org" }, { project: "other" }])
    await expect(homeMachine(root, { ...target, ...change })).rejects.toThrow(
      "normal terminal",
    );
  await expect(
    next.commit({
      ...pin,
      signingPublicKey: Buffer.alloc(32, 2).toString("base64url"),
    }),
  ).rejects.toThrow("normal terminal");
});
test("a reopened machine retains spent nonces through clock tolerance", async () => {
  const { root, file } = setup();
  let now = 1000;
  const open = () => homeMachine(root, target, () => now);
  const first = await open(),
    other = await open();
  const grant = { ...pin, expiresAt: 61000 };
  await first.commit(grant);
  await expect(other.commit(grant)).rejects.toThrow("already used");
  now = 120999;
  const reopened = await open();
  await expect(reopened.commit(grant)).rejects.toMatchObject({
    error: {
      code: "HOME_START_REFUSED",
      message: "This Home approval was already used. Request a new approval.",
    },
  });
  await reopened.commit({ ...grant, nonce: "b".repeat(64), expiresAt: 180000 });
  expect(readFileSync(file, "utf8")).toContain(grant.nonce);
  now++;
  await expect(reopened.commit(grant)).rejects.toThrow("expired");
  await reopened.commit({ ...grant, nonce: "c".repeat(64), expiresAt: 180000 });
  expect(readFileSync(file, "utf8")).not.toContain(grant.nonce);
});
test("a damaged machine record is never replaced", async () => {
  const { root, file } = setup();
  await homeMachine(root, target);
  for (const text of [
    "{",
    readFileSync(file, "utf8").replace(/"deviceKeyId":"./, '"deviceKeyId":"!'),
  ]) {
    writeFileSync(file, text);
    await expect(homeMachine(root, target)).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(text);
  }
});

function contender(root: string, crash = false) {
  return Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { homeMachine } from "./src/assembly/serve/home-machine.ts";
    const machine = await homeMachine(process.env.FORGE_DEVICE_ROOT, ${JSON.stringify(target)}, () => {
      if (${crash}) process.exit(73);
      return Date.now();
    });
    console.log("ready");
    await Bun.stdin.text();
    try {
      await machine.commit(${JSON.stringify(pin)});
    } catch (error) {
      if (!error.message.includes("already used")) throw error;
      process.exit(42);
    }
  `,
    ],
    {
      env: {
        ...process.env,
        HOME: root,
        FORGE_HOME: root,
        FORGE_DEVICE_ROOT: root,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
}
test("a hard exit during commit and an abandoned legacy lock folder allow reopening", async () => {
  const { root, file } = setup();
  const first = await homeMachine(root, target);
  const child = contender(root, true);
  await child.stdin.end();
  expect(await child.exited).toBe(73);
  mkdirSync(join(root, "device-access", "lock"), { recursive: true });
  writeFileSync(join(root, "device-access", "lock", "abandoned"), "");
  expect((await homeMachine(root, target)).deviceKeyId).toBe(first.deviceKeyId);
  expect(readFileSync(file, "utf8")).not.toContain(pin.nonce);
}, 30000);
test("two processes committing one nonce together have exactly one winner", async () => {
  const { root } = setup();
  await homeMachine(root, target);
  const children = [contender(root), contender(root)];
  try {
    await Promise.all(
      children.map(async (child) => {
        const reader = child.stdout.getReader();
        const ready = await reader.read();
        reader.releaseLock();
        expect(new TextDecoder().decode(ready.value).trim()).toBe("ready");
      }),
    );
    for (const child of children) void child.stdin.end();
    const results = await Promise.all(children.map((child) => child.exited));
    expect(results.sort()).toEqual([0, 42]);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map((child) => child.exited));
  }
}, 30000);
test("a start cancelled while it takes the lock creates no machine", async () => {
  const { root, file } = setup();
  const controller = new AbortController();
  const opening = homeMachine(root, target, Date.now, controller.signal);
  controller.abort();
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(existsSync(file)).toBeFalse();
}, 30000);
test("aborting a blocked commit leaves the record and the lock against other processes untouched", async () => {
  const { root, file } = setup();
  const machine = await homeMachine(root, target);
  const before = readFileSync(file, "utf8");
  const lock = await acquireSqliteLock(
    join(root, "device-access", "home.lock.sqlite"),
    "exclusive",
  );
  try {
    const controller = new AbortController();
    const start = performance.now();
    const pending = machine.commit(pin, controller.signal);
    const opening = homeMachine(root, target, Date.now, controller.signal);
    setTimeout(() => controller.abort(), 50);
    expect(await Promise.allSettled([pending, opening])).toMatchObject([
      { status: "rejected", reason: { name: "AbortError" } },
      { status: "rejected", reason: { name: "AbortError" } },
    ]);
    await expect(machine.commit(pin, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(readFileSync(file, "utf8")).toBe(before);
    const child = contender(root);
    try {
      await child.stdin.end();
      expect(await Promise.race([child.exited, Bun.sleep(1500)])).toBe(
        undefined,
      );
    } finally {
      child.kill();
      await child.exited;
    }
  } finally {
    lock.release();
  }
}, 30000);
for (const offset of [-60000, 60000])
  test(
    "fresh approval commits exactly once at clock offset " + offset,
    async () => {
      const { root } = setup();
      const issuedAt = 100000;
      const open = () => homeMachine(root, target, () => issuedAt + offset);
      const grant = { ...pin, expiresAt: issuedAt + 60000 };
      await (await open()).commit(grant);
      await expect((await open()).commit(grant)).rejects.toThrow(
        "already used",
      );
    },
    30000,
  );
