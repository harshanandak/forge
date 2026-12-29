import {
  privateRoot,
  privateLocation,
} from "../adapters/fs/private-location.ts";
import { createDeviceFiles } from "../adapters/fs/device-identity.ts";
import { createProcessPort } from "../adapters/process/index.ts";
import type { Unavailable } from "../generated/types.ts";
import type { DeviceFiles } from "../ports/device-files.ts";
import type { ProcessPort } from "../ports/process.ts";
import type { ForgeHandleStore } from "../ports/secret-provider.ts";
import {
  credentialStore,
  type CredentialStore,
  type CredentialStoreOptions,
} from "./cloud-profile.ts";
import { forgeHandleStore } from "./os-handle-store.ts";
import { isUnavailable } from "./secret-provider.ts";

const SUPERVISION = {
  cleanupTimeoutMs: 5000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
  maxConcurrent: 1,
};

let processSlot: Promise<unknown> = Promise.resolve();

function inProcessSlot<T>(run: () => Promise<T>): Promise<T> {
  const result = processSlot.then(run);
  processSlot = result.catch(() => undefined);
  return result;
}

function serialized(store: ForgeHandleStore): ForgeHandleStore {
  return {
    backend: store.backend,
    get: (name) => inProcessSlot(() => store.get(name)),
    set: (name, value) => inProcessSlot(() => store.set(name, value)),
    delete: (name) => inProcessSlot(() => store.delete(name)),
  };
}

export interface CloudCredentialStoreInput {
  readonly root: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly process?: ProcessPort;
  readonly platform?: NodeJS.Platform;
  readonly handles?: ForgeHandleStore | Unavailable;
}

export function cloudCredentialStore(
  files: DeviceFiles,
  input: CloudCredentialStoreInput,
  options: CredentialStoreOptions = {},
): CredentialStore {
  const handles =
    input.handles ??
    forgeHandleStore({
      platform: input.platform ?? process.platform,
      processes:
        input.process ?? createProcessPort({ supervision: SUPERVISION }),
      environment: input.env,
      home: input.home,
      projectRoot: input.root,
      files: createDeviceFiles(privateLocation(input.env, input.home)!),
    });
  return credentialStore(files, {
    renewal: { root: privateRoot(privateLocation(input.env, input.home)!) },
    ...options,
    handles: isUnavailable(handles) ? handles : serialized(handles),
  });
}

export function cloudCredentialStoreFor(
  files: DeviceFiles,
  input: Omit<CloudCredentialStoreInput, "home"> & {
    readonly home: string | undefined;
  },
  options: CredentialStoreOptions = {},
): CredentialStore {
  return cloudCredentialStore(files, { ...input, home: input.home! }, options);
}
