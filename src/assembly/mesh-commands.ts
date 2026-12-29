import { askTools } from "./mesh-tool-request.ts";
import { redactDiagnosticPaths } from "../contract/rooted-paths.ts";
import { lookup } from "node:dns/promises";
import { isIPv4 } from "node:net";
import { tailSelf } from "./mesh-tailscale.ts";
import { homedir, networkInterfaces } from "node:os";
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
import { meshStatusBytes, meshStatusRequest } from "../contract/mesh-status.ts";
import { validateWithSchema } from "../contract/schema.ts";
import { refuse } from "../core/trust/index.ts";
import type { Warning } from "../generated/types.ts";
import { agentSession, consumeOwnerApproval } from "./approval.ts";
import type { ForegroundHandler } from "./first-party.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { FORMAT, MESSAGE_BYTES, PIECE_MS } from "./artifact-transfer/format.ts";
import { answerList, gatherList, listPrefix } from "./mesh-list.ts";
import {
  answerTools,
  guardDecision,
  toolsPrefix,
  toolBytes,
} from "./mesh-tools.ts";
import { answerByStart } from "./mesh-answer.ts";
import {
  importGuard,
  readGuard,
  writeGuard,
  hasMeshNodeConfig,
  checkToolServer,
  disableMeshTools,
  readMeshTools,
  writeMeshTools,
  readLiveMeshNodeConfig,
  readMeshNodeConfig,
  writeMeshNodeConfig,
} from "./mesh-config.ts";
import type { MeshLimits } from "./mesh-exchange.ts";
import { meshIdentity, type MeshKey, withMeshLock } from "./mesh-identity.ts";
import {
  listenMesh,
  type MeshListener,
  type MeshNodeDeps,
  peerRoutes,
} from "./mesh-node.ts";
import { answerMeshStatus, askMeshStatus, askPeer } from "./mesh-status.ts";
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
) => object | Promise<object>;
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
        `Invalid arguments. See forge ${(target.declaration.cli ?? op).replaceAll(".", " ")} --help.`,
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

const checkGuard: Run = (args, { paths }) => {
  const decision = guardDecision(
    paths.deviceRoot,
    "desktop-commander",
    "start_process",
    args,
  );
  if (decision.result === "run") return { decision: "allowed", rule: null };
  return {
    decision: decision.result === "block" ? "refused" : "needs approval",
    rule: decision.rule,
  };
};
const setGuard: Run = async ({ file }, { paths, request }) => {
  const root = paths.deviceRoot;
  const next = importGuard(String(file));
  const before = readGuard(root);
  const changes = (rules: typeof next, other: typeof next) =>
    rules.flatMap((rule, i) =>
      isDeepStrictEqual(rule, other[i])
        ? []
        : [`user-${i + 1} ${JSON.stringify(rule)}`],
    );
  const ask = `Replace extra rules? Removed: ${changes(before, next).join(", ") || "none"}. Added: ${changes(next, before).join(", ") || "none"}.`;
  const approval = await paths.attendedApproval?.(ask, ask);
  if (!approval || !consumeOwnerApproval(approval, request.op, request.input))
    refuse(
      "APPROVAL_REQUIRED",
      "Only a person in a terminal can replace guard rules.",
    );
  return withMeshLock(root, () => {
    if (!isDeepStrictEqual(before, readGuard(root)))
      refuse(
        "INPUT_CONFLICT",
        "Guard rules changed while you were confirming. Run it again.",
      );
    writeGuard(root, next);
    return { rules: next.length };
  });
};

