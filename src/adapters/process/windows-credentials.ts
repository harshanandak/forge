import { windowsNativeFoundation } from "./windows-job.ts";

type NativeFunction = (...args: unknown[]) => unknown;
interface Library {
  func(...declaration: unknown[]): NativeFunction;
}
interface Native {
  load(name: string): unknown;
  struct(fields: Record<string, string>): unknown;
  pointer(type: unknown): unknown;
  decode(value: unknown, type: unknown, length?: number): unknown;
}

export interface WindowsCredentials {
  read(target: string): Uint8Array | undefined;
  write(target: string, bytes: Uint8Array): void;
  remove(target: string): void;
}

export const WINDOWS_CREDENTIAL_MAX = 2560;
const CRED_TYPE_GENERIC = 1;
const CRED_PERSIST_LOCAL_MACHINE = 2;
const ERROR_NOT_FOUND = 1168;

export function windowsCredentials(): WindowsCredentials {
  const foundation = windowsNativeFoundation();
  const koffi = foundation.koffi as unknown as Native;
  const advapi = koffi.load("advapi32.dll") as Library;
  const lastError = foundation.lastError;
  const credential = koffi.struct({
    Flags: "uint32_t",
    Type: "uint32_t",
    TargetName: "str16",
    Comment: "str16",
    LastWrittenLow: "uint32_t",
    LastWrittenHigh: "uint32_t",
    CredentialBlobSize: "uint32_t",
    CredentialBlob: "void *",
    Persist: "uint32_t",
    AttributeCount: "uint32_t",
    Attributes: "void *",
    TargetAlias: "str16",
    UserName: "str16",
  });
  const write = advapi.func("__stdcall", "CredWriteW", "bool", [
    koffi.pointer(credential),
    "uint32_t",
  ]);
  const read = advapi.func(
    "bool __stdcall CredReadW(str16 target, uint32_t type, uint32_t flags, _Out_ void **credential)",
  );
  const remove = advapi.func(
    "bool __stdcall CredDeleteW(str16 target, uint32_t type, uint32_t flags)",
  );
  const free = advapi.func("void __stdcall CredFree(void *buffer)");
  const failed = (code = lastError()) =>
    new Error(`Windows Credential Manager error ${String(code)}`);
  return {
    read(target) {
      const out: unknown[] = [null];
      if (!read(target, CRED_TYPE_GENERIC, 0, out)) {
        const code = lastError();
        if (code === ERROR_NOT_FOUND) return undefined;
        throw failed(code);
      }
      try {
        const found = koffi.decode(out[0], credential) as {
          CredentialBlobSize: number;
          CredentialBlob: unknown;
        };
        const size = found.CredentialBlobSize;
        return Uint8Array.from(
          size === 0
            ? []
            : (koffi.decode(found.CredentialBlob, "uint8_t", size) as number[]),
        );
      } finally {
        free(out[0]);
      }
    },
    write(target, bytes) {
      if (bytes.length > WINDOWS_CREDENTIAL_MAX)
        throw new Error(
          "Windows Credential Manager values are at most 2560 bytes",
        );
      const ok = write(
        {
          Flags: 0,
          Type: CRED_TYPE_GENERIC,
          TargetName: target,
          Comment: null,
          LastWrittenLow: 0,
          LastWrittenHigh: 0,
          CredentialBlobSize: bytes.length,
          CredentialBlob: Buffer.from(bytes),
          Persist: CRED_PERSIST_LOCAL_MACHINE,
          AttributeCount: 0,
          Attributes: null,
          TargetAlias: null,
          UserName: null,
        },
        0,
      );
      if (!ok) throw failed();
    },
    remove(target) {
      if (remove(target, CRED_TYPE_GENERIC, 0)) return;
      const code = lastError();
      if (code !== ERROR_NOT_FOUND) throw failed(code);
    },
  };
}
