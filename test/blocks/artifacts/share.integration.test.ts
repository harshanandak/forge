import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openArtifactRequests } from "../../../src/assembly/artifact-requests.ts";
import type { DeviceConnection } from "../../../src/assembly/artifact-transfer/connect.ts";
import { MESSAGE_BYTES } from "../../../src/assembly/artifact-transfer/format.ts";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { artifactDevice, FETCH, printed, SHARE } from "./artifact-device.ts";

setDefaultTimeout(60_000);
const deviceKeys = new Map(
  ["laptop", "phone"].map((id) => {
    const { publicKey } = generateKeyPairSync("ed25519");
    return [id, publicKey] as const;
  }),
);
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
const both = [SHARE, FETCH];
async function receiver(body: string, connectDevice = serving(body)) {
  const device = artifactDevice(join(base, "receiver"), { connectDevice });
  await device.install(both);
  return device;
}
async function holder(effects = both, id = randomUUID()) {
  const device = artifactDevice(base, { id });
  await device.install(effects);
  const peers = [...deviceKeys].map(([nodeId, publicKey]) => {
    const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
    return { nodeId, role: "worker", publicKeyPem };
  });
  writeMeshNodeConfig(device.deviceRoot, { v: 1, peers });
  return device;
}

test("a file moves between two installed blocks, survives a cut, and stops when withdrawn", async () => {
  const id = randomUUID();
  const desktop = await holder(both, id);
  const records = LocalState.deviceRecords(desktop.deviceRoot);
  const requests = openArtifactRequests(desktop.deviceRoot, records);
  let pieces = 0;
  let cutAt = Infinity;
  const connectAs =
    (nodeId: string): DeviceConnection =>
    (_device, signal, use) =>
      use({
        async exchange(request) {
          if (++pieces === cutAt) throw new Error("cut");
          const publicKey = deviceKeys.get(nodeId)!;
          const peer = { nodeId, role: "worker", publicKey } as const;
          return await requests.handle(request, peer, signal);
        },
      });
  const [laptop, phone] = ["laptop", "phone"].map((name) =>
    artifactDevice(join(base, name), { id, connectDevice: connectAs(name) }),
  );
  await laptop!.install(both);
  await phone!.install(both);
  try {
    const bytes = randomBytes(2 * MESSAGE_BYTES);
    desktop.write("shot one.png", bytes);
    const { artifact } = await desktop.ok("artifact", "put", "shot one.png");
    const offer = ["artifact", "offer", artifact.id, "--to", "laptop"];
    const { command } = await desktop.ok(...offer, "--from", "desktop");
    const fetch = printed(command);
    const notOffered = "The other device does not offer this artifact";
    expect(await phone!.refused(...fetch)).toContain(notOffered);
    pieces = 0;
    cutAt = 2;
    expect(await laptop!.refused(...fetch)).toMatch(/connection .* was lost/);
    cutAt = Infinity;
    for (const device of [phone!, laptop!]) {
      expect(device.stored()).toEqual([]);
      expect(await device.ok("artifact", "list")).toMatchObject({ total: 0 });
    }
    const copy = await laptop!.ok(...fetch);
    expect(copy).toMatchObject({
      created: true,
      artifact: { name: "shot one.png", digest: artifact.digest },
    });
    await laptop!.ok("artifact", "get", copy.artifact.id, "copy.png");
    expect(bytes.equals(laptop!.read("copy.png"))).toBe(true);
    pieces = 0;
    expect(await laptop!.ok(...fetch)).toMatchObject({ created: false });
    expect(pieces).toBe(0);
    await laptop!.ok("artifact", "delete", copy.artifact.id);
    await desktop.ok("artifact", "withdraw", artifact.id);
    expect(await laptop!.refused(...fetch)).toContain(notOffered);
    expect(laptop!.stored()).toEqual([]);
  } finally {
    requests.close();
    await records.close();
  }
});

test("without a device connection a fetch is refused and nothing is kept", async () => {
  const p = await holder();
  const digest = digestOf("plain words");
  expect(await p.refused("artifact", "fetch", digest, "desktop", "a.txt")).toBe(
    "UNAVAILABLE: Device connections are off on this device, so nothing was fetched",
  );
  expect(p.stored()).toEqual([]);
  expect(await p.rows()).toEqual([]);
});

