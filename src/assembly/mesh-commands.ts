import { lookup } from "node:dns/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createProcessPort } from "../adapters/process/index.ts";
import { bindContext } from "../contract/context.ts";
import { quoteDisplayText } from "../contract/display-text.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  type MeshNodeConfig,
  validateMeshNodeConfig,
} from "../contract/mesh-config.ts";
import { meshStatusRequest } from "../contract/mesh-status.ts";
import { validateWithSchema } from "../contract/schema.ts";
import { refuse } from "../core/trust/index.ts";
import type { Warning } from "../generated/types.ts";
import { agentSession, consumeOwnerApproval } from "./approval.ts";
import type { ForegroundHandler } from "./first-party.ts";
import { answerByStart } from "./mesh-answer.ts";
import {
  hasMeshNodeConfig,
  readLiveMeshNodeConfig,
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "./mesh-config.ts";
import { meshIdentity, type MeshKey, withMeshLock } from "./mesh-identity.ts";
import { listenMesh, type MeshNodeDeps, peerRoutes } from "./mesh-node.ts";
import {
  answerMeshStatus,
  askMeshStatus,
  meshStatusLimits,
} from "./mesh-status.ts";
import { pickFreePort } from "./remote-connect.ts";

const helperStop = {
  cleanupTimeoutMs: 2000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
  maxConcurrent: 1,
};
const keyText = (key: MeshKey) => key.publicKeyPem().split("\n")[1] ?? "";
const keyPem = (text: string) =>
  `-----BEGIN PUBLIC KEY-----\n${text}\n-----END PUBLIC KEY-----`;

function meshDeps(deviceRoot: string, localPort: number): MeshNodeDeps {
  return {
    process: createProcessPort({ supervision: helperStop }),
    cwd: deviceRoot,
    localPort,
    lookup: async (host) => (await lookup(host)).address,
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
  };
}

type Call = Parameters<ForegroundHandler>;
type Run = (
  args: Record<string, unknown>,
  call: {
    request: Call[0];
    paths: Call[2];
    signal: AbortSignal | undefined;
    warnings: Warning[];
  },
) => Promise<object>;
const handler =
  (run: Run): ForegroundHandler =>
  async (request, target, paths, signal) => {
    const { op, input, context, dryRun } = request;
    const bound = bindContext(target.declaration, context);
    if (!bound.ok) throw new ForgeFailure(bound.error);
    if (dryRun && target.declaration.effects.length)
      refuse("UNAVAILABLE", "This operation has no dry-run contract.");
    if (validateWithSchema(target.inputSchema, input, "redacted").length)
      refuse(
        "INPUT_INVALID",
        `Invalid arguments. See forge ${op.replace(".", " ")} --help.`,
      );
    const warnings: Warning[] = [];
    const args = input as Record<string, unknown>;
    const result = await run(args, { request, paths, signal, warnings });
    return { ok: true, op, status: "OK", result, warnings };
  };

function settingsFor(deviceRoot: string, name: unknown, role: unknown) {
  const config = readMeshNodeConfig(deviceRoot);
  if (!config.nodeId && name === undefined)
    refuse(
      "INPUT_INVALID",
      "This device has no name yet. Choose one: forge mesh key --name <name>.",
    );
  if (
    config.nodeId &&
    ((name ?? config.nodeId) !== config.nodeId ||
      (role ?? config.role) !== config.role)
  )
    refuse(
      "INPUT_CONFLICT",
      `This device is already named ${config.nodeId} with role ${config.role}. Nothing was changed, because other devices trust it by that name and role.`,
    );
  return config;
}

const showKey: Run = async ({ name, role }, { paths: { deviceRoot } }) => {
  settingsFor(deviceRoot, name, role);
  const key = await meshIdentity(deviceRoot).acquire();
  const config = await withMeshLock(deviceRoot, () => {
    const current = settingsFor(deviceRoot, name, role);
    if (current.nodeId) return current;
    writeMeshNodeConfig(deviceRoot, {
      ...current,
      nodeId: name,
      role: role ?? "worker",
    });
    return readMeshNodeConfig(deviceRoot);
  });
  const text = keyText(key);
  return {
    name: config.nodeId,
    role: config.role,
    key: text,
    trustCommand: `forge mesh trust ${config.nodeId} --role ${config.role} --key ${text}`,
  };
};

function chosenRoute(args: Record<string, unknown>) {
  const { ssh, lan, tailscale, port, sshPort = 22, knownHosts } = args;
  const routes = Object.entries({ ssh, lan, tailscale }).filter(
    ([, value]) => value !== undefined,
  );
  if (routes.length > 1)
    refuse("INPUT_INVALID", "Give one of --ssh, --lan or --tailscale.");
  const [kind = "none"] = routes[0] ?? [];
  if ((kind === "none") !== (port === undefined))
    refuse(
      "INPUT_INVALID",
      "A route needs --port, the port the other device listens on. Give both or neither.",
    );
  const knownHostsFile = knownHosts ?? join(homedir(), ".ssh", "known_hosts");
  const saved = {
    none: {},
    lan: { lan: { host: lan, port } },
    tailscale: { tailscale: { machine: tailscale, port } },
    ssh: {
      ssh: { destination: ssh, sshPort, servePort: port, knownHostsFile },
    },
  }[kind];
  const words =
    kind === "none" ? "" : `${String(routes[0]?.[1])} port ${String(port)}`;
  return { kind, saved, words };
}

const trust: Run = async (args, { request, paths }) => {
  const { deviceRoot } = paths;
  const { name, role, replace } = args;
  const key = String(args.key);
  const config = readMeshNodeConfig(deviceRoot);
  const own = meshIdentity(deviceRoot).read();
  if (!config.nodeId || !own)
    refuse(
      "INPUT_INVALID",
      "Name this device first: forge mesh key --name <name>.",
    );
  if (key === keyText(own) || name === config.nodeId)
    refuse("INPUT_INVALID", "This is this device's own name or key.");
  const route = chosenRoute(args);
  const before = config.peers.find(({ nodeId }) => nodeId === name);
  const next: MeshNodeConfig = validateMeshNodeConfig({
    ...config,
    enabled: true,
    transports: {
      ...config.transports,
      ...(route.kind !== "none" && { [route.kind]: { enabled: true } }),
    },
    peers: [
      ...config.peers.filter((peer) => peer !== before),
      { nodeId: name, role, publicKeyPem: keyPem(key), ...route.saved },
    ],
  });
  const usable = peerRoutes(next, String(name), meshDeps(deviceRoot, 1));
  if (route.kind !== "none" && usable.length === 0)
    refuse(
      "INPUT_INVALID",
      "This route cannot be used. For --ssh give user@host with a plain host name or address, and a --known-hosts path without spaces.",
    );
  const result = { name, role, route: route.kind };
  if (before && isDeepStrictEqual(before, next.peers.at(-1)))
    return { ...result, saved: "unchanged" };
  if (before && replace !== true)
    refuse(
      "INPUT_CONFLICT",
      `${before.nodeId} is already trusted with other details. Nothing was changed. Add --replace to replace them.`,
    );
  const ask = (format: (text: string) => string) =>
    `${before ? "Replace the trusted device" : "Trust the device"} ${format(String(name))} with role ${String(role)} and key ${key}. ${route.words ? `This device reaches it by ${route.kind}: ${format(route.words)}. ` : ""}It can ask this device for its status while this device listens.`;
  const approval = await paths.attendedApproval?.(
    ask(String),
    ask(quoteDisplayText),
  );
  if (!approval || !consumeOwnerApproval(approval, request.op, request.input))
    refuse(
      "APPROVAL_REQUIRED",
      "Only a person can trust a device. Nothing was changed.",
      { repair: "Run forge mesh trust yourself in a terminal and confirm it." },
    );
  await withMeshLock(deviceRoot, () => {
    if (!isDeepStrictEqual(readMeshNodeConfig(deviceRoot), config))
      refuse(
        "INPUT_CONFLICT",
        "The mesh settings changed while you were confirming. Run it again.",
      );
    writeMeshNodeConfig(deviceRoot, next);
  });
  return { ...result, saved: before ? "replaced" : "added" };
};

const untrust: Run = async ({ name }, { request, paths }) => {
  const { deviceRoot } = paths;
  const find = (config: MeshNodeConfig) =>
    config.peers.find((peer) => peer.nodeId === name);
  const before = hasMeshNodeConfig(deviceRoot)
    ? await withMeshLock(deviceRoot, () => find(readMeshNodeConfig(deviceRoot)))
    : undefined;
  if (!before)
    refuse("INPUT_INVALID", `No trusted device is named ${String(name)}.`);
  const ask = `Stop trusting ${before.nodeId} and close its connections on this device.`;
  const approval = await paths.attendedApproval?.(ask, ask);
  if (!approval || !consumeOwnerApproval(approval, request.op, request.input))
    refuse(
      "APPROVAL_REQUIRED",
      "Only a person can remove a trusted device. Nothing was changed.",
      {
        repair: "Run forge mesh untrust yourself in a terminal and confirm it.",
      },
    );
  await withMeshLock(deviceRoot, () => {
    const current = readMeshNodeConfig(deviceRoot);
    const peer = find(current);
    if (!isDeepStrictEqual(peer, before))
      refuse(
        "INPUT_CONFLICT",
        "The trusted device changed while you were confirming. Run it again.",
      );
    writeMeshNodeConfig(deviceRoot, {
      ...current,
      peers: current.peers.filter((entry) => entry !== peer),
    });
  });
  return { name };
};

const stopSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
async function untilStopped<T>(
  parent: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const control = new AbortController();
  function stop() {
    control.abort(
      new ForgeFailure({
        code: "UNAVAILABLE",
        message: "Stopped before it finished.",
        retry: "never",
      }),
    );
  }
  for (const name of stopSignals) process.once(name, stop);
  try {
    return await work(
      AbortSignal.any([control.signal, ...(parent ? [parent] : [])]),
    );
  } finally {
    for (const name of stopSignals) process.off(name, stop);
  }
}
function trustedSettings(deviceRoot: string) {
  const config = readMeshNodeConfig(deviceRoot);
  const own = meshIdentity(deviceRoot).read();
  if (!config.enabled || !config.peers.length || !own)
    refuse(
      "INPUT_INVALID",
      "This device trusts no other device yet. Use forge mesh trust first.",
    );
  return { config, privateKey: own.privateKey };
}

const listen: Run = async ({ port = 0 }, { paths, signal: parent }) => {
  const { deviceRoot } = paths;
  if (agentSession(process.env))
    refuse(
      "HUMAN_REQUIRED",
      "Only a person can start listening. Run this command yourself, outside an agent session.",
    );
  const { config, privateKey } = trustedSettings(deviceRoot);
  const handle = answerByStart({
    [meshStatusRequest]: answerMeshStatus(deviceRoot),
  });
  return untilStopped(parent, async (signal) => {
    const listener = await listenMesh(
      config,
      { privateKey, handle },
      {
        port: Number(port),
        limits: meshStatusLimits,
        current: () => readLiveMeshNodeConfig(deviceRoot),
      },
      signal,
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") throw error;
      refuse(
        "UNAVAILABLE",
        `Port ${String(port)} on 127.0.0.1 is already in use. Choose another --port.`,
      );
    });
    process.stderr.write(
      `Listening on 127.0.0.1 port ${listener.port} for: ${config.peers.map(({ nodeId }) => nodeId).join(", ")}. Press Ctrl-C to stop.\n`,
    );
    await listener.closed;
    if (!signal.aborted)
      refuse("UNAVAILABLE", "The listener stopped by itself. Start it again.");
    return { host: "127.0.0.1", port: listener.port };
  });
};

const status: Run = async (args, { paths, signal: parent, warnings }) => {
  const { deviceRoot } = paths;
  const name = String(args.name);
  const { config, privateKey } = trustedSettings(deviceRoot);
  const names = config.peers.map(({ nodeId }) => nodeId);
  if (!names.includes(name))
    refuse(
      "INPUT_INVALID",
      `No trusted device is named ${name}. Trusted: ${names.join(", ")}.`,
    );
  const deps = {
    ...meshDeps(deviceRoot, await pickFreePort()),
    onCloseError: ({ message }: Error) =>
      void warnings.push({
        code: "PROCESS_SUPERVISION",
        message: `${message}: a helper program may still be running.`,
      }),
  };
  const answer = await untilStopped(parent, (signal) =>
    askMeshStatus(config, name, { privateKey }, deps, signal),
  );
  return { name, up: true, ...answer };
};

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["mesh.key", handler(showKey)],
  ["mesh.trust", handler(trust)],
  ["mesh.untrust", handler(untrust)],
  ["mesh.listen", handler(listen)],
  ["mesh.status", handler(status)],
]);
