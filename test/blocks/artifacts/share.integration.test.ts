import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { FETCH, installedDevice, printed, SHARE } from "./share-device.ts";

setDefaultTimeout(60_000);
const digestOf = (body: string) =>
  `sha256:${createHash("sha256").update(body).digest("hex")}`;
let base: string;
let asked: string[];
beforeEach(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "sharing-")));
  asked = [];
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const serving =
  (body: string): DeviceConnection =>
  (device, _signal, use) => {
    asked.push(device);
    const reply = `forge-artifact/1 ${digestOf(body)} ${Buffer.byteLength(body)}\n${body}`;
    return use({ exchange: () => Promise.resolve(Buffer.from(reply)) });
  };
const receiver = (body: string) =>
  installedDevice(join(base, "receiver"), randomUUID(), serving(body));
async function holder(effects?: readonly string[]) {
  const device = await installedDevice(base, randomUUID(), undefined, effects);
  const peers = ["laptop", "phone"].map((nodeId) => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
    return { nodeId, role: "worker", publicKeyPem };
  });
  writeMeshNodeConfig(device.deviceRoot, { v: 1, peers });
  return device;
}

test("two installed blocks share a file over a verified connection, cut, repeated, withdrawn or not offered", () => {
  const script = fileURLToPath(new URL("./share-cases.ts", import.meta.url));
  const result = spawnSync("node", [script], {
    encoding: "utf8",
    timeout: 55_000,
    windowsHide: true,
  });
  expect(result.stdout + result.stderr).toBe("done\n");
  expect(result.status).toBe(0);
});

test("an artifact is offered to several devices, listed, and withdrawn from one or all", async () => {
  const p = await holder();
  p.write("a.txt", "plain words");
  const { artifact } = await p.ok("artifact", "put", "a.txt");
  const offer = ["artifact", "offer", artifact.id, "--from", "desktop"];
  expect(await p.refused(...offer, "--to", "tablet")).toContain(
    'does not know a device named "tablet"',
  );
  expect(await p.ok("artifact", "offers")).toMatchObject({ offers: [] });
  await p.ok(...offer, "--to", "laptop", "--to", "phone");
  const listed = async () => (await p.ok("artifact", "offers")).offers;
  expect(await listed()).toMatchObject([
    { id: artifact.id, name: "a.txt", devices: ["laptop", "phone"] },
  ]);
  const withdraw = ["artifact", "withdraw", artifact.id];
  expect(await p.ok(...withdraw, "--device", "phone")).toMatchObject({
    withdrawn: true,
  });
  expect(await listed()).toMatchObject([{ devices: ["laptop"] }]);
  expect(await p.ok(...withdraw)).toMatchObject({ withdrawn: true });
  expect(await p.ok(...withdraw)).toMatchObject({ withdrawn: false });
  expect(await listed()).toEqual([]);
  expect(await p.refused("artifact", "withdraw", "art-0")).toContain(
    "NOT_FOUND: No such artifact in this project",
  );
});

test("the printed command needs no quotes in any shell and keeps the exact name and label", async () => {
  const name = "-it's 100% (ok)!~ ü$x&.txt";
  const p = await holder();
  p.write(name, "plain words");
  const put = ["artifact", "put", `./${name}`, "--classification", "team"];
  const { artifact } = await p.ok(...put);
  const offer = ["artifact", "offer", artifact.id, "--to", "laptop"];
  const { command } = await p.ok(...offer, "--from", "my desktop");
  expect(command).toMatch(/^[\w.:%/ -]+$/);
  const other = await receiver("plain words");
  expect(await other.ok(...printed(command))).toMatchObject({
    created: true,
    artifact: { name, mediaType: "text/plain", classification: "team" },
  });
  expect(asked).toEqual(["my desktop"]);
});

test("a name that put would refuse is refused before connecting", async () => {
  const p = await receiver("plain words");
  for (const name of [
    ...["../a.txt", "/a.txt", "a//b", "a/./b", "C:a.txt", "a%5Cb", "%00", "%"],
    ...["nul.txt", "a.", ".git/config", "a/.Forge/x", "./", "a".repeat(4097)],
  ])
    expect(
      await p.refused(
        ...["artifact", "fetch", digestOf("plain words"), "desktop", name],
      ),
    ).toStartWith("INPUT_INVALID: Use the device and the name as");
  expect(asked).toEqual([]);
});

