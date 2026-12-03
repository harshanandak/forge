export function throwNative(value: unknown): never {
  throw value;
}

export function nativeFolderFixture(fault = "") {
  const handles: number[] = [];
  const closed: unknown[] = [];
  const access: unknown[] = [];
  const flags: unknown[] = [];
  const freed: unknown[] = [];
  const invoke = (name: string, args: unknown[]): unknown => {
    const out = (index: number, value: unknown) => {
      (args[index] as unknown[])[0] = value;
    };
    if (name === "OpenProcessToken") {
      out(2, 1);
      return true;
    }
    if (name === "GetTokenInformation") {
      out(4, 8);
      return true;
    }
    if (name === "ConvertSidToStringSidW") {
      out(1, "S-1-5-21-1");
      return true;
    }
    if (name === "ConvertStringSecurityDescriptorToSecurityDescriptorW") {
      out(2, "descriptor");
      return true;
    }
    if (name === "GetSecurityDescriptorOwner") {
      if (fault === "owner" && handles.length) return false;
      out(1, "sid");
      return true;
    }
    if (name === "CreateFileW") {
      access.push(args[1]);
      flags.push(args[5]);
      if (fault === "open-raw") return throwNative("raw open");
      if (fault === "open") return -1n;
      const handle = handles.length + 10;
      handles.push(handle);
      return handle;
    }
    if (name === "GetFileInformationByHandle") {
      if (fault === "metadata") return false;
      const bytes = args[1] as Buffer;
      bytes.writeUInt32LE(0x10);
      return true;
    }
    if (name === "GetFinalPathNameByHandleW") {
      if (fault === "location") return 0;
      const path = "C:\\real";
      (args[1] as Buffer).write(path, "utf16le");
      return path.length;
    }
    if (name === "GetSecurityInfo") {
      if (fault === "dacl") return 5;
      out(7, "descriptor");
      return 0;
    }
    if (name === "ConvertSecurityDescriptorToStringSecurityDescriptorW") {
      if (fault === "permissions") return false;
      out(3, "D:P(A;OICI;FA;;;S-1-5-21-1)");
      return true;
    }
    if (name === "LocalFree") {
      freed.push(args[0]);
      return null;
    }
    if (name === "CloseHandle") {
      if (handles.includes(Number(args[0]))) closed.push(args[0]);
      if (fault === "legacy-zero" || (fault === "close-zero" && args[0] === 11))
        return false;
      if (fault === "close-throw" && args[0] === 11)
        throw new Error("close failed");
      if (fault === "close-raw" && args[0] === 11) return throwNative(null);
      return true;
    }
    return 0;
  };
  const native = {
    load: (_name: string) => ({
      func:
        (declaration: string) =>
        (...args: unknown[]) =>
          invoke(/__stdcall (\w+)\(/.exec(declaration)![1]!, args),
    }),
    decode: (value: unknown, _type: unknown) =>
      Buffer.isBuffer(value) ? "sid" : value,
    struct: (_fields: Record<string, string>) => "struct",
    sizeof: (_type: unknown) => 8,
  };
  return { native, handles, closed, access, flags, freed };
}
