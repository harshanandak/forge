import { expect, test } from "bun:test";
import {
  createFrameReader,
  DAEMON_MAX_FRAME_BYTES,
  daemonAddressUsable,
  daemonEndpoint,
  daemonProof,
  encodeFrame,
  parseCliRequest,
  parseReply,
  provenBy,
} from "../../src/assembly/daemon-protocol.ts";

test("frames split across chunks or sharing one chunk are each read once whole", () => {
  const reply = { v: 1, kind: "done", exitCode: 0, stdout: "héllo\n" } as const;
  const hello = { v: 1, kind: "hello", nonce: "n" } as const;
  const first = encodeFrame(hello).length;
  const bytes = Buffer.concat([encodeFrame(hello), encodeFrame(reply)]);
  const read = createFrameReader();
  expect(read(bytes.subarray(0, 2))).toEqual([]);
  expect(read(bytes.subarray(2, first + 6))).toEqual([hello]);
  expect(read(bytes.subarray(first + 6)).map(parseReply)).toEqual([reply]);
}, 5_000);

test("a frame fed in many chunks is joined once, not copied per chunk", () => {
  const message = { v: 1, kind: "hello", nonce: "x".repeat(1 << 20) } as const;
  const bytes = encodeFrame(message);
  const read = createFrameReader();
  const join = Buffer.concat;
  let joins = 0;
  Buffer.concat = ((list: readonly Uint8Array[], length?: number) => {
    joins += 1;
    return join(list, length);
  }) as typeof Buffer.concat;
  try {
    const frames: unknown[] = [];
    for (let at = 0; at < bytes.length; at += 64 * 1024)
      frames.push(...read(bytes.subarray(at, at + 64 * 1024)));
    expect(frames).toEqual([message]);
  } finally {
    Buffer.concat = join;
  }
  expect(joins).toBe(1);
}, 5_000);

test("a frame header above the size limit is refused before buffering the body", () => {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(DAEMON_MAX_FRAME_BYTES + 1, 0);
  expect(() => createFrameReader()(header)).toThrow(RangeError);
}, 5_000);

test("malformed requests and replies are rejected", () => {
  const request = {
    v: 1,
    kind: "cli",
    argv: ["issue", "list"],
    cwd: "/p",
    env: { A: "1" },
  };
  expect(parseCliRequest({ ...request, proof: "p" })).toEqual({
    ...request,
    proof: "p",
  } as never);
  expect(parseCliRequest({ ...request, v: 2 })).toBeUndefined();
  expect(parseCliRequest({ ...request, argv: [1] })).toBeUndefined();
  expect(parseCliRequest({ ...request, env: { A: 1 } })).toBeUndefined();
  expect(parseCliRequest({ ...request, kind: "invoke" })).toBeUndefined();
  expect(
    parseReply({ v: 1, kind: "done", exitCode: 1.5, stdout: "" }),
  ).toBeUndefined();
  expect(parseReply({ v: 1, kind: "decline", reason: "writes" })).toEqual({
    v: 1,
    kind: "decline",
    reason: "writes",
  });
}, 5_000);

test("a proof binds the key, the role and the nonce", () => {
  const key = Buffer.alloc(32, 1);
  const proof = daemonProof(key, "server", "n1");
  expect(provenBy(key, "server", "n1", proof)).toBe(true);
  expect(provenBy(key, "client", "n1", proof)).toBe(false);
  expect(provenBy(key, "server", "n2", proof)).toBe(false);
  expect(provenBy(Buffer.alloc(32, 2), "server", "n1", proof)).toBe(false);
  expect(provenBy(key, "server", "n1", undefined)).toBe(false);
  expect(provenBy(key, "server", "n1", "é".repeat(64))).toBe(false);
  expect(provenBy(key, "server", "n1", proof.toUpperCase())).toBe(false);
}, 5_000);

test("each device root and build gets its own daemon address and key file", () => {
  const base = daemonEndpoint("/home/a/.forge", "1", "linux");
  expect(base.address.startsWith("/home/a/.forge/daemon-")).toBe(true);
  expect(base.keyPath).toBe(base.address.replace(/\.sock$/, ".key"));
  expect(daemonEndpoint("/home/b/.forge", "1", "linux").address).not.toBe(
    base.address,
  );
  expect(daemonEndpoint("/home/a/.forge", "2", "linux").address).not.toBe(
    base.address,
  );
  expect(
    daemonEndpoint("C:\\Users\\a\\.forge", "1", "win32").address.startsWith(
      "\\\\.\\pipe\\forge-daemon-",
    ),
  ).toBe(true);
}, 5_000);

test("a Unix socket path past the platform limit is not used", () => {
  const long = daemonEndpoint(`/${"x".repeat(120)}`, "1", "linux").address;
  expect(daemonAddressUsable(long, "linux")).toBe(false);
  expect(daemonAddressUsable(long, "win32")).toBe(true);
  expect(daemonAddressUsable("/tmp/d/daemon-x.sock", "linux")).toBe(true);
  const wide = `/${"é".repeat(50)}/daemon-x.sock`;
  expect(wide.length).toBeLessThanOrEqual(100);
  expect(daemonAddressUsable(wide, "linux")).toBe(false);
}, 5_000);
