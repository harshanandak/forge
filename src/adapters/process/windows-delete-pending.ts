import type koffi from "koffi";
import { loadWindowsNative } from "./windows-native.ts";

const STATUS_DELETE_PENDING = 0xc0000056;

export function windowsDeletePending(path: string): boolean {
  const native = loadWindowsNative() as typeof koffi;
  const nt = native.load("ntdll.dll");
  const attributes = native.struct({
    Length: "uint32_t",
    RootDirectory: "void *",
    ObjectName: "void *",
    Attributes: "uint32_t",
    SecurityDescriptor: "void *",
    SecurityQualityOfService: "void *",
  });
  const convert = nt.func(
    "bool __stdcall RtlDosPathNameToNtPathName_U(str16,void*,void*,void*)",
  );
  const release = nt.func("void __stdcall RtlFreeUnicodeString(void*)");
  const query = nt.func("__stdcall", "NtQueryAttributesFile", "uint32_t", [
    native.pointer(attributes),
    "void *",
  ]);
  const name = Buffer.alloc(16);
  if (!convert(path, name, null, null)) return false;
  try {
    return (
      query(
        {
          Length: native.sizeof(attributes),
          ObjectName: name,
          Attributes: 0x40,
        },
        Buffer.alloc(40),
      ) === STATUS_DELETE_PENDING
    );
  } finally {
    release(name);
  }
}
