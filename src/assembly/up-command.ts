function command(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--") {
      return argv[i + 1];
    }
    if (["--input", "--project", "--format", "--request-id"].includes(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return token;
  }
  return undefined;
}

export function isUpCommand(argv: readonly string[]): boolean {
  const word = command(argv);
  return word === "up" || word === "project.up";
}

export function isStatusCommand(argv: readonly string[]): boolean {
  const word = command(argv);
  return word === "status" || word === "project.status";
}
