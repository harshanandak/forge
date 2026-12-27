export async function discardTerminalInput(
  canDiscard: () => boolean,
): Promise<boolean> {
  const { platform } = process;
  try {
    const { default: native } = await import("koffi");
    if (!canDiscard()) return false;
    if (platform === "win32") {
      const consoleApi = native.load("kernel32.dll");
      const handle = consoleApi.func(
        "void * __stdcall GetStdHandle(int32_t device)",
      );
      const flush = consoleApi.func(
        "int __stdcall FlushConsoleInputBuffer(void *handle)",
      );
      return canDiscard() && flush(handle(-10)) !== 0;
    }
    const flush = native.load(null).func("int tcflush(int fd, int selector)");
    const inputQueue = platform === "linux" ? 0 : 1;
    return canDiscard() && flush(0, inputQueue) === 0;
  } catch {
    return false;
  }
}
