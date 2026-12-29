import { ForgeFailure } from "../../contract/failure.ts";
import type { ServiceScope } from "../../core/runtime/index.ts";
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
  if (error instanceof ForgeFailure && error.error.repair) throw error;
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
  onCleanup?: ServiceScope["onCleanup"],
): Promise<FetchedArtifact> {
  let handedOff = false;
  let removal: Promise<boolean> | undefined;
  const remove = (key: string) =>
    (removal ??= Promise.resolve().then(() => asked.store.delete(key)));
  const store: ArtifactFetch["store"] = {
    put(key, body, options) {
      checkActive();
      const write = Promise.resolve().then(() =>
        asked.store.put(key, body, options),
      );
      onCleanup?.(async (succeeded) => {
        if (handedOff)
          return succeeded
            ? undefined
            : {
                code: "SERVICE_CLEANUP_FAILED",
                message: `The fetched copy was kept on this device under the key ${key}.`,
              };
        await write.catch(() => undefined);
        try {
          await remove(key);
          return undefined;
        } catch {
          return {
            code: "SERVICE_CLEANUP_FAILED",
            message: `An unused copy may remain on this device under the key ${key}.`,
          };
        }
      });
      return write;
    },
    delete: remove,
  };
  const downloads: Promise<FetchedArtifact>[] = [];
  const failed: unknown = await connect(device, signal, (channel) => {
    const download = fetchArtifact(
      {
        ...asked,
        store,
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
  let saved: FetchedArtifact;
  try {
    saved = await (downloads[0] ?? notConnected(failed));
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
  try {
    checkActive();
  } catch (stop) {
    try {
      await remove(saved.key);
    } catch {
      refuseStoppedFetch(stop, saved.key);
    }
    throw stop;
  }
  handedOff = true;
  return saved;
}
