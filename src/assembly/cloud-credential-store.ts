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

const SUPERVISION = {
  cleanupTimeoutMs: 5000,
  pollIntervalMs: 25,
  drainTimeoutMs: 250,
  maxConcurrent: 1,
};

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
      files: createDeviceFiles(input.home),
    });
  return credentialStore(files, { ...options, handles });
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
