const internal = new WeakSet<object>();

export function markInternalRead(request: object): void {
  internal.add(request);
}

export function isInternalRead(request: object): boolean {
  return internal.has(request);
}
