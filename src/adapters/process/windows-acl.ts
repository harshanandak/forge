import { toNamespacedPath } from "node:path";
import { createRequire } from "node:module";
import type { PrivateFiles } from "../../ports/private-files.ts";

interface Library {
  func(declaration: string): (...args: unknown[]) => unknown;
}
interface Native {
  load(name: string): Library;
  decode(value: unknown, type: string, length?: number): unknown;
  decode(
    value: unknown,
    offset: number,
    type: unknown,
    length: number,
  ): unknown;
  struct(fields: Record<string, string>): unknown;
  sizeof(type: unknown): number;
}

const TOKEN_USER = 1;
const TOKEN_GROUPS = 2;
const TOKEN_OWNER = 4;
const TOKEN_QUERY = 8;
const SE_GROUP_OWNER = 0x8;
const SE_GROUP_USE_FOR_DENY_ONLY = 0x10;
const FILE_LIST_DIRECTORY = 1;
const FILE_SHARE_READ_WRITE = 3;
const OPEN_EXISTING = 3;
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;

/** Reuse the process adapter's native Windows dependency; never launch a shell. */
export function windowsPrivateFiles(): PrivateFiles {
  const require = createRequire(import.meta.url);
  const native = require("koffi") as Native;
  const advapi = native.load("advapi32.dll");
  const kernel32 = native.load("kernel32.dll");
  const tokenOpen = advapi.func(
    "bool __stdcall OpenProcessToken(void *process, uint32_t access, _Out_ void **token)",
  );
  const tokenInfo = advapi.func(
    "bool __stdcall GetTokenInformation(void *token, int kind, void *buffer, uint32_t size, _Out_ uint32_t *needed)",
  );
  const sidText = advapi.func(
    "bool __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **text)",
  );
  const equalSid = advapi.func("bool __stdcall EqualSid(void *a, void *b)");
  const get = advapi.func(
    "bool __stdcall GetFileSecurityW(str16 path, uint32_t info, void *descriptor, uint32_t size, _Out_ uint32_t *needed)",
  );
  const getOwner = advapi.func(
    "bool __stdcall GetSecurityDescriptorOwner(void *descriptor, _Out_ void **owner, _Out_ int32_t *defaulted)",
  );
  const getNamed = advapi.func(
    "uint32_t __stdcall GetNamedSecurityInfoW(str16 path, int type, uint32_t info, void *owner, void *group, void *dacl, void *sacl, _Out_ void **descriptor)",
  );
  const toText = advapi.func(
    "bool __stdcall ConvertSecurityDescriptorToStringSecurityDescriptorW(void *descriptor, uint32_t revision, uint32_t info, _Out_ void **text, void *size)",
  );
  const fromText = advapi.func(
    "bool __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 text, uint32_t revision, _Out_ void **descriptor, void *size)",
  );
  const set = advapi.func(
    "bool __stdcall SetFileSecurityW(str16 path, uint32_t info, void *descriptor)",
  );
  const free = kernel32.func("void * __stdcall LocalFree(void *memory)");
  const close = kernel32.func("bool __stdcall CloseHandle(void *handle)");
  const openDirectory = kernel32.func(
    "intptr_t __stdcall CreateFileW(str16 path, uint32_t access, uint32_t share, void *security, uint32_t disposition, uint32_t flags, void *templateFile)",
  );
  const information = kernel32.func(
    "bool __stdcall GetFileInformationByHandle(intptr_t handle, void *info)",
  );
  const finalPath = kernel32.func(
    "uint32_t __stdcall GetFinalPathNameByHandleW(intptr_t handle, void *path, uint32_t size, uint32_t flags)",
  );
  const securityInfo = advapi.func(
    "uint32_t __stdcall GetSecurityInfo(intptr_t handle, int type, uint32_t info, void *owner, void *group, void *dacl, void *sacl, _Out_ void **descriptor)",
  );
  const closeDirectory = kernel32.func(
    "bool __stdcall CloseHandle(intptr_t handle)",
  );
  const current = kernel32.func("void * __stdcall GetCurrentProcess()");
  const lastError = kernel32.func("uint32_t __stdcall GetLastError()");
  const check = (ok: unknown): void => {
    if (!ok)
      throw new Error(`Windows security API failed (${String(lastError())})`);
  };
  const takeText = (pointer: unknown): string => {
    try {
      const value = native.decode(pointer, "char16_t", -1);
      if (typeof value !== "string")
        throw new Error("Unreadable security descriptor");
      return value;
    } finally {
      free(pointer);
    }
  };
  const sidString = (sid: unknown): string => {
    const text: unknown[] = [null];
    check(sidText(sid, text));
    return takeText(text[0]);
  };
  const descriptorSid = (descriptor: unknown): string => {
    const owner: unknown[] = [null];
    check(getOwner(descriptor, owner, [0]));
    return sidString(owner[0]);
  };
  const token: unknown[] = [null];
  check(tokenOpen(current(), TOKEN_QUERY, token));
  const readTokenInfo = (kind: number): Buffer => {
    const needed = [0];
    tokenInfo(token[0], kind, null, 0, needed);
    check(needed[0]);
    const bytes = Buffer.alloc(needed[0]!);
    check(tokenInfo(token[0], kind, bytes, bytes.length, needed));
    return bytes;
  };
  let sid: string;
  let defaultOwnerGroup: string | undefined;
  try {
    const user = readTokenInfo(TOKEN_USER);
    sid = sidString(native.decode(user, "void *"));
    user.fill(0);
    const owner = readTokenInfo(TOKEN_OWNER);
    const ownerSid = native.decode(owner, "void *");
    const ownerText = sidString(ownerSid);
    if (ownerText !== sid) {
      const groups = readTokenInfo(TOKEN_GROUPS);
      const count = groups.readUInt32LE();
      const offset = native.sizeof("void *");
      const entry = native.struct({ sid: "void *", attributes: "uint32_t" });
      if (count > 0 && offset + count * native.sizeof(entry) <= groups.length) {
        const entries = native.decode(groups, offset, entry, count) as {
          sid: unknown;
          attributes: number;
        }[];
        const ownerMask = SE_GROUP_OWNER | SE_GROUP_USE_FOR_DENY_ONLY;
        if (
          entries.some(
            (group) =>
              (group.attributes & ownerMask) === SE_GROUP_OWNER &&
              equalSid(group.sid, ownerSid),
          )
        )
          defaultOwnerGroup = ownerText;
      }
      groups.fill(0);
    }
    owner.fill(0);
  } finally {
    close(token[0]);
  }
  const aliases: string[] = [];
  for (const alias of ["SY", "LS", "NS", "LA"]) {
    const descriptor: unknown[] = [null];
    try {
      check(fromText(`O:${alias}`, 1, descriptor, null));
      if (descriptorSid(descriptor[0]) === sid) aliases.push(alias);
    } finally {
      if (descriptor[0] !== null) free(descriptor[0]);
    }
  }
  return {
    sid,
    ...(defaultOwnerGroup === undefined ? {} : { defaultOwnerGroup }),
    aliases,
    inspectDirectory(path) {
      const handle = openDirectory(
        toNamespacedPath(path),
        0x20080,
        FILE_SHARE_READ_WRITE,
        null,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        null,
      );
      check(handle !== -1 && handle !== -1n);
      let retained = false;
      try {
        const attributes = Buffer.alloc(52);
        check(information(handle, attributes));
        check((attributes.readUInt32LE() & 0x410) === 0x10);
        const name = Buffer.alloc(65536);
        const length = finalPath(handle, name, name.length / 2, 0);
        check(
          typeof length === "number" && length > 0 && length < name.length / 2,
        );
        const realPath = name.toString("utf16le", 0, Number(length) * 2);
        const descriptor: unknown[] = [null];
        const status = securityInfo(
          handle,
          1,
          5,
          null,
          null,
          null,
          null,
          descriptor,
        );
        if (status !== 0) throw new Error("Directory security unavailable");
        try {
          const owner = descriptorSid(descriptor[0]);
          const text: unknown[] = [null];
          check(toText(descriptor[0], 1, 4, text, null));
          const sddl = takeText(text[0]);
          retained = true;
          return {
            dev: BigInt(attributes.readUInt32LE(28)),
            ino:
              (BigInt(attributes.readUInt32LE(44)) << 32n) |
              BigInt(attributes.readUInt32LE(48)),
            owner,
            descriptor: sddl,
            realPath,
            close: () => {
              closeDirectory(handle);
            },
          };
        } finally {
          free(descriptor[0]);
        }
      } finally {
        if (!retained) closeDirectory(handle);
      }
    },
    holdDirectory(path) {
      const handle = openDirectory(
        toNamespacedPath(path),
        FILE_LIST_DIRECTORY,
        FILE_SHARE_READ_WRITE,
        null,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        null,
      );
      check(handle !== -1 && handle !== -1n);
      return () => {
        closeDirectory(handle);
      };
    },
    owner(path) {
      const bytes = Buffer.alloc(65536);
      check(get(toNamespacedPath(path), 1, bytes, bytes.length, [0]));
      return descriptorSid(bytes);
    },
    read(path) {
      // The named API resolves inherited ACE flags that GetFileSecurityW omits.
      const descriptor: unknown[] = [null];
      const status = getNamed(
        toNamespacedPath(path),
        1,
        4,
        null,
        null,
        null,
        null,
        descriptor,
      );
      if (status !== 0)
        throw new Error(`Windows security API failed (${String(status)})`);
      try {
        const text: unknown[] = [null];
        check(toText(descriptor[0], 1, 4, text, null));
        return takeText(text[0]);
      } finally {
        free(descriptor[0]);
      }
    },
    protect(path, descriptor) {
      const pointer: unknown[] = [null];
      check(fromText(descriptor, 1, pointer, null));
      try {
        // A protected replacement only removes access; never reset to inherited defaults.
        check(set(toNamespacedPath(path), 0x80000004, pointer[0]));
      } finally {
        free(pointer[0]);
      }
    },
  };
}
