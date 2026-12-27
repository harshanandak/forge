import {
  createCipheriv,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { join } from "node:path";
import { createDeviceFiles } from "../adapters/fs/device-identity.ts";
import {
  inspect,
  privateNames,
  readPrivateText,
  replaceDurable,
  writePrivateTextAtomic,
} from "../adapters/fs/durable-io.ts";
import { processStartTime } from "../adapters/process/index.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import { privateFileGuard } from "../adapters/store-sqlite/private-files.ts";
import { keyIdOf } from "../core/trust/human-receipt.ts";
import { refuse } from "../core/trust/index.ts";
import { attendedTerminal } from "./approval.ts";

export function requireOwnerTerminal(
  env: NodeJS.ProcessEnv,
  stdin: boolean,
  stderr: boolean,
): void {
  if (!attendedTerminal(env, stdin, stderr))
    refuse(
      "APPROVAL_REQUIRED",
      "Use an attended terminal outside an agent session.",
    );
}
const deny = (message: string): never => refuse("ACCOUNT_INTEGRITY", message);
const damaged = () =>
  deny("Check the owner key files, ownership and private permissions.");
const decode = (text: string) => Buffer.from(text, "base64url");
const encode = (bytes: Buffer) => bytes.toString("base64url");
const random = (bytes: number) => encode(randomBytes(bytes));
interface Trust {
  trusted: Record<string, string>;
  revoked: string[];
  enforce: false;
}
function derive(pass: Buffer, salt: string, N: number) {
  return scryptSync(pass, decode(salt), 32, {
    N,
    r: 8,
    p: 1,
    maxmem: 256 * 1024 * 1024,
  });
}
function seal(raw: Buffer, pass: Buffer, N: number) {
  const header = {
    version: 1,
    N,
    r: 8,
    p: 1,
    salt: random(16),
    nonce: random(12),
  };
  const key = derive(pass, header.salt, N);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, decode(header.nonce));
    cipher.setAAD(Buffer.from(JSON.stringify(header)));
    const body = encode(Buffer.concat([cipher.update(raw), cipher.final()]));
    return JSON.stringify({
      ...header,
      body,
      tag: encode(cipher.getAuthTag()),
    });
  } finally {
    key.fill(0);
  }
}
export function ownerKeys(
  deviceRoot: string,
  N = 131072,
  publish: typeof writePrivateTextAtomic = writePrivateTextAtomic,
) {
  const root = join(deviceRoot, "owner");
  function locked<T>(
    run: (
      path: string,
      trust: Trust,
      next: string,
      files: ReturnType<typeof createDeviceFiles>,
    ) => T,
  ) {
    try {
      const guard =
        process.platform === "win32"
          ? privateFileGuard(windowsPrivateFiles(), { requireOwner: true })
          : undefined;
      const files = createDeviceFiles(
        { deviceRoot },
        guard,
        "owner",
        processStartTime,
      );
      const lock = files.lock();
      try {
        const count = privateNames(root).filter((x) => /^\d+$/.test(x)).length;
        const path = join(root, String(count));
        function read() {
          const target = join(path, "trust.json");
          guard?.directory(path);
          guard?.file(target);
          return readPrivateText(path, target, 1048576, inspect(target));
        }
        const trust: Trust = count
          ? (JSON.parse(read()) as Trust)
          : { trusted: {}, revoked: [], enforce: false };
        const ids = Object.keys(trust.trusted);
        if (
          trust.enforce !== false ||
          ids.length !== count ||
          !Array.isArray(trust.revoked) ||
          trust.revoked.length < count - 1 ||
          trust.revoked.length > count ||
          trust.revoked.some((id, i) => id !== ids[i]) ||
          ids.some((id) => keyIdOf(createPublicKey(trust.trusted[id]!)) !== id)
        )
          return damaged();
        const next = join(root, String(count + 1));
        if (inspect(next)) return damaged();
        return run(path, trust, next, files);
      } finally {
        lock.release();
      }
    } catch (error) {
      if (error instanceof OwnerError) return deny(error.message);
      return damaged();
    }
  }
  return {
    init(pass: Buffer, repeat: Buffer): string {
      let characters = 0;
      for (const byte of pass) if ((byte & 192) !== 128) characters++;
      if (characters < 12) return deny("Use at least 12 characters.");
      if (pass.length !== repeat.length || !timingSafeEqual(pass, repeat))
        return deny("Passphrases must match.");
      return locked((_, trust, next, files) => {
        if (Object.keys(trust.trusted).length !== trust.revoked.length)
          throw new OwnerError("An active key exists. Revoke it first.");
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        const id = keyIdOf(publicKey);
        trust.trusted[id] = publicKey
          .export({ format: "pem", type: "spki" })
          .toString();
        const stage = files.scratch();
        const raw = privateKey.export({ format: "der", type: "pkcs8" });
        try {
          writePrivateTextAtomic(
            join(stage.path, "key.json"),
            seal(raw, pass, N),
          );
          publish(join(stage.path, "trust.json"), JSON.stringify(trust));
          replaceDurable(stage.path, next);
          return id;
        } finally {
          raw.fill(0);
          stage.remove();
        }
      });
    },
    async revoke(
      id: string,
      confirm: (op: string, ask: string) => Promise<boolean>,
    ): Promise<string> {
      if (
        !/^[a-f0-9]{64}$/.test(id) ||
        !(await confirm("owner.key-revoke", `Revoke owner key ${id}?`))
      )
        return deny("Typed confirmation required.");
      return locked((path, trust) => {
        if (!Object.hasOwn(trust.trusted, id) || trust.revoked.includes(id))
          throw new OwnerError("Unknown or revoked owner key.");
        trust.revoked.push(id);
        writePrivateTextAtomic(join(path, "trust.json"), JSON.stringify(trust));
        return id;
      });
    },
  };
}
class OwnerError extends Error {}
export async function withPassphrase<T>(
  prompt: string,
  run: (pass: Buffer) => T | Promise<T>,
): Promise<T> {
  const input = process.stdin;
  const pass = Buffer.alloc(1024);
  try {
    input.setRawMode(true);
    process.stderr.write(prompt + " (hidden): ");
    let length = 0;
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk)) break;
      try {
        for (const byte of chunk) {
          if (byte === 13 || byte === 10) {
            input.pause();
            input.setRawMode(false);
            process.stderr.write("\n");
            return await run(pass.subarray(0, length));
          }
          if (byte === 127 || byte === 8) {
            while (length > 0 && (pass[--length]! & 192) === 128) continue;
          } else if (byte < 32 || length === pass.length)
            return deny("Passphrase entry cancelled or too long.");
          else pass[length++] = byte;
        }
      } finally {
        chunk.fill(0);
      }
    }
    return deny("Passphrase entry interrupted.");
  } finally {
    input.pause();
    input.setRawMode(false);
    pass.fill(0);
  }
}
