import { ForgeFailure } from "../../src/contract/failure.ts";
import { powerShellArgs } from "../powershell.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { join, basename } from "node:path";
import { duplexPair } from "node:stream";
import {
  devices,
  writeFileSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  appendFileSync,
  truncateSync,
  renameSync,
  utimesSync,
} from "./mesh-devices.ts";
import { openSource, destination } from "../../src/adapters/fs/durable-io.ts";
import { answerGet, getFile, getPrefix } from "../../src/assembly/mesh-get.ts";
import { writeMeshNodeConfig } from "../../src/assembly/mesh-config.ts";
import {
  acceptMeshExchange,
  createMeshExchange,
} from "../../src/assembly/mesh-exchange.ts";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import { answerByStart } from "../../src/assembly/mesh-answer.ts";
import type { DeviceConnection } from "../../src/assembly/artifact-transfer/connect.ts";

const hub = generateKeyPairSync("ed25519");
const worker = generateKeyPairSync("ed25519");
const self = {
  role: "worker",
  nodeId: "laptop",
  privateKey: worker.privateKey,
} as const;
const target = { role: "hub", publicKey: hub.publicKey } as const;
const config = {
  v: 1,
  role: "hub",
  nodeId: "desk",
  files: true,
  enabled: true,
  peers: [
    {
      nodeId: "laptop",
      role: "worker",
      publicKeyPem: worker.publicKey.export({ type: "spki", format: "pem" }),
    },
  ],
};
const limit = 1048575;
const large = randomBytes(limit * 2 + 19);
async function scenario(
  action: string,
  size = large.length,
  windowsPath?: string,
) {
  const fleet = devices();
  const root = fleet.device("desk").root;
  const folder = fleet.device("laptop").root;
  let opens = 0,
    closed = 0,
    sessions = 0,
    pieces = 0;
  const pauses: number[] = [];
  const warnings: string[] = [];
  try {
    writeMeshNodeConfig(root, config);
    mkdirSync(folder);
    const file = join(root, "data");
    const path =
      windowsPath ??
      (action === "proc"
        ? "/proc/version"
        : action === "device"
          ? "/dev/null"
          : action === "long"
            ? root + "/" + "./".repeat(600) + "data"
            : file);
    const saved = join(folder, basename(path));
    const data =
      action === "proc"
        ? readFileSync(path)
        : size === large.length
          ? large
          : randomBytes(size);
    if (action === "folder") mkdirSync(file);
    else if (action === "pipe") execFileSync("mkfifo", [file]);
    else writeFileSync(file, data);
    const replace = [
      "append",
      "longer",
      "shrink",
      "regrow",
      "rewrite",
      "count",
      "digest",
      "name replace",
    ].includes(action);
    if (replace || action === "exists") writeFileSync(saved, "keep");
    if (action === "name replace") writeFileSync(join(folder, "other"), "mine");
    const get = answerGet(root, (name) => {
      if (action === "locked")
        throw Object.assign(new Error(), { code: "EBUSY" });
      const source = openSource(name, action === "zero" ? () => 0n : undefined);
      opens++;
      return {
        ...source,
        close() {
          closed++;
          source.close();
        },
        next() {
          const chunk = source.next();
          if (action === "during read")
            writeMeshNodeConfig(root, { ...config, files: false });
          return chunk;
        },
      };
    });
    const handle = answerByStart({ [getPrefix.trimEnd()]: get });
    const connect: DeviceConnection = async (_, signal, use) => {
      if (action === "reconnect" && sessions === 1) {
        sessions++;
        throw new ForgeFailure({
          code: "TRANSPORT_UNREACHABLE",
          message: "offline",
          retry: "safe",
        });
      }
      const [a, b] = duplexPair();
      const session = ++sessions;
      a.once("close", () => b.destroy());
      b.once("close", () => a.destroy());
      const done = acceptMeshExchange(
        b,
        {
          role: "hub",
          privateKey: hub.privateKey,
          lookup: () => ({ role: "worker", publicKey: worker.publicKey }),
          async handle(request, peer, over) {
            const reply = Buffer.from(await handle(request, peer, over));
            if (reply[0] === 61 && action.startsWith("name"))
              return Buffer.from("=other");
            if (reply[0] === 123 && ["count", "digest"].includes(action)) {
              const end = JSON.parse(reply.toString()) as Record<
                string,
                unknown
              >;
              end[action === "count" ? "bytes" : "digest"] =
                action === "count" ? 0 : "bad";
              return Buffer.from(JSON.stringify(end));
            }
            if (reply[0] === 0) {
              pieces++;
              if (
                (session === 1 &&
                  (action === "drop" + pieces || action === "reconnect")) ||
                action === "always drop"
              ) {
                b.destroy();
                return reply;
              }
              if (pieces === 1) {
                if (action === "off")
                  writeMeshNodeConfig(root, { ...config, files: false });
                if (action === "untrust")
                  writeMeshNodeConfig(root, { ...config, peers: [] });
                if (action === "append") appendFileSync(file, "extra");
                if (action === "longer")
                  writeFileSync(file, Buffer.alloc(size + 1));
                if (action === "shrink" || action === "regrow")
                  truncateSync(file, 1);
                if (action === "regrow" || action === "rewrite") {
                  writeFileSync(file, Buffer.alloc(size));
                  utimesSync(file, 10, 10);
                }
                if (action === "replace") {
                  renameSync(file, file + ".old");
                  writeFileSync(file, Buffer.alloc(size));
                }
                if (action === "race") writeFileSync(saved, "keep");
              }
            }
            return reply;
          },
        },
        signal,
        5000,
        {
          requestBytes: 1024,
          extendedRequest: { prefixes: [getPrefix], bytes: 256 * 1024 },
        },
      ).catch(() => undefined);
      try {
        return await openMesh(
          target,
          [
            {
              kind: "tailscale",
              probe: () => Promise.resolve(true),
              connect: () => createMeshExchange(a, signal, 5000),
            },
          ],
          signal,
          async (channel) => {
            await channel.authenticate(self, target, signal);
            return use(channel);
          },
        );
      } finally {
        a.destroy();
        b.destroy();
        await done;
      }
    };
    const copy = (remote: string) =>
      getFile(
        connect,
        new AbortController().signal,
        { name: "desk", path: remote, local: folder, replace },
        (ms) => {
          pauses.push(ms);
          return Promise.resolve();
        },
        (warning) => warnings.push(warning),
        (local, overwrite, protect, retry, warn) =>
          destination(
            local,
            overwrite,
            protect,
            retry,
            warn,
            action === "sync"
              ? () => {
                  throw new Error();
                }
              : undefined,
          ),
      );
    if (action === "bytes" && size === 1) {
      for (const sep of ["/", "\\"]) {
        await assert.rejects(
          getFile(connect, AbortSignal.timeout(5000), {
            path,
            local: saved + sep,
          }),
          /File or folder not found/,
        );
        assert.equal(sessions, 0);
      }
      for (const code of [
        "AUTH_FORBIDDEN",
        "PEER_IDENTITY_MISMATCH",
        "INPUT_INVALID",
        "TRANSPORT_UNREACHABLE",
      ] as const) {
        const failure = new ForgeFailure({
          code,
          message: "original",
          retry: "never",
        });
        await assert.rejects(
          getFile(() => Promise.reject(failure), AbortSignal.timeout(5000), {
            path,
            local: folder,
          }),
          (e) => e === failure,
        );
      }
      mkdirSync(saved);
      for (const replace of [false, true]) {
        await assert.rejects(
          getFile(connect, AbortSignal.timeout(5000), {
            path,
            local: folder,
            replace,
          }),
          /Target already exists as a folder/,
        );
        assert.equal(pieces, 0);
      }
      renameSync(saved, join(root, "empty"));
    }
    const errors: Record<string, RegExp> = {
      append: /changed/,
      longer: /changed/,
      shrink: /changed/,
      regrow: /changed/,
      rewrite: /changed/,
      off: /turned off/,
      untrust: /turned off/,
      "during read": /turned off/,
      count: /verification/,
      digest: /verification/,
      name: /Could not copy/,
      "name replace": /Could not copy/,
      exists: /exists/,
      race: /exists/,
      folder: /regular file/,
      pipe: /regular file/,
      device: /regular file/,
      locked: /in use/,
      exclusive: /in use/,
      windows: /regular file/,
      "always drop": /session failed/i,
    };
    const error = errors[action];
    if (error) {
      if (action === "exclusive") {
        const lock = spawn(
          "powershell.exe",
          powerShellArgs(
            "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:LOCK_FILE,'Open','Read','None'); [Console]::WriteLine('locked'); $until=[DateTime]::UtcNow.AddSeconds(30); while (![IO.File]::Exists($env:LOCK_FILE+'.release')) { if ([DateTime]::UtcNow -gt $until) { throw 'release timeout' }; Start-Sleep -Milliseconds 20 }; $f.Dispose()",
          ),
          { env: { ...process.env, LOCK_FILE: file }, windowsHide: true },
        );
        const exited = once(lock, "close");
        try {
          const ready = await Promise.race([once(lock.stdout, "data"), exited]);
          assert.equal(String(ready[0]).trim(), "locked");
          const checkLock = () =>
            assert.throws(() => readFileSync(file), { code: "EBUSY" });
          checkLock();
          await assert.rejects(copy(path), error);
          checkLock();
        } finally {
          writeFileSync(file + ".release", "");
          assert.equal((await exited)[0], 0);
        }
      } else await assert.rejects(copy(path), error);
      const keep = replace || action === "exists" || action === "race";
      if (keep) assert.equal(readFileSync(saved, "utf8"), "keep");
      if (action === "name replace")
        assert.equal(readFileSync(join(folder, "other"), "utf8"), "mine");
      assert.deepEqual(
        readdirSync(folder).sort(),
        action === "name replace" ? ["data", "other"] : keep ? ["data"] : [],
      );
      if (["off", "untrust"].includes(action)) assert.equal(pieces, 1);
      if (
        [
          "during read",
          "exists",
          "name",
          "name replace",
          "locked",
          "exclusive",
          "windows",
          "folder",
          "pipe",
          "device",
        ].includes(action)
      )
        assert.equal(pieces, 0);
      if (action === "always drop")
        assert.deepEqual(pauses, [1000, 2000, 4000, 8000, 8000]);
      else assert.deepEqual(pauses, []);
    } else {
      if (action === "parallel") {
        const second = join(root, "second");
        const other = randomBytes(size);
        writeFileSync(second, other);
        await Promise.all([copy(path), copy(second)]);
        assert.ok(readFileSync(join(folder, "second")).equals(other));
      } else {
        assert.deepEqual(await copy(path), { path: saved, bytes: data.length });
        assert.deepEqual(readdirSync(folder), [basename(path)]);
      }
      assert.ok(readFileSync(saved).equals(data));
      if (action === "reconnect") assert.deepEqual(pauses, [1000, 2000]);
      if (action.startsWith("drop")) {
        assert.equal(sessions, 2);
        assert.equal(opens, 2);
        assert.deepEqual(pauses, [1000]);
      }
      if (action === "sync") assert.match(warnings.join(" "), /power cut/);
    }
    assert.equal(closed, opens);
  } catch (error) {
    throw new Error(action + " " + size, { cause: error });
  } finally {
    fleet.remove();
  }
}
for (const size of [0, 1, limit, limit + 1, 4 * 1024 * 1024])
  await scenario("bytes", size);
for (const action of [
  "zero",
  "long",
  "append",
  "longer",
  "shrink",
  "regrow",
  "rewrite",
  "replace",
  "count",
  "digest",
  "reconnect",
  "drop1",
  "drop2",
  "drop3",
  "always drop",
  "off",
  "untrust",
  "during read",
  "name",
  "name replace",
  "folder",
  "locked",
  "exists",
  "race",
  "parallel",
  "sync",
])
  await scenario(action);
if (process.platform === "linux") await scenario("proc");
if (process.platform !== "win32") {
  await scenario("pipe");
  await scenario("device");
}
if (process.platform === "win32") {
  await scenario("exclusive");
  for (const path of [
    "C:/dir/NUL",
    "C:/dir/COM1.txt",
    "//./PhysicalDrive0",
    "//./GLOBALROOT",
    "//./GLOBALROOT/Device/HarddiskVolume1/file",
    "//./pipe/x",
    "//host/pipe/x",
  ])
    await scenario("windows", 1, path);
}
