export interface GlobalFlags {
  readonly tokens: readonly string[];
  readonly text: boolean;
  readonly json: boolean;
  readonly help: boolean;
  readonly dryRun: boolean;
  readonly input?: string;
  readonly outputFlags: ReadonlySet<string>;
  readonly problem?: string;
}

export function readGlobalFlags(argv: readonly string[]): GlobalFlags {
  const words = argv[0] === "help" ? [...argv.slice(1), "--help"] : argv;
  const tokens: string[] = [];
  const outputFlags = new Set<string>();
  let text = false;
  let json = false;
  let help = false;
  let dryRun = false;
  let input: string | undefined;
  let problem: string | undefined;
  for (let i = 0; i < words.length; i++) {
    const token = words[i]!;
    if (token === "--") {
      tokens.push(...words.slice(i));
      break;
    }
    if (token === "--text" || token === "--json") {
      outputFlags.add(token.slice(2));
      text = token === "--text";
      json = !text;
    } else if (token === "--help" || token === "-h") help = true;
    else if (token === "--dry-run") dryRun = true;
    else if (token === "--input" || token.startsWith("--input=")) {
      if (input !== undefined) problem = "Duplicate --input.";
      else {
        input = token === "--input" ? words[++i] : token.slice(8);
        if (input === undefined) problem = "Missing JSON for --input.";
      }
      if (problem !== undefined) break;
    } else tokens.push(token);
  }
  return {
    tokens,
    text,
    json,
    help,
    dryRun,
    outputFlags,
    ...(input === undefined ? {} : { input }),
    ...(problem === undefined ? {} : { problem }),
  };
}