test("a fetch reports what the secret check found in the words of put", async () => {
  const body = "Written by someone@example.com";
  const p = await receiver(body);
  const fetch = ["artifact", "fetch", digestOf(body), "desktop", "a.txt"];
  expect(await p.ok(...fetch)).toMatchObject({
    created: true,
    scanned: true,
    personalData: true,
    notice: "It contains an email address or phone number.",
  });
});

test("content kept by put is not fetched again under another name", async () => {
  const p = await receiver("plain words");
  p.write("mine.txt", "plain words");
  const { artifact } = await p.ok("artifact", "put", "mine.txt");
  const digest = digestOf("plain words");
  expect(
    (await p.ok("artifact", "fetch", digest, "desktop", "b.txt")) as unknown,
  ).toEqual({
    artifact,
    created: false,
    notice: "This device already holds this content, so nothing was fetched.",
  });
  expect(asked).toEqual([]);
  expect(p.stored()).toHaveLength(1);
});

test("a fetch whose record cannot be written leaves no bytes", async () => {
  const p = await receiver("plain words");
  const put = Reflect.get(StateOwner.prototype, "put");
  let failed = 0;
  StateOwner.prototype.put = function (...args) {
    if (String(args[1]).startsWith("artifact:")) {
      failed++;
      throw new Error("disk full");
    }
    return put.apply(this, args);
  };
  try {
    await p.refused(
      ...["artifact", "fetch", digestOf("plain words"), "desktop", "a.txt"],
    );
  } finally {
    StateOwner.prototype.put = put;
  }
  expect(failed).toBe(1);
  expect(p.stored()).toEqual([]);
  expect(await p.ok("artifact", "list")).toMatchObject({ total: 0 });
});

test("a fetch stopped before it was settled is not listed, and the next fetch clears it", async () => {
  const p = await receiver("plain words");
  p.write("old.txt", "old words");
  await p.ok("artifact", "put", "old.txt");
  await p.rows((row) => ({ ...row, state: "pending", expiresAt: 1 }));
  const [left] = p.stored();
  expect(await p.ok("artifact", "list")).toMatchObject({ total: 0 });
  await p.ok(
    ...["artifact", "fetch", digestOf("plain words"), "desktop", "a.txt"],
  );
  expect(await p.rows()).toMatchObject([{ name: "a.txt" }]);
  expect(p.stored()).not.toContain(left!);
});

test("sharing and fetching each need their own grant, and the other commands need neither", async () => {
  const p = await holder([]);
  p.write("a.txt", "plain words");
  const { artifact } = await p.ok("artifact", "put", "a.txt");
  expect(await p.ok("artifact", "list")).toMatchObject({ total: 1 });
  await p.ok("artifact", "get", artifact.id, "copy.txt");
  for (const [effect, ...argv] of [
    [SHARE, "offer", artifact.id, "--to", "laptop", "--from", "desktop"],
    [SHARE, "offers"],
    [SHARE, "withdraw", artifact.id],
    [FETCH, "fetch", artifact.digest, "desktop", "a.txt"],
  ] as const) {
    const refused = await p.run("artifact", ...argv);
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "GRANT_REQUIRED" },
    });
    expect(JSON.stringify(refused)).toContain(effect);
  }
  await p.ok("artifact", "delete", artifact.id);
});

test("an agent can offer, list, withdraw and fetch once the effects are granted", async () => {
  const p = await holder();
  p.write("a.txt", "plain words");
  const { artifact } = await p.ok("artifact", "put", "a.txt");
  for (const argv of [
    ["offer", artifact.id, "--to", "laptop", "--from", "desktop"],
    ["offers"],
    ["withdraw", artifact.id],
    ["fetch", artifact.digest, "desktop", "a.txt"],
  ])
    expect(await p.call("agent", ["artifact", ...argv])).toMatchObject({
      ok: true,
    });
});
