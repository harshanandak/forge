const ROOTED_BOUNDARY = /(?<![^\s([<{"'=:,;`>|])/u;
const ROOTED_SUFFIX =
  /(?:(?:[^()[\]"'`<>{}=]|\[[^\]]*\]|\([^)]*\))*[\\/])?[^\s)\]}>"'`<={]*/u;
export function rootedPaths(suffix: RegExp = ROOTED_SUFFIX): RegExp[] {
  return [/\.\.?[\\/]/, /~\//, /[a-z]:[\\/]/, /\\\\/, /\\Device\\/, /\//].map(
    (start) =>
      new RegExp(ROOTED_BOUNDARY.source + start.source + suffix.source, "giu"),
  );
}

const diagnosticPaths = rootedPaths(/[^\r\n]*/u);

export function redactDiagnosticPaths(text: string): string {
  for (const pattern of diagnosticPaths)
    text = text.replace(pattern, "[redacted]");
  return text;
}
