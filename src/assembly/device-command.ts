export interface DeviceCommand {
  readonly op: string;
  readonly runs: boolean;
}

export function deviceCommand(
  argv: readonly string[],
): DeviceCommand | undefined {
  if (argv[0] === "--mcp" || argv[0] === "--hook") return undefined;
  let help = argv[0] === "help";
  const words: string[] = [];
  for (let i = help ? 1 : 0; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === "--input") i++;
    else if (word === "--help" || word === "-h") help = true;
    else if (!word.startsWith("-")) words.push(word);
  }
  const [first = "", second = "", third = ""] = words;
  if (first === "device" || first.startsWith("device.")) {
    const op = first === "device" ? `device.${second}` : first;
    return { op, runs: !help && op !== "device." };
  }
  const described =
    first === "catalog.describe"
      ? second
      : first === "catalog" && second === "describe"
        ? third
        : "";
  return !help && described.startsWith("device.")
    ? { op: described, runs: false }
    : undefined;
}
