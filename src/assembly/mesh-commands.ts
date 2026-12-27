import { bindContext } from "../contract/context.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { meshStatusRequest } from "../contract/mesh-status.ts";
import { validateWithSchema } from "../contract/schema.ts";
import { refuse } from "../core/trust/index.ts";
import type { Warning } from "../generated/types.ts";
import { agentSession } from "./approval.ts";
import type { ForegroundHandler } from "./first-party.ts";
import { answerByStart } from "./mesh-answer.ts";
import { readMeshNodeConfig, writeMeshNodeConfig } from "./mesh-config.ts";
import { meshIdentity, type MeshKey, withMeshLock } from "./mesh-identity.ts";
import { listenMesh } from "./mesh-node.ts";
import { answerMeshStatus, meshStatusLimits } from "./mesh-status.ts";

const keyText = (key: MeshKey) => key.publicKeyPem().split("\n")[1] ?? "";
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
      { port: Number(port), limits: meshStatusLimits },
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

export const foreground: ReadonlyMap<string, ForegroundHandler> = new Map([
  ["mesh.key", handler(showKey)],
  ["mesh.listen", handler(listen)],
]);
