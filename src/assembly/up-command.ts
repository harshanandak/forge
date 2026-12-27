function command(argv: readonly string[]): string | undefined {
  let project = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--") {
      const next = argv[i + 1];
      if (project) return "project." + next;
      return next === "project" ? "project." + argv[i + 2] : next;
    }
    if (["--input", "--project", "--format", "--request-id"].includes(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    if (project) return "project." + token;
    if (token !== "project") return token;
    project = true;
  }
  return undefined;
}

export function isUpCommand(argv: readonly string[]): boolean {
  const word = command(argv);
  return word === "up" || word === "project.up";
}

export function isStatusCommand(argv: readonly string[]): boolean {
  const word = command(argv);
  return word === "project.status";
}
