import { ForgeFailure } from "../../src/contract/failure.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import {
  devices,
  writeFileSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  appendFileSync,
} from "./mesh-devices.ts";
import { destination } from "../../src/adapters/fs/durable-io.ts";
import {
  answerGet,
  putFile,
  putLimit,
  putPrefix,
} from "../../src/assembly/mesh-get.ts";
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

const fleet = devices();
const root = fleet.device("desk").root;
const folder = fleet.device("laptop").root;
const dir = join(root, "copies");
mkdirSync(folder);
writeMeshNodeConfig(root, config);
mkdirSync(dir);
let fault = "";
function revoke() {
  writeMeshNodeConfig(
    root,
    fault.startsWith("off")
      ? { ...config, files: false }
      : { ...config, peers: [] },
  );
}
const receive = answerGet(
  root,
  undefined,
  (path, replace, protect, retry, warn) => {
    const output = destination(
      path,
      replace,
      protect,
      retry,
      warn,
      fault === "sync"
        ? () => {
            throw new Error();
          }
        : undefined,
    );
    return {
      ...output,
      finish(bytes, digest, check) {
        if (fault.endsWith("publish")) revoke();
        return output.finish(bytes, digest, check);
      },
    };
  },
);
const handle = answerByStart({ [putPrefix.trimEnd()]: receive });
async function scenario(
  action: string,
  size = putLimit * 2 + 11,
  failure?: RegExp,
) {
  const local = join(folder, action);
  const remote = join(dir, action);
  const data = randomBytes(size);
  writeFileSync(local, data);
  if (action.startsWith("folder")) mkdirSync(remote);
  if (action === "size1") {
    const failure = new ForgeFailure({
      code: "AUTH_FORBIDDEN",
      message: "original",
      retry: "never",
    });
    await assert.rejects(
      putFile(() => Promise.reject(failure), AbortSignal.timeout(5000), {
        local,
        remote,
      }),
      (e) => e === failure,
    );
  }
  if (action === "pipe") execFileSync("mkfifo", [remote]);
  const replace =
    action.startsWith("drop") ||
    action === "replace" ||
    (!!failure &&
      ![
        "exists",
        "race",
        "folder",
        "missingSlash",
        "missingBackslash",
        "pipe",
        "device",
        "namedPipe",
        "lost",
      ].includes(action));
  if ((replace && action !== "folderReplace") || action === "exists")
    writeFileSync(remote, "keep");
  let sessions = 0,
    pieces = 0;
  const connect: DeviceConnection = async (_, signal, use) => {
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
          const piece = request[putPrefix.length] === 0;
          const end = !piece && pieces > 0;
          if (end && (action === "bytes" || action === "digest")) {
            const info = JSON.parse(
              Buffer.from(request.subarray(putPrefix.length)).toString(),
            ) as Record<string, unknown>;
            info[action] = action === "bytes" ? 1 : "bad";
            request = Buffer.from(putPrefix + JSON.stringify(info));
          }
          const reply = await handle(request, peer, over);
          if (piece) {
            pieces++;
            if (session === 1 && action === "drop" + pieces) b.destroy();
            if (pieces === 1) {
              if (action === "change") appendFileSync(local, "more");
              if (action === "race") writeFileSync(remote, "keep");
              if (action === "off" || action === "untrust") revoke();
              if (action === "off idle") {
                revoke();
                await new Promise((resolve) => setTimeout(resolve, 250));
                assert.deepEqual(
                  readdirSync(dir).filter((name) => name.endsWith(".tmp")),
                  [],
                );
              }
            }
          }
          if (end && action === "lost") b.destroy();
          return reply;
        },
      },
      signal,
      5000,
      {
        requestBytes: 1024,
        extendedRequest: { prefixes: [putPrefix], bytes: 256 * 1024 },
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

  const send = putFile(
    connect,
    AbortSignal.timeout(15000),
    {
      name: "desk",
      local,
      remote:
        action === "device"
          ? process.platform === "win32"
            ? "C:/NUL"
            : "/dev/null"
          : action === "namedPipe"
            ? "//./pipe/x"
            : action === "missingSlash"
              ? remote + "/"
              : action === "missingBackslash"
                ? remote + "\\"
                : remote,
      replace,
    },
    () => {
      assert.equal(readFileSync(remote, "utf8"), "keep");
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.endsWith(".tmp")),
        [],
      );
      return Promise.resolve();
    },
  );
  if (failure) {
    await assert.rejects(send, failure);
    if (
      action === "exists" ||
      action.startsWith("folder") ||
      action.startsWith("missing") ||
      action === "device" ||
      action === "pipe" ||
      action === "namedPipe"
    )
      assert.equal(pieces, 0);
    if (
      (replace && action !== "folderReplace") ||
      action === "exists" ||
      action === "race"
    )
      assert.equal(readFileSync(remote, "utf8"), "keep");
    if (action === "lost") {
      assert.equal(sessions, 1);
      assert.deepEqual(readFileSync(remote), data);
    }
  } else {
    const result = await send;
    assert.equal(result.bytes, size);
    assert.deepEqual(readFileSync(remote), data);
    if (action.startsWith("drop")) assert.equal(sessions, 2);
    if (action === "sync") assert.match(result.warning ?? "", /power cut/);
  }
}
try {
  for (const size of [0, 1, putLimit, putLimit + 1, 4 * 1024 * 1024])
    await scenario("size" + size, size);
  await Promise.all([scenario("first"), scenario("second")]);
  for (const action of ["drop1", "drop2", "drop3", "sync", "replace"]) {
    fault = action;
    await scenario(action);
  }
  for (const [action, pattern] of [
    ["change", /file changed/],
    ["bytes", /verification/],
    ["digest", /verification/],
    ["off", /turned off/],
    ["untrust", /turned off/],
    ["off idle", /turned off/],
    ["off publish", /turned off/],
    ["untrust publish", /turned off/],
    ["exists", /File exists/],
    ["race", /File exists/],
    ["folder", /Target already exists as a folder/],
    ["folderReplace", /Target already exists as a folder/],
    ["missingSlash", /File or folder not found/],
    ["missingBackslash", /File or folder not found/],
    ["device", /regular file/],
    [process.platform === "win32" ? "namedPipe" : "pipe", /regular file/],
    ["lost", /may already be saved/],
  ] as const) {
    fault = action;
    writeMeshNodeConfig(root, config);
    await scenario(action, undefined, pattern);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith(".tmp")),
      [],
    );
  }
} finally {
  fleet.remove();
}
