export function deviceOperation(argv: readonly string[]): string | undefined {
  let device = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--input") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (device) return "device." + arg;
    if (arg !== "device") return arg.startsWith("device.") ? arg : undefined;
    device = true;
  }
  return device ? "device." : undefined;
}
