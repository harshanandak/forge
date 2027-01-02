import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createDeviceFiles } from "../adapters/fs/device-identity.ts";
import { processStartTime } from "../adapters/process/index.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import { ForgeFailure } from "../contract/failure.ts";

const file = "node-key.pem";
const lockAttempts = 200;
const lockRetryMs = 25;

const busy = (error: unknown) =>
  error instanceof ForgeFailure && error.error.code === "INPUT_CONFLICT";

function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (busy(error) || (error instanceof ForgeFailure && error.error.repair))
      throw error;
    throw new ForgeFailure({
      code: "ACCOUNT_INTEGRITY",
      message:
        "This device's mesh key could not be read or saved safely. Forge left any existing key file unchanged.",
      repair:
        "Restore the key file from a backup. If you move it away instead, Forge makes a new key and your other devices must pin that one.",
      retry: "never",
    });
  }
}

const encode = (key: KeyObject) =>
  key.export({ format: "pem", type: "pkcs8" }).toString();

export class MeshKey {
  readonly #key: KeyObject;
  constructor(key: KeyObject) {
    this.#key = key;
  }
  get privateKey(): KeyObject {
    return this.#key;
  }
  publicKeyPem(): string {
    return createPublicKey(this.#key)
      .export({ format: "pem", type: "spki" })
      .toString()
      .trim();
  }
}

function decode(text: string): MeshKey {
  const key = createPrivateKey(text);
  if (key.asymmetricKeyType !== "ed25519" || encode(key) !== text)
    throw new Error("Not a mesh key");
  return new MeshKey(key);
}

export interface MeshIdentity {
  read(): MeshKey | undefined;
  acquire(): Promise<MeshKey>;
  write(key: MeshKey): void;
}

const openFiles = (deviceRoot: string, verifyOnly = false) =>
  createDeviceFiles(
    { deviceRoot },
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles(), {
          requireOwner: true,
          verifyOnly,
        })
      : undefined,
    "mesh",
    processStartTime,
  );

export async function withMeshLock<T>(
  deviceRoot: string,
  run: () => T,
): Promise<T> {
  for (let tries = 1; ; tries++) {
    let lock;
    try {
      lock = guarded(() => openFiles(deviceRoot).lock());
    } catch (error) {
      if (!busy(error) || tries >= lockAttempts) throw error;
      await wait(lockRetryMs);
      continue;
    }
    try {
      return run();
    } finally {
      lock.release();
    }
  }
}

export function meshIdentity(deviceRoot: string): MeshIdentity {
  function read(verifyOnly = false): MeshKey | undefined {
    return guarded(() => {
      const text = openFiles(deviceRoot, verifyOnly).read(file);
      return text === undefined ? undefined : decode(text);
    });
  }
  function create(): MeshKey {
    const { privateKey } = generateKeyPairSync("ed25519");
    openFiles(deviceRoot).write(file, encode(privateKey));
    return new MeshKey(privateKey);
  }
  return {
    read: () => read(true),
    acquire: async () =>
      read() ??
      withMeshLock(deviceRoot, () => guarded(() => read() ?? create())),
    write: (key: MeshKey) =>
      guarded(() => {
        openFiles(deviceRoot).write(file, encode(key.privateKey));
      }),
  };
}