function toolsStatus(server: ReturnType<typeof readMeshTools>) {
  if (!server) return { enabled: false };
  const { enabled, name, since } = server;
  return { enabled, name, since };
}
const changeTools: Run = async (args, { request, paths, warnings }) => {
  const { deviceRoot } = paths;
  if (request.op === "mesh.tools-off") {
    try {
      return await withMeshLock(deviceRoot, () => {
        const current = disableMeshTools(deviceRoot);
        if (current !== "removed") return toolsStatus(current);
        warnings.push({
          code: "TOOLS_REMOVED",
          message: "Settings removed. Run forge mesh tools add again.",
        });
        return { enabled: false };
      });
    } catch (error) {
      const cause = redactDiagnosticPaths(String(error));
      refuse(
        "UNAVAILABLE",
        `Tool access may still be on. Fix the problem and retry forge mesh tools off. ${cause}`,
      );
    }
  }
  const before = readMeshTools(deviceRoot, true);
  const add = request.op === "mesh.tools-add";
  if (add && before && args.replace !== true)
    refuse(
      "INPUT_CONFLICT",
      "A server is already saved. Use --replace to replace it.",
    );
  const server = add
    ? {
        name: String(args.name),
        program: String(args.program),
        args: [...((args.arg ?? []) as string[])],
      }
    : before;
  if (!server)
    refuse("INPUT_INVALID", "Choose a server first with forge mesh tools add.");
  checkToolServer(server);
  const command = [server.program, ...server.args]
    .map(quoteDisplayText)
    .join(" ");
  const ask = add
    ? `${before ? "Replace the server with" : "Save"} ${server.name}: ${command}. Tools will be off. Built-in guard rules know the tools of desktop-commander only.`
    : `Enable ${server.name}: ${command}. Every paired device then has the full power of this OS user on this device. Forge is not a sandbox.`;
  const approval = await paths.attendedApproval?.(ask, ask);
  if (!approval || !consumeOwnerApproval(approval, request.op, request.input))
    refuse(
      "APPROVAL_REQUIRED",
      "Only a person in a terminal can add or enable a tool server.",
    );
  return withMeshLock(deviceRoot, () => {
    if (!isDeepStrictEqual(before, readMeshTools(deviceRoot, true)))
      refuse(
        "INPUT_CONFLICT",
        "Tool settings changed while you were confirming. Run it again.",
      );
    checkToolServer(server);
    return toolsStatus(
      add
        ? writeMeshTools(deviceRoot, server, false)
        : enableTools(deviceRoot, server),
    );
  });
};

