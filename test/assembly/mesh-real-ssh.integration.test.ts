import { afterEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { ARTIFACT_BYTES } from "../../src/assembly/artifact-transfer/format.ts";
import {
  installedDevice,
  printed,
  type Shared,
} from "../blocks/artifacts/share-device.ts";
import { killOwned, processStartTime } from "../tools/owned-process.ts";
import { devices, key, type Listener } from "./mesh-devices.ts";
import { closeHosts, openHost } from "./remote-ssh-host.fixture.ts";

const ssh = Bun.which("ssh");
const missing = ["ssh", "ssh-keygen", "sshd"].filter(
  (name) =>
    !(name === "ssh"
      ? ssh
      : Bun.which(name, {
          PATH: `${process.env.PATH}:/usr/sbin:/usr/local/sbin`,
        })),
);
const reason =
  process.platform !== "linux"
    ? "requires Linux"
    : missing.length
      ? `missing OpenSSH: ${missing.join(", ")}`
      : "";
let pair: ReturnType<typeof devices>;
let host: ReturnType<typeof openHost>;
let listener: Listener | undefined;
const sockets = new Set<Socket>();
let relay: ReturnType<typeof createServer> | undefined;
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  relay?.close();
  try {
    await listener?.stop();
    await host.stop();
    expect(host.left()).toEqual([]);
  } finally {
    listener = undefined;
    pair.remove();
    await closeHosts();
  }
});

async function setup() {
  pair = devices();
  host = openHost("forge-mesh-ssh-");
  await host.startSsh();
  const desk = pair.device("desk/device");
  const laptop = pair.device("laptop/device");
  const dir = host.dir;
  if (!ssh || !/^[a-zA-Z0-9_./-]+$/.test(dir) || ssh.includes("'"))
    throw Error("Unsupported OpenSSH fixture path");
  const pidFile = join(dir, "client.pid");
  const log = join(dir, "client.log");
  const known = join(dir, "trusted_hosts");
  writeFileSync(
    join(dir, "ssh"),
    `#!/bin/sh
echo $$ > '${pidFile}'
exec '${ssh}' -i '${join(dir, "known-key")}' -o IdentityAgent=none -o GlobalKnownHostsFile=/dev/null -E '${log}' "$@"
`,
    { mode: 0o700 },
  );
  for (const { env } of [desk, laptop]) {
    for (const name of Object.keys(env))
      if (
        ![
          "HOME",
          "USERPROFILE",
          "PATH",
          "FORGE_DEVICE_ROOT",
          "FORGE_DAEMON",
        ].includes(name)
      )
        delete env[name];
    env.PATH = `${dir}:${env.PATH}`;
  }
  const deskKey = await key(desk, "desk", "hub");
  const laptopKey = await key(laptop, "laptop", "worker");
  const trusted = await desk.typed([
    "mesh",
    "trust",
    "laptop",
    "--role",
    "worker",
    "--key",
    laptopKey,
  ]);
  expect(trusted).toMatchObject({ ok: true, result: { route: "none" } });
  listener = await desk.listen();
  host.own(listener.pid, processStartTime(listener.pid));
  const port = listener.port;
  let interrupt: (() => void | Promise<void>) | undefined;
  let action: Promise<void> | undefined;
  relay = createServer((near) => {
    const far = connect(port, "127.0.0.1");
    for (const socket of [near, far]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        (socket === near ? far : near).destroy();
      });
    }
    near.pipe(far);
    let passed = 0;
    far.on("data", (data) => {
      passed += data.length;
      if (!interrupt || passed < ARTIFACT_BYTES / 2) return;
      far.pause();
      action = Promise.resolve()
        .then(interrupt)
        .finally(() => far.resume());
      void action.catch(() => undefined);
      interrupt = undefined;
    });
    far.pipe(near);
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string")
    throw Error("Missing relay port");
  const routed = await laptop.typed([
    "mesh",
    "trust",
    "desk",
    "--role",
    "hub",
    "--key",
    deskKey,
    "--ssh",
    `${userInfo().username}@127.0.0.1`,
    "--port",
    String(address.port),
    "--ssh-port",
    String(host.sshPort),
    "--known-hosts",
    known,
  ]);
  expect(routed).toMatchObject({ ok: true, result: { route: "ssh" } });
  const status = () => laptop.run("mesh", "status", "desk");
  const untrust = async () => {
    expect((await desk.typed(["mesh", "untrust", "laptop"])).ok).toBe(true);
  };
  const cut = () => {
    const pid = Number(readFileSync(pidFile, "utf8"));
    const started = processStartTime(pid);
    expect(
      readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .split("\0")
        .includes(join(dir, "known-key")),
    ).toBe(true);
    expect(killOwned(pid, started)).toBe(true);
  };
  const share = async () => {
    const id = randomUUID();
    const source = await installedDevice(join(pair.folder, "desk"), id);
    const receiver = await installedDevice(join(pair.folder, "laptop"), id);
    const run = (side: "desk" | "laptop", args: string[]) =>
      host.forge(
        join(pair.folder, side, "project"),
        side === "desk" ? desk.env : laptop.env,
        [...args, "--json"],
      );
    const ok = async (side: "desk" | "laptop", args: string[]) => {
      const reply = await run(side, args);
      if (!reply.ok) throw Error(reply.error.message);
      return reply.result as Shared;
    };
    const bytes = randomBytes(ARTIFACT_BYTES);
    source.write("sample.bin", bytes);
    const { artifact } = await ok("desk", ["artifact", "put", "sample.bin"]);
    const offer = await ok("desk", [
      "artifact",
      "offer",
      artifact.id,
      "--to",
      "laptop",
      "--from",
      "desk",
    ]);
    const args = printed(offer.command);
    const copy = async () => {
      const got = await ok("laptop", args);
      expect(got.artifact.digest).toBe(artifact.digest);
      await ok("laptop", ["artifact", "get", got.artifact.id, "copy"]);
      expect(receiver.read("copy").equals(bytes)).toBe(true);
    };
    const refused = async (
      message: string,
      midway?: () => void | Promise<void>,
    ) => {
      interrupt = midway;
      const reply = await run("laptop", args);
      if (midway) {
        expect(action).toBeDefined();
        await action;
      }
      if (reply.ok) throw Error("Unexpected download");
      expect(reply.error.message).toContain(message);
      expect(receiver.stored()).toEqual([]);
      expect(await receiver.rows()).toEqual([]);
    };
    return { copy, refused };
  };
  return { status, known, log, share, cut, untrust };
}

