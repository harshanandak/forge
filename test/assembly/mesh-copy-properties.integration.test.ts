import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolvePinnedPeer } from "../../src/contract/mesh-config.ts";
import {
  readLiveMeshNodeConfig,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";
import {
  answerCopy,
  copyFiles,
  copyPrefix,
} from "../../src/assembly/mesh-copy.ts";
import { meshFiles } from "../../src/assembly/mesh-file-access.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";

const cases = [
  "success",
  "missing",
  "short",
  "rename",
  "change",
  "swap",
  "full",
  "existing",
  "cancel hello",
  "cancel probe",
  "cancel stat",
  "cancel get",
  "cancel mkdir",
  "cancel put",
  "cancel write",
] as const;
type Fault = (typeof cases)[number];
const sample = fc.record({
  name: fc.integer({ min: 0, max: 9999 }).map((i) => "item-" + i + ".bin"),
  bytes: fc.uint8Array({ minLength: 2, maxLength: 8192 }),
  sibling: fc.uint8Array({ maxLength: 512 }),
  pull: fc.boolean(),
});
type Sample = typeof sample extends fc.Arbitrary<infer T> ? T : never;

async function paired(dir: string) {
  const root = join(dir, "me"),
    other = join(dir, "pc");
  const key = async (nodeId: string) => ({
    nodeId,
    role: "worker",
    publicKeyPem: (
      await meshIdentity(join(dir, nodeId)).acquire()
    ).publicKeyPem(),
  });
  const base = {
    v: 1,
    enabled: true,
    files: true,
    role: "worker",
    transports: { lan: { enabled: true } },
  };
  writeMeshNodeConfig(root, {
    ...base,
    nodeId: "me",
    peers: [await key("pc")],
  });
  writeMeshNodeConfig(other, {
    ...base,
    nodeId: "pc",
    peers: [await key("me")],
  });
  return {
    root,
    other,
    peer: resolvePinnedPeer(readLiveMeshNodeConfig(other), "me")!,
  };
}

async function exercise(
  dir: string,
  pair: Awaited<ReturnType<typeof paired>>,
  fault: Fault,
  data: Sample,
) {
  const { root, other, peer } = pair;
  const src = join(dir, "source"),
    dst = join(dir, "target"),
    outside = join(dir, "outside");
  for (const path of [src, dst, outside]) mkdirSync(path, { mode: 0o700 });
  const file = join(src, data.name),
    target = join(dst, data.name);
  let expected = Buffer.from(data.bytes),
    sourceName = data.name;
  writeFileSync(file, expected);
  writeFileSync(join(outside, "guard"), "unchanged");
  const tree = fault === "success";
  if (tree) {
    mkdirSync(join(src, "nested"), { mode: 0o700 });
    writeFileSync(join(src, "nested", "second"), data.sibling);
  }
  if (fault === "existing") writeFileSync(target, "winner");
  const pull = tree
    ? data.pull
    : [
        "missing",
        "short",
        "rename",
        "change",
        "cancel stat",
        "cancel get",
      ].includes(fault);
  const stop = new AbortController();
  let injected = false;
  function cancel(step: string) {
    if (fault === "cancel " + step) {
      injected = true;
      stop.abort();
    }
  }
  const open = meshFiles(other, true, undefined, undefined, {
    write(fd, chunk) {
      if (fault === "full") {
        writeSync(fd, chunk.subarray(0, 1));
        injected = true;
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      }
      const n = writeSync(fd, chunk);
      cancel("write");
      return n;
    },
  });
  const handle = answerCopy(other, true, open);
  const connect: DeviceConnection = (_device, _signal, use) =>
    use({
      async exchange(raw, signal) {
        const { op } = JSON.parse(
          Buffer.from(raw)
            .subarray(copyPrefix.length, raw.indexOf(10))
            .toString(),
        ) as { op: string };
        cancel(op);
        if (op === "get" && fault === "rename") {
          sourceName = "moved";
          renameSync(file, join(src, sourceName));
          injected = true;
        }
        if (op === "get" && fault === "change") {
          expected = Buffer.concat([expected, Buffer.from("!")]);
          writeFileSync(file, expected);
          injected = true;
        }
        if (op === "put" && fault === "swap") {
          renameSync(dst, dst + "-old");
          symlinkSync(outside, dst, "junction");
          injected = true;
        }
        const reply = await handle(raw, peer, signal);
        if (op === "get" && (fault === "missing" || fault === "short")) {
          injected = true;
          return reply.subarray(
            0,
            fault === "missing" ? reply.indexOf(10) + 1 : reply.length - 1,
          );
        }
        return reply;
      },
    });
  const from =
    (pull ? "pc:" : "") + (tree || fault === "cancel mkdir" ? src : file);
  const to = (pull ? "" : "pc:") + (tree ? join(dst, "copy") : target);
  const result = await copyFiles(root, from, to, stop.signal, connect).catch(
    () => undefined,
  );
  expect(readdirSync(src).sort()).toEqual(
    tree ? [sourceName, "nested"].sort() : [sourceName],
  );
  expect(readFileSync(join(src, sourceName))).toEqual(expected);
  expect(readdirSync(outside)).toEqual(["guard"]);
  expect(readFileSync(join(outside, "guard"), "utf8")).toBe("unchanged");
  if (tree) {
    expect(readdirSync(join(src, "nested"))).toEqual(["second"]);
    expect(readFileSync(join(src, "nested", "second"))).toEqual(
      Buffer.from(data.sibling),
    );
    expect(result?.files).toBe(2);
    expect(readdirSync(dst)).toEqual(["copy"]);
    const copy = join(dst, "copy");
    expect(readdirSync(copy).sort()).toEqual([data.name, "nested"].sort());
    expect(readFileSync(join(copy, data.name))).toEqual(expected);
    expect(readdirSync(join(copy, "nested"))).toEqual(["second"]);
    expect(readFileSync(join(copy, "nested", "second"))).toEqual(
      Buffer.from(data.sibling),
    );
  } else {
    expect(result).toBeUndefined();
    if (fault === "existing") {
      expect(readdirSync(dst)).toEqual([data.name]);
      expect(readFileSync(target, "utf8")).toBe("winner");
    } else {
      expect(injected).toBe(true);
      expect(readdirSync(fault === "swap" ? dst + "-old" : dst)).toEqual([]);
    }
  }
}

for (const fault of cases)
  test.skipIf(!["linux", "win32"].includes(process.platform))(
    "paired copy preserves files and confines writes: " + fault,
    async () => {
      const base = mkdtempSync(join(homedir(), "paired-"));
      try {
        const dir = realpathSync.native(base);
        const pair = await paired(dir);
        await fc.assert(
          fc.asyncProperty(sample, async (data) => {
            const folder = mkdtempSync(join(dir, "case-"));
            try {
              await exercise(folder, pair, fault, data);
            } finally {
              rmSync(folder, { recursive: true, force: true });
            }
          }),
          { numRuns: 8, ...(process.env.CI ? { seed: 3409 } : {}) },
        );
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
    30_000,
  );
