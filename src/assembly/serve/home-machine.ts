import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { homeMachineFile } from "../../adapters/fs/device-identity.ts";
import { acquireSqliteLock } from "../../adapters/store-sqlite/index.ts";
import { isBusy } from "../../serve/wal.ts";
import { windowsPrivateFiles } from "../../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../adapters/store-sqlite/private-files.ts";
import { clockSkewMs } from "../../contract/home-start.ts";
import { ForgeFailure } from "../../contract/failure.ts";
import {
  deviceKeys,
  signingKeyFingerprint,
  type PinTarget,
} from "../login-enrollment.ts";

const lockRetryMs = 25;
export const machineLockWaitMs = 5000;

type Approved = PinTarget & {
  signingPublicKey: string;
  ownerPrincipalId: string;
  nonce: string;
  expiresAt: number;
};
type Pin = PinTarget & { signingPublicKey: string; ownerHash: string };
type RecordData = ReturnType<typeof deviceKeys> & {
  pin?: Pin;
  spent?: Record<string, number>;
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const encode = (data: RecordData) =>
  JSON.stringify({ data, checksum: hash(JSON.stringify(data)) });
function refuse(message: string): never {
  throw new ForgeFailure({
    code: "HOME_START_REFUSED",
    message,
    retry: "never",
    repair:
      "Have a person check the machine key and change ownership only at a normal terminal.",
  });
}
function check(pin: Pin | undefined, target: PinTarget, next?: Pin) {
  if (!pin) return;
  if (
    pin.origin !== target.origin ||
    pin.project !== target.project ||
    (next &&
      (pin.signingPublicKey !== next.signingPublicKey ||
        pin.ownerHash !== next.ownerHash))
  )
    refuse(
      "The approval service or owner changed. Only a person at a normal terminal can change it. See docs/serve.md.",
    );
}
function decode(text: string) {
  try {
    const { data } = JSON.parse(text) as { data: RecordData };
    const key = createPrivateKey({
      key: Buffer.from(data.privateKey, "base64"),
      format: "der",
      type: "pkcs8",
    });
    if (
      encode(data) === text &&
      key.asymmetricKeyType === "ed25519" &&
      signingKeyFingerprint(
        createPublicKey(key).export({ format: "jwk" }).x!,
      ) === data.deviceKeyId
    )
      return data;
  } catch {
    return refuse(
      "Restore the damaged Home machine record from a private backup.",
    );
  }
  return refuse(
    "Restore the damaged Home machine record from a private backup.",
  );
}
export async function homeMachine(
  deviceRoot: string,
  target: PinTarget,
  now: () => number = Date.now,
  opening?: AbortSignal,
): Promise<{
  deviceKeyId: string;
  signingPublicKey: string | undefined;
  commit: (
    approved: Approved,
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
}> {
  if (!deviceRoot) refuse("Set up the private Forge device folder first.");
  const files = homeMachineFile(
    deviceRoot,
    process.platform === "win32"
      ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
      : undefined,
  );
  async function locked<T>(run: () => T, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const path = files.lockPath();
    for (let attempt = 0; ; attempt++) {
      let lock;
      try {
        signal?.throwIfAborted();
        lock = await acquireSqliteLock(path, "exclusive");
      } catch (error) {
        if (!isBusy(error)) throw error;
        if (attempt * lockRetryMs >= machineLockWaitMs)
          throw new ForgeFailure({
            code: "UNAVAILABLE",
            message:
              "Another Forge command is using the Home machine record. Try again.",
            retry: "safe",
          });
        await wait(lockRetryMs, undefined, { signal });
        continue;
      }
      try {
        signal?.throwIfAborted();
        return run();
      } finally {
        lock.release();
      }
    }
  }
  const machine = await locked(() => {
    const text = files.read();
    const data: RecordData = text === undefined ? deviceKeys() : decode(text);
    check(data.pin, target);
    if (text === undefined) files.write(encode(data));
    return data;
  }, opening);
  return {
    deviceKeyId: machine.deviceKeyId,
    signingPublicKey: machine.pin?.signingPublicKey,
    commit: (approved, signal) =>
      locked(() => {
        const current = decode(files.read() ?? "");
        if (
          current.deviceKeyId !== machine.deviceKeyId ||
          approved.origin !== target.origin ||
          approved.project !== target.project ||
          (machine.pin && !current.pin)
        )
          refuse(
            "Machine identity changed. Check the device folder and retry.",
          );
        const pin = {
          ...target,
          signingPublicKey: approved.signingPublicKey,
          ownerHash: hash(approved.ownerPrincipalId),
        };
        check(current.pin, target, pin);
        const time = now();
        const until = approved.expiresAt + clockSkewMs;
        if (!(time < until))
          refuse("This Home approval expired. Request a new approval.");
        const spent = Object.fromEntries(
          Object.entries(current.spent ?? {}).filter(
            ([, expiry]) => expiry > time,
          ),
        );
        if (Object.hasOwn(spent, approved.nonce))
          refuse(
            "This Home approval was already used. Request a new approval.",
          );
        spent[approved.nonce] = until;
        signal?.throwIfAborted();
        files.write(encode({ ...current, pin, spent }));
        return current.pin ? undefined : pin.ownerHash;
      }, signal),
  };
}