export function enableTools(
  root: string,
  server: Parameters<typeof writeMeshTools>[1],
): ReturnType<typeof writeMeshTools> {
  try {
    return writeMeshTools(root, server, true);
  } catch (error) {
    refuse(
      "UNAVAILABLE",
      "Tool access may be on. Run forge mesh tools off. " +
        redactDiagnosticPaths(String(error)),
    );
  }
}
function keyTools(root: string) {
  try {
    return toolsStatus(readMeshTools(root, true));
  } catch {
    return { enabled: "unknown" };
  }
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
    files: config.files === true,
    tools: keyTools(deviceRoot),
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
      "This route cannot be used. For --ssh give user@host with a plain host name or address, and pass --known-hosts <file> pointing to a known_hosts file without spaces in its path.",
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
    `${before ? "Replace the trusted device" : "Trust the device"} ${format(String(name))} with role ${String(role)} and key ${key}. ${route.words ? `This device reaches it by ${route.kind}: ${format(route.words)}. ` : ""}It can ask this device for its status and copy the files you offer it while this device listens. When file listing is on it can also list any folder you can access.`;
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

const files: Run = async ({ mode }, { paths, request }) => {
  const ask =
    mode === "on"
      ? "Let all trusted devices list names and metadata in any folder you can access while listening."
      : "Stop trusted devices listing folders on this device.";
  const approval = await paths.attendedApproval?.(ask, ask);
  if (!approval || !consumeOwnerApproval(approval, request.op, request.input))
    refuse(
      "APPROVAL_REQUIRED",
      "Run forge mesh files on or off yourself in a terminal and confirm it.",
    );
  await withMeshLock(paths.deviceRoot, () => {
    const config = readMeshNodeConfig(paths.deviceRoot);
    writeMeshNodeConfig(paths.deviceRoot, { ...config, files: mode === "on" });
  });
  return { mode };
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
  if (!config.peers.length || !own)
    refuse("INPUT_INVALID", "This device trusts no other device yet.", {
      repair:
        "Use forge mesh trust first, with the key that forge mesh key shows on the other device.",
    });
  if (!config.enabled)
    refuse("INPUT_INVALID", "Device connections are off on this device.", {
      repair:
        'In mesh-node.json in this device\'s Forge folder, set "enabled" to true and "role" to "worker" or "hub".',
    });
  return { config, privateKey: own.privateKey };
}
function trustedDevice(deviceRoot: string, name: string) {
  const settings = trustedSettings(deviceRoot);
  const names = settings.config.peers.map(({ nodeId }) => nodeId);
  if (!names.includes(name))
    refuse(
      "INPUT_INVALID",
      `No trusted device is named ${JSON.stringify(name)}. Trusted: ${names.join(", ")}.`,
      { repair: "Use one of these names, or forge mesh trust to add it." },
    );
  return settings;
}

const pieceLimits = {
  messageBytes: MESSAGE_BYTES,
  idleMs: PIECE_MS,
  exchangeMs: PIECE_MS,
};
export const listenLimits: MeshLimits = {
  ...pieceLimits,
  requestBytes: meshStatusBytes,
  requests: {
    [listPrefix]: { bytes: 256 * 1024, exchangeMs: PIECE_MS },
    [toolsPrefix]: { bytes: toolBytes, exchangeMs: 60000 },
  },
};
export const connectTrusted =
  (
    deviceRoot: string,
    onCloseError?: (error: Error) => void,
    limits: MeshLimits = pieceLimits,
  ): DeviceConnection =>
  async (device, signal, use) => {
    const { config, privateKey } = trustedDevice(deviceRoot, device);
    const deps = {
      ...meshDeps(deviceRoot, await pickFreePort()),
      limits,
      ...(onCloseError && { onCloseError }),
    };
    return askPeer(config, device, { privateKey }, deps, signal, use);
  };

const meshPort = 4820;
export function listenAddresses(
  on: string[],
  address: string | undefined,
  tail: () => Promise<string | undefined>,
  interfaces: () => Record<
    string,
    { address: string; internal: boolean }[] | undefined
  > = networkInterfaces,
): () => Promise<string[]> {
  let selected: string | undefined;
  let first = true;
  return async () => {
    const result: string[] = [];
    if (on.includes("lan")) {
      const candidates = Object.entries(interfaces()).flatMap(
        ([name, entries]) =>
          (entries ?? [])
            .filter(
              (e) =>
                !e.internal &&
                isIPv4(e.address) &&
                /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(e.address),
            )
            .map((e) => ({ name, ip: e.address })),
      );
      if (first) {
        if (!address && candidates.length > 1)
          refuse(
            "INPUT_INVALID",
            `Choose --address <ip>: ${candidates.map((c) => quoteDisplayText(c.name) + " " + c.ip).join(", ")}`,
          );
        selected = candidates.find(
          (c) => address === undefined || address === c.ip,
        )?.ip;
        if (!selected)
          refuse(
            "INPUT_INVALID",
            "Choose a private IPv4 address on this device with --address.",
          );
      }
      if (selected && candidates.some((c) => c.ip === selected))
        result.push(selected);
    }
    if (on.includes("tailscale")) {
      const ip = await tail().catch(() => undefined);
      if (first && !ip)
        refuse(
          "UNAVAILABLE",
          "Tailscale is not running or has no IPv4 address. Start Tailscale, sign in and try again.",
        );
      if (ip && (address === undefined || on.includes("lan") || address === ip))
        result.push(ip);
    }
    if (first && address !== undefined && !result.includes(address))
      refuse(
        "INPUT_INVALID",
        "Choose an address on the requested network of this device.",
      );
    first = false;
    return result;
  };
}
export async function answerDevices(
  deviceRoot: string,
  port: number,
  signal: AbortSignal,
  addresses?: () => Promise<string[]>,
): Promise<MeshListener & { names: readonly string[] }> {
  const { config, privateKey } = trustedSettings(deviceRoot);
  const { openArtifactRequests } = await import("./artifact-requests.ts");
  const { LocalState } = await import("./state.ts");
  const records = LocalState.deviceRecords(deviceRoot);
  const artifacts = openArtifactRequests(deviceRoot, records);
  const tools = answerTools(deviceRoot);
  async function release() {
    await tools.close();
    artifacts.close();
    await records.close();
  }
  const handle = answerByStart({
    [meshStatusRequest]: answerMeshStatus(deviceRoot),
    [FORMAT]: artifacts.handle,
    [toolsPrefix.trimEnd()]: tools.handle,
    [listPrefix.trimEnd()]: answerList(deviceRoot),
  });
  try {
    const listener = await listenMesh(
      config,
      { privateKey, handle },
      {
        port,
        ...(addresses && { addresses }),
        limits: listenLimits,
        current: () => readLiveMeshNodeConfig(deviceRoot),
      },
      signal,
    );
    const closed = listener.closed.finally(release);
    async function close() {
      await listener.close();
      await closed;
    }
    const names = config.peers.map(({ nodeId }) => nodeId);
    return { ...listener, closed, close, names };
  } catch (error) {
    await release();
    throw error;
  }
}

const listen: Run = async (
  { port, on = [], address },
  { paths, signal: parent },
) => {
  const kinds = on as string[];
  const chosen = Number(port ?? (kinds.length ? meshPort : 0));
  const { deviceRoot } = paths;
  if (agentSession(process.env))
    refuse(
      "HUMAN_REQUIRED",
      "Only a person can start listening. Run this command yourself, outside an agent session.",
    );
  return untilStopped(parent, async (signal) => {
    const listener = await answerDevices(
      deviceRoot,
      chosen,
      signal,
      kinds.length || address !== undefined
        ? listenAddresses(kinds, address as string | undefined, () =>
            tailSelf(meshDeps(deviceRoot, 0), signal),
          )
        : undefined,
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EADDRINUSE") throw error;
      refuse(
        "UNAVAILABLE",
        `Port ${chosen} on ${"address" in error ? String(error.address) : "127.0.0.1"} is already in use. Choose another --port.`,
      );
    });
    process.stderr.write(
      `Listening on ${listener.hosts.join(", ")} port ${listener.port} for: ${listener.names.join(", ")}. Press Ctrl-C to stop.\n`,
    );
    await listener.closed;
    if (!signal.aborted)
      refuse("UNAVAILABLE", "The listener stopped by itself. Start it again.");
    return {
      host: kinds.length ? listener.hosts : "127.0.0.1",
      port: listener.port,
    };
  });
};

