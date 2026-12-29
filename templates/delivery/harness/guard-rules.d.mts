export function commandRule(
  command: string,
  location?: { platform: string; homeDir: string },
):
  | "secret-file"
  | "secret-variable"
  | "env-dump"
  | "provider-env"
  | "unreadable"
  | "rm-root"
  | undefined;
export function pathRule(path: string): "secret-file" | undefined;
export function segments(text: string): { text: string; expanded: string }[][];
export function commandSegments(
  text: string,
): { text: string; expanded: string }[][];