function proof(
  name: string,
  run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  test.skipIf(Boolean(reason))(
    reason ? `${name} (${reason})` : name,
    async () => run(await setup()),
    90_000,
  );
}
proof("paired status over OpenSSH", async ({ status }) => {
  expect(await status()).toMatchObject({
    ok: true,
    result: { name: "desk", up: true },
  });
});
proof(
  "unknown SSH host and untrusted mesh device get no status",
  async ({ status, known, log, untrust }) => {
    const original = readFileSync(known);
    writeFileSync(known, "");
    expect((await status()).ok).toBe(false);
    expect(
      readFileSync(log, "utf8").includes("Host key verification failed"),
    ).toBe(true);
    writeFileSync(known, original);
    await untrust();
    const reply = await status();
    expect(reply).toMatchObject({
      ok: false,
      error: { code: "AUTH_FORBIDDEN" },
    });
    expect(reply.result).toBeUndefined();
  },
);
proof("artifact digest and bytes survive OpenSSH", async ({ share }) => {
  await (await share()).copy();
});
proof("killing ssh leaves nothing and retry works", async ({ share, cut }) => {
  const transfer = await share();
  await transfer.refused("connection to the other device was lost", cut);
  await transfer.copy();
});
proof(
  "untrust interrupts and refuses the next fetch",
  async ({ share, untrust }) => {
    const transfer = await share();
    await transfer.refused("connection to the other device was lost", untrust);
    await transfer.refused("desk did not accept this device");
  },
);