const warnOnClose =
  (warnings: Warning[]) =>
  ({ message }: Error) =>
    void warnings.push({
      code: "PROCESS_SUPERVISION",
      message: `${message}: a helper program may still be running.`,
    });

const remoteTools: Run = async (
  { name, tool, arguments: args },
  { paths, signal, warnings },
) =>
  untilStopped(signal, (cancel) =>
    askTools(
      connectTrusted(paths.deviceRoot, warnOnClose(warnings), {
        ...pieceLimits,
        idleMs: 60000,
        exchangeMs: 60000,
      }),
      String(name),
      tool,
      args,
      cancel,
    ),
  );
const status: Run = async (args, { paths, signal: parent, warnings }) => {
  const { deviceRoot } = paths;
  const name = String(args.name);
  const { config, privateKey } = trustedDevice(deviceRoot, name);
  const deps = {
    ...meshDeps(deviceRoot, await pickFreePort()),
    onCloseError: warnOnClose(warnings),
  };
  const answer = await untilStopped(parent, (signal) =>
    askMeshStatus(config, name, { privateKey }, deps, signal),
  );
  return { name, up: true, ...answer };
};

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["mesh.guard-set", handler(setGuard)],
  ["mesh.guard-check", handler(checkGuard)],
  ["mesh.tools-list", handler(remoteTools)],
  ["mesh.tools-call", handler(remoteTools)],
  ["mesh.tools-add", handler(changeTools)],
  ["mesh.tools-on", handler(changeTools)],
  ["mesh.tools-off", handler(changeTools)],
  ["mesh.key", handler(showKey)],
  ["mesh.trust", handler(trust)],
  ["mesh.untrust", handler(untrust)],
  ["mesh.listen", handler(listen)],
  ["mesh.files", handler(files)],
  [
    "mesh.list",
    handler(async ({ name, path = "" }, { paths, signal, warnings }) =>
      untilStopped(signal, async (cancel) => {
        const result = await connectTrusted(
          paths.deviceRoot,
          warnOnClose(warnings),
        )(String(name), cancel, (channel) =>
          gatherList(channel, cancel, String(path)),
        );
        if ("error" in result) refuse("UNAVAILABLE", result.error);
        return result;
      }),
    ),
  ],
  ["mesh.status", handler(status)],
]);
