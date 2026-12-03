import { createRequire } from "node:module";

export function discardTerminalInput(): boolean {
  const { platform } = process;
  try {
    const require = createRequire(import.meta.url);
    const native = require("koffi") as typeof import("koffi");
    if (platform === "win32") {
      const kernel = native.load("kernel32.dll");
      const handle = kernel.func(
        "void * __stdcall GetStdHandle(int32_t device)",
      );
      const flush = kernel.func(
        "int __stdcall FlushConsoleInputBuffer(void *handle)",
      );
      return flush(handle(-10)) !== 0;
    }
    const flush = native.load(null).func("int tcflush(int fd, int selector)");
    // TCIFLUSH differs between Linux and the BSDs, including macOS.
    return flush(0, platform === "linux" ? 0 : 1) === 0;
  } catch {
    return false;
  }
}
