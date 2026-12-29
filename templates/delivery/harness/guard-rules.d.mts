export function commandRule(
  command: string,
):
  | "secret-file"
  | "secret-variable"
  | "env-dump"
  | "provider-env"
  | "rm-root"
  | undefined;
export function pathRule(path: string): "secret-file" | undefined;
export function segments(text: string): { text: string; expanded: string }[][];
