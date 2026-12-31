interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export function sameEntry(
  found: FileIdentity | undefined,
  held: FileIdentity,
): boolean {
  return (
    found !== undefined &&
    found.ino !== 0n &&
    found.ino === held.ino &&
    found.dev === held.dev
  );
}
