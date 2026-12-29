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
type Token = { text: string; expanded: string };
export function segments(s: string, body?: boolean, esc?: string): Token[][];
export function executable(word?: string): string;
export function parse(tokens: Token[]): { words: string[]; i: number };
