import { createInterface } from "node:readline/promises";
import { answerCopy, copyFiles, copyPrefix } from "./mesh-copy.ts";
import { meshFiles } from "./mesh-file-access.ts";
import type { Overview } from "./mesh-overview.ts";
import { askTools, toolsPrefix, toolBytes } from "./mesh-tool-request.ts";
import { redactDiagnosticPaths } from "../contract/rooted-paths.ts";
import { lookup } from "node:dns/promises";
import { listenAddresses } from "./mesh-listen-addresses.ts";
import { tailSelf } from "./mesh-tailscale.ts";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gitRunner } from "./agent-config/git-sync.ts";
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
import {
  attendedSession,
  agentSession,
  consumeOwnerApproval,
} from "./approval.ts";
import type { ForegroundHandler } from "./first-party.ts";
import type { DeviceConnection } from "./artifact-transfer/connect.ts";
import { FORMAT, MESSAGE_BYTES, PIECE_MS } from "./artifact-transfer/format.ts";
import { answerList, gatherList, listPrefix } from "./mesh-list.ts";
import { answerTools } from "./mesh-tools.ts";
import { checkCall } from "./tool-guard.ts";
import {
  answerSettingsBundle,
  settingsLocation,
  settingsPrefix,
} from "./agent-config/settings-carrier.ts";
import { pullSettings } from "./agent-config/settings-pull.ts";
import { answerByStart } from "./mesh-answer.ts";
import {
  backupGuard,
  importGuard,
  inspectGuard,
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
  const decision = checkCall(
    {
      server: "desktop-commander",
      tool: "start_process",
      arguments: args,
      homeDir: homedir(),
      forgeDir: paths.deviceRoot,
      platform: process.platform,
    },
    readGuard(paths.deviceRoot),
  );
  if (decision.result === "run") return { decision: "allowed", rule: null };
  return {
    decision: decision.result === "block" ? "refused" : "needs approval",
    rule: decision.rule,
  };
};
const setGuard: Run = async ({ file, reset }, { paths, request }) => {
  const root = paths.deviceRoot;
  const next = importGuard(String(file));
  const before = inspectGuard(root, reset === true);
  if (!before.ok && !before.snapshot) readGuard(root);
  const changes = (rules: typeof next, other: typeof next) =>
    rules.flatMap((rule, i) =>
      isDeepStrictEqual(rule, other[i])
        ? []
        : [`user-${i + 1} ${JSON.stringify(rule)}`],
    );
  const ask = before.ok
    ? `Replace extra rules? Removed: ${changes(before.rules, next).join(", ") || "none"}. Added: ${changes(next, before.rules).join(", ") || "none"}.`
    : `${before.file} is damaged (${before.problem}). Keep a backup copy beside it and replace it with ${next.length} rule(s)?`;
  const approval = await paths.attendedApproval?.(ask, ask);
  if (!approval || !consumeOwnerApproval(approval, request.op, request.input))
    refuse(
      "APPROVAL_REQUIRED",
      "Only a person in a terminal can replace guard rules.",
    );
  return withMeshLock(root, () => {
    const current = inspectGuard(root, reset === true);
    if (!isDeepStrictEqual(before, current))
      refuse(
        "INPUT_CONFLICT",
        "Guard rules changed while you were confirming. Run it again.",
      );
    const backup = current.ok ? undefined : backupGuard(root, current.snapshot);
    writeGuard(root, next, current.ok ? undefined : current.snapshot);
    return backup ? { rules: next.length, backup } : { rules: next.length };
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
  const publicKey = (await import("node:crypto"))
    .createPublicKey(key.privateKey)
    .export({ format: "jwk" }).x!;
  return {
    name: config.nodeId,
    role: config.role,
    key: text,
    files: config.files === true,
    publicKey,
    mintCommand: `forge serve device mint --data-dir /srv/forge-serve --project my-project --device ${config.nodeId} --session main --ttl-ms 604800000 --public-key ${publicKey}`,
    settings: config.settings !== undefined,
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
const settings: Run = async ({ mode, path }, { paths, request, signal }) => {
  const dir =
    mode === "on" ? resolve(typeof path === "string" ? path : paths.root) : "";
  if (dir) {
    const location = await settingsLocation(
      gitRunner(dir, 30_000, signal, true),
    );
    if (location === "nested")
      refuse(
        "INPUT_INVALID",
        "The settings folder is part of a larger Git repository. Sharing would send the entire repository and its history. Make the settings folder its own Git repository.",
      );
    if (location !== "root")
      refuse(
        "INPUT_INVALID",
        "Choose the root of a Git working tree as the settings folder.",
      );
  }
  const ask = dir
    ? `Share committed settings from ${quoteDisplayText(dir)} with trusted devices.`
    : "Stop trusted devices fetching settings from this device.";
  const ok = await paths.attendedApproval?.(ask, ask);
  if (!ok || !consumeOwnerApproval(ok, request.op, request.input))
    refuse("APPROVAL_REQUIRED", "Run forge mesh settings in a terminal.");
  await withMeshLock(paths.deviceRoot, () => {
    const { settings: _s, ...c } = readMeshNodeConfig(paths.deviceRoot);
    writeMeshNodeConfig(paths.deviceRoot, dir ? { ...c, settings: dir } : c);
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
    [copyPrefix]: { bytes: MESSAGE_BYTES, exchangeMs: PIECE_MS },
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
export async function answerDevices(
  deviceRoot: string,
  port: number,
  signal: AbortSignal,
  addresses?: () => Promise<string[]>,
  copy = false,
): Promise<
  MeshListener & {
    names: readonly string[];
    files: ReturnType<typeof meshFiles>;
  }
> {
  const { config, privateKey } = trustedSettings(deviceRoot);
  const { openArtifactRequests } = await import("./artifact-requests.ts");
  const { LocalState } = await import("./state.ts");
  const records = LocalState.deviceRecords(deviceRoot);
  const artifacts = openArtifactRequests(deviceRoot, records);
  const tools = answerTools(deviceRoot);
  const lifetime = new AbortController();
  const writes = new Set<Promise<unknown>>();
  const files = meshFiles(deviceRoot, copy, lifetime.signal, writes);
  async function release() {
    lifetime.abort();
    await Promise.allSettled(writes);
    try {
      await tools.close();
    } finally {
      artifacts.close();
      await records.close();
    }
  }
  const handle = answerByStart({
    [meshStatusRequest]: answerMeshStatus(deviceRoot),
    [FORMAT]: artifacts.handle,
    [toolsPrefix.trimEnd()]: tools.handle,
    [copyPrefix.trimEnd()]: answerCopy(deviceRoot, copy, files),
    [listPrefix.trimEnd()]: answerList(deviceRoot),
    [settingsPrefix.trimEnd()]: answerSettingsBundle(deviceRoot),
  });
  try {
    const { markListener } = await import("./mesh-pair.ts");
    const listener = await listenMesh(
      config,
      { privateKey, handle },
      {
        port,
        ...(addresses && { addresses, bindings: markListener(deviceRoot) }),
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
    return { ...listener, closed, close, names, files };
  } catch (error) {
    await release();
    throw error;
  }
}

const listen: Run = async (
  { port, on = [], address, copy },
  { paths, signal: parent },
) => {
  const kinds = on as string[];
  const { deviceRoot } = paths;
  if (agentSession(process.env))
    refuse(
      "HUMAN_REQUIRED",
      "Only a person can start listening. Run this command yourself, outside an agent session.",
    );
  if (copy) {
    if (!attendedSession({ env: process.env }))
      refuse("HUMAN_REQUIRED", "Run this command yourself in a terminal.");
    if (!readLiveMeshNodeConfig(deviceRoot).files)
      refuse("INPUT_INVALID", "Run forge mesh files on first.");
    if (process.platform !== "linux" && process.platform !== "win32")
      refuse("UNAVAILABLE", "File copying requires Linux or Windows.");
    const terminal = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      const answer = await terminal.question(
        "Allow paired devices to read and create files while listening? [y/N] ",
        parent ? { signal: parent } : {},
      );
      if (!/^y(es)?$/i.test(answer.trim()))
        refuse("APPROVAL_REQUIRED", "File access declined.");
    } finally {
      terminal.close();
    }
  }
  return untilStopped(parent, async (signal) => {
    const files = kinds.includes("lan")
      ? (await import("./mesh-pair.ts")).pairingFiles(deviceRoot)
      : undefined;
    const chosen = Number(
      port ??
        (Number(files?.read("listener-port")) || (kinds.length ? meshPort : 0)),
    );
    if (files && (!Number.isInteger(chosen) || chosen < 1 || chosen > 65535))
      refuse("INPUT_INVALID", "Choose a valid --port.");
    const listener = await answerDevices(
      deviceRoot,
      chosen,
      signal,
      kinds.length || address !== undefined
        ? listenAddresses(kinds, address as string | undefined, () =>
            tailSelf(meshDeps(deviceRoot, 0), signal),
          )
        : undefined,
      copy === true,
    ).catch((error: NodeJS.ErrnoException) => {
      if (
        error.code !== "EADDRINUSE" &&
        !(error.code === "EACCES" && error.syscall === "listen")
      )
        throw error;
      refuse(
        "UNAVAILABLE",
        `Port ${chosen} on ${"address" in error ? String(error.address) : "127.0.0.1"} is already in use or blocked. Choose another --port.`,
      );
    });
    try {
      files?.write("listener-port", String(listener.port));
    } catch {
      process.stderr.write(
        "Could not save the listener port. Use --port next time.\n",
      );
    }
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

const remoteTools: Run = async (args, { paths, signal, warnings }) => {
  const limits = { ...pieceLimits, idleMs: 60000, exchangeMs: 60000 };
  const warn = warnOnClose(warnings);
  const connect = connectTrusted(paths.deviceRoot, warn, limits);
  const { name, tool, arguments: input } = args;
  return untilStopped(signal, (cancel) =>
    askTools(connect, String(name), tool, input, cancel, (w) =>
      warnings.push(w),
    ),
  );
};
export async function meshOverview(
  paths: Pick<Call[2], "deviceRoot" | "root">,
  signal: AbortSignal,
): Promise<Overview> {
  const { overview } = await import("./mesh-overview.ts");
  return overview(paths, signal, async () =>
    meshDeps(paths.deviceRoot, await pickFreePort()),
  );
}
const status: Run = async (args, { paths, signal: parent, warnings }) => {
  const { deviceRoot } = paths;
  if (args.name === undefined)
    return untilStopped(parent, (signal) => meshOverview(paths, signal));
  const name = args.name as string;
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

const pairing: Run = async (
  { port, on, address },
  { request, paths, signal },
) => {
  if (!process.stdout.isTTY || !attendedSession({ env: process.env }))
    refuse("HUMAN_REQUIRED", "Run this command yourself in a terminal.");
  const { pair } = await import("./mesh-pair.ts");
  return untilStopped(signal, (s) =>
    pair(
      paths.deviceRoot,
      request.op === "mesh.invite",
      port,
      s,
      on,
      address as string | undefined,
    ),
  );
};

const copy: Run = async ({ from, to }, { paths, signal, warnings }) =>
  untilStopped(signal, async (cancel) => {
    try {
      return await copyFiles(
        paths.deviceRoot,
        String(from),
        String(to),
        cancel,
        connectTrusted(paths.deviceRoot, warnOnClose(warnings)),
      );
    } catch (error) {
      if (
        error instanceof ForgeFailure &&
        error.error.message.includes(
          "Sharing off. Enable mesh files and restart with --copy.",
        )
      )
        throw new ForgeFailure({
          ...error.error,
          repair:
            "Run forge mesh files on, then forge mesh listen --copy on the other device.",
        });
      throw error;
    }
  });

const settingsPull: Run = async (
  { name, path },
  { paths, request, signal, warnings },
) => {
  const device = String(name);
  trustedDevice(paths.deviceRoot, device);
  const dir = resolve(typeof path === "string" ? path : paths.root);
  const ask = `Pull settings from ${quoteDisplayText(device)} into ${quoteDisplayText(dir)} without applying them?`;
  const ok = await paths.attendedApproval?.(ask, ask);
  if (!ok || !consumeOwnerApproval(ok, request.op, request.input))
    refuse(
      "APPROVAL_REQUIRED",
      "Only a person in a terminal can pull settings.",
    );
  return untilStopped(signal, (cancel) =>
    pullSettings(
      dir,
      device,
      cancel,
      connectTrusted(paths.deviceRoot, warnOnClose(warnings)),
    ),
  );
};

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["mesh.guard-set", handler(setGuard)],
  ["mesh.guard-check", handler(checkGuard)],
  ["mesh.tools-list", handler(remoteTools)],
  ["mesh.tools-call", handler(remoteTools)],
  ["mesh.tools-add", handler(changeTools)],
  ["mesh.tools-on", handler(changeTools)],
  ["mesh.tools-off", handler(changeTools)],
  ["mesh.invite", handler(pairing)],
  ["mesh.join", handler(pairing)],
  ["mesh.key", handler(showKey)],
  ["mesh.trust", handler(trust)],
  ["mesh.untrust", handler(untrust)],
  ["mesh.listen", handler(listen)],
  ["mesh.files", handler(files)],
  ["mesh.settings", handler(settings)],
  ["mesh.settings-pull", handler(settingsPull)],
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
  ["mesh.copy", handler(copy)],
  ["mesh.status", handler(status)],
]);
