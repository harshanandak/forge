export function isStatusWatchCommand(argv: readonly string[]): boolean {
  let cmd: string | undefined;
  let watch = false;
  let lit = false;
  const jsonWatch = (raw: string) => {
    try {
      const v: unknown = JSON.parse(raw);
      return (
        typeof v === "object" &&
        v !== null &&
        (v as Record<string, unknown>).watch === true
      );
    } catch {
      return false;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? "";
    if (!lit && t === "--") lit = true;
    else if (!lit && t === "--input")
      watch = jsonWatch(argv[++i] ?? "") || watch;
    else if (!lit && t.startsWith("--input="))
      watch = jsonWatch(t.slice(8)) || watch;
    else if (!lit && (t === "--watch" || t === "--watch=true")) watch = true;
    else if (!lit && t === "--watch=false") watch = false;
    else if (!lit && t.startsWith("-")) continue;
    else cmd ??= t;
  }
  return (cmd === "status" || cmd === "project.status") && watch;
}
