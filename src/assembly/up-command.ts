export function isUpCommand(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--") {
      const next = argv[i + 1];
      return next === "up" || next === "project.up";
    }
    if (["--input", "--project", "--format", "--request-id"].includes(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    return token === "up" || token === "project.up";
  }
  return false;
}
