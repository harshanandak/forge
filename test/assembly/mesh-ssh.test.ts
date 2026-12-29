import { test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:net";
import { acceptMeshSession } from "../../src/assembly/mesh-session.ts";
import { meshSsh } from "../../src/assembly/mesh-ssh.ts";
import { openMesh } from "../../src/assembly/node-mesh.ts";
import { meshContract } from "./node-mesh.contract.ts";
import type { ProcessPort, ProcessResult } from "../../src/ports/process.ts";
setDefaultTimeout(5000);
const target = {
  role: "hub" as const,
  publicKey: generateKeyPairSync("ed25519").publicKey,
};
const signal = new AbortController().signal;
let localPort = 0;
let role: "hub" | "worker" = "hub";
let key = generateKeyPairSync("ed25519").privateKey;
const server = createServer((socket) => {
  void acceptMeshSession(socket, role, key, signal, 1500).catch(
    () => undefined,
  );
});
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  localPort = address.port;
});
afterAll(() => {
  server.close();
});
const exit: ProcessResult = {
  exitCode: 255,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  truncated: false,
  durationMs: 1,
};
function fake(
  run: ProcessPort["run"] = (_, __, options) =>
    new Promise((resolve) =>
      options.signal?.addEventListener("abort", () => resolve(exit), {
        once: true,
      }),
    ),
): ProcessPort {
  return {
    capability: "forge.process/v1",
    resolve: () => ({ kind: "resolved", path: "ssh" }),
    run,
  };
}
type Options = Parameters<typeof meshSsh>[0];
function options(): Options {
  return {
    enabled: true,
    process: fake(),
    destination: "user@host",
    env: { PATH: "/bin", UNRELATED: "drop" },
    cwd: ".",
    sshPort: 22,
    localPort,
    servePort: 1234,
    probeTcp: () => Promise.resolve(true),
  };
}
function route(overrides: Partial<Options> = {}) {
  const adapter = meshSsh({ ...options(), ...overrides });
  if (!adapter) throw new Error("missing adapter");
  return adapter;
}
meshContract((peer, privateKey) => {
  role = peer.role;
  key = privateKey;
  return route();
});
test("meshSsh defaults off without probing or spawning", () => {
  const config = options();
  delete config.enabled;
  expect(
    meshSsh({
      ...config,
      process: {
        ...fake(),
        resolve() {
          throw new Error("unexpected");
        },
      },
    }),
  ).toBeUndefined();
});
test("meshSsh passes hardened flags including -F none, ForwardAgent=no, ControlMaster=no, StrictHostKeyChecking=yes, and -- before destination", async () => {
  let argv: readonly string[] = [];
  const adapter = route({
    knownHostsFile: "/known",
    process: fake((binary, args, opts) => {
      argv = args;
      expect(opts.env.UNRELATED).toBeUndefined();
      return fake().run(binary, args, opts);
    }),
  });
  const channel = await adapter.connect(target, signal);
  expect(channel).toBeDefined();
  await channel?.close();
  expect(argv.slice(0, 2)).toEqual(["-F", "none"]);
  expect(argv.slice(-2)).toEqual(["--", "user@host"]);
  for (const flag of [
    "-N",
    "BatchMode=yes",
    "ExitOnForwardFailure=yes",
    "StrictHostKeyChecking=yes",
    "ForwardAgent=no",
    "ControlMaster=no",
    "ControlPath=none",
    "PermitLocalCommand=no",
    "RequestTTY=no",
    "Tunnel=no",
    "IdentitiesOnly=yes",
    "UpdateHostKeys=no",
    "UserKnownHostsFile=/known",
    `127.0.0.1:${localPort}:127.0.0.1:1234`,
  ])
    expect(argv).toContain(flag);
});
test("meshSsh accepts IPv6 destinations and refuses option-injection, whitespace, and invalid ports", async () => {
  for (const destination of ["user@[::1]", "[::1]", "::1", "127.0.0.1", "host"])
    expect(await route({ destination }).probe(target, 100, signal)).toBe(true);
  for (const destination of [
    "-o",
    "u@-o",
    "a b",
    "@host",
    "a@",
    "a;id",
    "a\n",
    "[bad]",
    "",
  ])
    expect(meshSsh({ ...options(), destination })).toBeUndefined();
  const knownHostsFile = "/var/folders/a+b/known_hosts";
  expect(meshSsh({ ...options(), knownHostsFile })).toBeDefined();
  for (const knownHostsFile of ["a b", "a\n", "none", "%h"])
    expect(meshSsh({ ...options(), knownHostsFile })).toBeUndefined();
  for (const field of ["localPort", "sshPort", "servePort"])
    for (const n of [0, 65536, 1.5])
      expect(meshSsh({ ...options(), [field]: n })).toBeUndefined();
  expect(await route({ env: {} }).probe(target, 100, signal)).toBe(false);
});
test("meshSsh waits for loopback port readiness before starting encrypted handshake and fails cleanly if ssh exits early", async () => {
  let count = 0;
  const channel = await route({
    probeTcp: () => Promise.resolve(++count === 3),
  }).connect(target, signal);
  expect(channel).toBeDefined();
  await channel?.close();
  expect(count).toBe(3);
  expect(
    await route({
      process: fake(() => Promise.resolve(exit)),
      probeTcp: () => new Promise(() => {}),
    }).connect(target, signal),
  ).toBeUndefined();
});
test("local port squatter inside SSH tunnel triggers PEER_IDENTITY_MISMATCH and receives nothing", async () => {
  let released = false;
  await expect(
    openMesh(target, [route()], signal, () => {
      released = true;
    }),
  ).rejects.toMatchObject({ error: { code: "PEER_IDENTITY_MISMATCH" } });
  expect(released).toBe(false);
});
test("cancelling during probe or startup aborts ssh, closes any late session, and awaits process exit", async () => {
  const control = new AbortController();
  let exited = false;
  const adapter = route({
    probeTcp: () => new Promise(() => {}),
    process: fake(async (...args) => {
      const result = await fake().run(...args);
      await new Promise<void>((resolve) => setImmediate(resolve));
      exited = true;
      return result;
    }),
  });
  const probing = adapter.probe(target, 60000, control.signal);
  const connecting = adapter.connect(target, control.signal);
  control.abort();
  expect(await probing).toBe(false);
  await expect(connecting).rejects.toThrow();
  expect(exited).toBe(true);
});
test("unconfirmed ssh teardown on close triggers onCloseError instead of silently succeeding", async () => {
  let error: Error | undefined;
  const adapter = route({
    process: fake(() => new Promise(() => {})),
    teardownMs: 10,
    onCloseError: (e) => {
      error = e;
    },
  });
  const channel = await adapter.connect(target, signal);
  if (!channel) throw new Error("missing session");
  await expect(Promise.resolve(channel.close())).rejects.toThrow("unconfirmed");
  expect(error?.message).toContain("unconfirmed");
});
test("early SSH exit reports only safe startup details even if teardown fails", async () => {
  const errors: string[] = [];
  const adapter = route({
    process: fake(() =>
      Promise.resolve({
        ...exit,
        stderr: "user@host private detail",
        supervision: {
          mode: "supervised",
          backend: "process-group",
          supervisorPid: 1,
          stoppedPids: [],
          confirmed: false,
          supervisorResidentBytes: 0,
        },
      }),
    ),
    probeTcp: () => new Promise(() => {}),
    onStartupError: (error) => {
      errors.push(error.message);
    },
    onCloseError: (error) => {
      errors.push(error.message);
    },
  });
  await expect(adapter.connect(target, signal)).rejects.toThrow("unconfirmed");
  expect(errors).toEqual([
    "SSH exited before readiness (exit 255)",
    "SSH teardown unconfirmed",
  ]);
});
test("completed probe cancels its deadline", async () => {
  let aborted = false;
  const adapter = route({
    probeTcp: (_, __, probeSignal) => {
      probeSignal.addEventListener("abort", () => {
        aborted = true;
      });
      return Promise.resolve(true);
    },
  });
  expect(await adapter.probe(target, 20, signal)).toBe(true);
  await Bun.sleep(60);
  expect(aborted).toBe(false);
});
test("abort during handshake closes the loopback socket", async () => {
  const control = new AbortController();
  const closed = Promise.withResolvers<void>();
  const listener = createServer((socket) => {
    socket.once("close", () => closed.resolve());
    socket.on("error", () => undefined);
    socket.once("data", () => control.abort());
  });
  await new Promise<void>((resolve) =>
    listener.listen(0, "127.0.0.1", resolve),
  );
  try {
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    await expect(
      route({ localPort: address.port }).connect(target, control.signal),
    ).rejects.toThrow();
    expect(control.signal.aborted).toBe(true);
    await closed.promise;
  } finally {
    listener.close();
  }
});
