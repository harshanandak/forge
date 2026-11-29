export function replaceOnce(
  source: string,
  anchor: string,
  replacement: string,
): string {
  if (source.split(anchor).length !== 2 || anchor === replacement)
    throw new Error(`Expected one changed mutation anchor: ${anchor}`);
  return source.replace(anchor, () => replacement);
}
