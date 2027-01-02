import type { KeyObject } from "node:crypto";
import { ForgeFailure } from "../contract/failure.ts";
import type { MeshNodeConfig } from "../contract/mesh-config.ts";
import {
  decodeStatus,
  encodeRefusal,
  encodeStatus,
  encodeStatusRequest,
  meshStatusBytes,
  isStatusRequest,
  type MeshRefusal,
  type MeshStatus,
} from "../contract/mesh-status.ts";
import { buildIdentity, type BuildIdentity } from "../version.ts";
import type {
  MeshAnswer,
  MeshExchangeChannel,
  MeshLimits,
} from "./mesh-exchange.ts";
import { peerRoutes, withPeer, type MeshNodeDeps } from "./mesh-node.ts";
import { sampleMeshTelemetry } from "./mesh-telemetry-sampler.ts";

export const meshStatusLimits: MeshLimits = {
  messageBytes: meshStatusBytes,
  idleMs: 5000,
  exchangeMs: 5000,
};
const routeNames: Readonly<Record<string, string>> = {
  "lan-mdns": "LAN",
  tailscale: "Tailscale",
  "ssh-opentunnel": "SSH",
};
const commit = /^[a-f0-9]{40}$/;
const refusalText: Record<MeshRefusal, string> = {
  invalid_request: "could not read this request",
  unknown_kind: "does not know this kind of request",
  unknown_version: "does not support this version of the request",
  load_unavailable: "could not measure its load",
};

export function answerMeshStatus(
  deviceRoot: string,
  build: BuildIdentity = buildIdentity,
  sample: typeof sampleMeshTelemetry = sampleMeshTelemetry,
): MeshAnswer["handle"] {
  const answered = new WeakSet<AbortSignal>();
  return async (request, _, connection) => {
    if (answered.has(connection))
      throw new Error("One answer is given per connection");
    answered.add(connection);
    if (!isStatusRequest(request)) return encodeRefusal("invalid_request");
    try {
      return encodeStatus({
        forge: {
          version: build.version,
          commit:
            build.commit && commit.test(build.commit) ? build.commit : null,
          modified: build.dirty,
        },
        load: await sample(deviceRoot, connection),
      });
    } catch {
      return encodeRefusal("load_unavailable");
    }
  };
}

function failed(
  code: string,
  message: string,
  repair: string,
  retry: "safe" | "never" = "never",
) {
  return new ForgeFailure({ code, message, repair, retry });
}
function helperNote(stops: readonly string[]) {
  return stops.length
    ? ` ${stops.join(". ")}: a helper program may still be running.`
    : "";
}
function explain(
  error: unknown,
  peer: string,
  tried: readonly string[],
  connected: boolean,
  stops: readonly string[],
): unknown {
  const reason = error instanceof ForgeFailure ? error.error : undefined;
  const also = helperNote(stops);
  if (reason?.code === "TRANSPORT_UNREACHABLE")
    return failed(
      reason.code,
      tried.length
        ? `${peer} could not be reached. Routes tried: ${tried.join(", ")}.${also}`
        : `${peer} has no route this device can use.${also}`,
      !tried.length
        ? `Run forge mesh trust for ${peer} again with the same name, role and key, and add --replace, --port and one of --ssh, --lan or --tailscale.`
        : `Check that ${peer} is on and listening, that the saved port is the one it printed, and that this device can connect to it.${tried.includes("SSH") ? " For SSH, ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes to it must work without a question." : ""}`,
      "safe",
    );
  if (reason?.code === "PEER_IDENTITY_MISMATCH")
    return failed(
      reason.code,
      `The device that answered did not prove it is ${peer}. Nothing was asked. Routes tried: ${tried.join(", ")}.${also}`,
      `Compare the key and role shown on ${peer} with the ones trusted here.`,
    );
  if (reason) return error;
  return connected
    ? failed(
        "UNAVAILABLE",
        `${peer} connected but stopped before it answered.${also}`,
        `Check that ${peer} is still listening, then ask again.`,
      )
    : failed(
        "AUTH_FORBIDDEN",
        `${peer} did not accept this device. It may be busy, or it may not trust this device.${also}`,
        `Try again shortly. If this keeps happening, on ${peer}, trust this device with its exact name, role and key, then start listening again.`,
      );
}

export async function askPeer<T>(
  config: MeshNodeConfig,
  nodeId: string,
  self: { privateKey: KeyObject },
  deps: MeshNodeDeps,
  signal: AbortSignal,
  use: (channel: MeshExchangeChannel) => Promise<T>,
  stops: string[] = [],
): Promise<T> {
  const tried = peerRoutes(config, nodeId, deps).map(
    ({ kind }) => routeNames[kind] ?? kind,
  );
  function onCloseError(error: Error) {
    stops.push(error.message);
    deps.onCloseError?.(error);
  }
  let connected = false;
  try {
    return await withPeer(
      config,
      nodeId,
      self,
      { ...deps, onCloseError },
      signal,
      (channel) => {
        connected = true;
        return use(channel);
      },
    );
  } catch (error) {
    if (signal.aborted && !stops.length) throw error;
    if (signal.aborted)
      throw failed(
        "UNAVAILABLE",
        `Asking ${nodeId} was stopped. ${stops.join(". ")}.`,
        "Look for an ssh or tailscale process that is still running and end it.",
      );
    throw explain(error, nodeId, tried, connected, stops);
  }
}

export async function askMeshStatus(
  config: MeshNodeConfig,
  nodeId: string,
  self: { privateKey: KeyObject },
  deps: MeshNodeDeps,
  signal: AbortSignal,
): Promise<MeshStatus> {
  const stops: string[] = [];
  const limited = { ...deps, limits: { ...meshStatusLimits, ...deps.limits } };
  const reply = await askPeer(
    config,
    nodeId,
    self,
    limited,
    signal,
    (peer) => peer.exchange(encodeStatusRequest(), signal),
    stops,
  );
  const answer = decodeStatus(reply);
  const also = helperNote(stops);
  if (answer === undefined)
    throw failed(
      "OUTPUT_INVALID",
      `${nodeId} sent an answer this Forge cannot read.${also}`,
      "Use the same Forge version on both devices.",
    );
  if (typeof answer === "string")
    throw failed(
      answer === "load_unavailable" ? "UNAVAILABLE" : "UNSUPPORTED",
      `${nodeId} ${refusalText[answer]}.${also}`,
      answer === "load_unavailable"
        ? `Run forge doctor on ${nodeId}.`
        : "Use the same Forge version on both devices.",
    );
  return answer;
}