test("an offered file over 16 MiB is refused and nothing is kept", async () => {
  const digest = digestOf("plain words");
  const head = Buffer.from(`forge-artifact/1 ${digest} 16777217\nplain`);
  const p = await receiver("", (_device, _signal, use) =>
    use({ exchange: () => Promise.resolve(head) }),
  );
  expect(await p.refused("artifact", "fetch", digest, "desktop", "a.bin")).toBe(
    "LIMIT_EXCEEDED: The other device holds more bytes than one download may carry. Nothing was stored.",
  );
  expect(p.stored()).toEqual([]);
  expect(await p.rows()).toEqual([]);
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
  const name = "-it's 100% (ok)!~ a+b ü\u0340$x&.txt";
  const p = await holder();
  p.write(name, "plain words");
  const put = ["artifact", "put", `./${name}`, "--classification", "team"];
  const { artifact } = await p.ok(...put);
  const offer = ["artifact", "offer", artifact.id, "--to", "laptop"];
  const { command } = await p.ok(...offer, "--from", "my desktop");
  expect(command).toMatch(/^[\w.:+/ -]+$/);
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
    ...["../a.txt", "/a.txt", "a//b", "a/./b", "C:a.txt", "a+5Cb", "+00", "+"],
    ...["nul.txt", "a.", ".git/config", "a/.Forge/x", "./", "a".repeat(4097)],
    ...["a\u001f.txt", "a\u007f.txt", "a\u009f.txt"],
  ])
    expect(
      await p.refused(
        ...["artifact", "fetch", digestOf("plain words"), "desktop", name],
      ),
    ).toStartWith("INPUT_INVALID: Use the device and the name as");
  expect(asked).toEqual([]);
});

test("put and fetch refuse control characters U+001F, U+007F and U+009F", async () => {
  const p = await receiver("plain words");
  for (const name of ["a\u001f.txt", "a\u007f.txt", "a\u009f.txt"]) {
    expect(await p.refused("artifact", "put", name)).toBe(
      "INPUT_INVALID: The path must be a path inside the project without control characters or reserved names",
    );
    expect(
      await p.refused(
        ...["artifact", "fetch", digestOf("plain words"), "desktop", name],
      ),
    ).toStartWith("INPUT_INVALID: Use the device and the name as");
  }
  expect(p.stored()).toEqual([]);
  expect(await p.rows()).toEqual([]);
  expect(asked).toEqual([]);
});

test("put, offer and fetch accept U+00A0 and non-English letters", async () => {
  const p = await holder();
  for (const name of ["a\u00a0b.txt", "café.txt"]) {
    p.write(name, `body of ${name}`);
    const { artifact } = await p.ok("artifact", "put", name);
    const offer = ["artifact", "offer", artifact.id, "--to", "laptop"];
    const { command } = await p.ok(...offer, "--from", "desktop");
    const other = await receiver(`body of ${name}`);
    expect(await other.ok(...printed(command))).toMatchObject({
      created: true,
      artifact: { name, mediaType: "text/plain" },
    });
  }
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

test("a fetch whose time runs out is not listed and leaves no bytes", async () => {
  let late = 0;
  const now = Date.now;
  const answer = serving("plain words");
  const p = await receiver("", (device, signal, use) => {
    late = 200_000;
    return answer(device, signal, use);
  });
  const clock = spyOn(Date, "now").mockImplementation(() => now() + late);
  try {
    expect(
      await p.code(
        ...["artifact", "fetch", digestOf("plain words"), "desktop", "a.txt"],
      ),
    ).toBe("INVOCATION_TIMEOUT");
    expect(asked).toEqual(["desktop"]);
    expect(await p.ok("artifact", "list")).toMatchObject({ total: 0 });
    expect(p.stored()).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

test("a record left unsettled is not listed, and the next fetch clears it", async () => {
  const p = await receiver("plain words");
  p.write("old.txt", "old words");
  await p.ok("artifact", "put", "old.txt");
  const [old] = await p.rows();
  await p.edit(old!.id as string, (row) => ({
    ...row,
    state: "pending",
    expiresAt: 1,
  }));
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
