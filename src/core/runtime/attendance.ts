declare const attendance: unique symbol;
export interface Attendance {
  readonly [attendance]: true;
}

const unspent = new WeakMap<Attendance, object>();

export function proveAttendance(request: object): Attendance {
  const proof = Object.freeze({}) as Attendance;
  unspent.set(proof, request);
  return proof;
}

export function attends(
  proof: Attendance | undefined,
  request: unknown,
): boolean {
  return proof !== undefined && unspent.get(proof) === request;
}

export function spendAttendance(proof: Attendance | undefined): void {
  if (proof !== undefined) unspent.delete(proof);
}
