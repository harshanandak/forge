import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import type { MeshExchangeChannel } from "../mesh-exchange.ts";
import {
  ArtifactCleanupFailure,
  fetchArtifact,
  refuseStoppedFetch,
  type ArtifactFetch,
  type FetchedArtifact,
} from "./fetch.ts";

export type DeviceConnection = <T>(
  device: string,
  signal: AbortSignal,
  use: (channel: Pick<MeshExchangeChannel, "exchange">) => Promise<T>,
) => Promise<T>;

function notConnected(error: unknown): never {
  if (
    error instanceof ForgeFailure &&
    error.error.code === "PEER_IDENTITY_MISMATCH"
  )
    refuse(
      "PEER_IDENTITY_MISMATCH",
      "The device that answered is not the one you named. Nothing was stored.",
    );
  return refuse(
    "UNAVAILABLE",
    "This device could not connect to the other device. It may be offline or missing from this device's settings. Nothing was stored.",
  );
}

export async function fetchFromDevice(
  connect: DeviceConnection,
  device: string,
  asked: Omit<ArtifactFetch, "exchange">,
  signal: AbortSignal,
  checkActive: () => void,
): Promise<FetchedArtifact> {
  const downloads: Promise<FetchedArtifact>[] = [];
  const failed: unknown = await connect(device, signal, (channel) => {
    const download = fetchArtifact(
      {
        ...asked,
        exchange: (request, over) => channel.exchange(request, over),
      },
      signal,
    );
    downloads.push(download);
    return download;
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    return await (downloads[0] ?? notConnected(failed));
  } catch (error) {
    try {
      checkActive();
    } catch (stop) {
      if (error instanceof ArtifactCleanupFailure)
        refuseStoppedFetch(stop, error.key);
      throw stop;
    }
    throw error;
  }
}
