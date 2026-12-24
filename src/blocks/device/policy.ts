const bindings = {
  person: identifier,
  requestingDevice: identifier,
  targetDevice: identifier,
  project: identifier,
  zone: identifier,
  assignmentGeneration: counter,
  folderId: identifier,
  folderGeneration: counter,
  operation: (value: unknown) => value === "list" || value === "read",
  blockDigest: (value: unknown) =>
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
  expiresAt: counter,
  grantRevision: counter,
  deviceRevocation: counter,
  personRevocation: counter,
  grantRevocation: counter,
};
const requestFields = {
  ...bindings,
  caller: (value: unknown) => value === "cli",
};
function identifier(value: unknown) {
  return (
    typeof value === "string" &&
    value !== "." &&
    value !== ".." &&
    value.length <= 512 &&
    Array.from(value).length <= 256 &&
    /^[\p{L}\p{N}_.:@-]+$/u.test(value)
  );
}
function counter(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function snapshot(
  input: unknown,
  fields: Record<string, (value: unknown) => boolean>,
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== null && prototype !== Object.prototype) return;
  if (Reflect.ownKeys(input).length !== Object.keys(fields).length) return;
  const result: Record<string, unknown> = {};
  for (const [key, validate] of Object.entries(fields)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, "value") ||
      !validate(descriptor.value)
    )
      return;
    result[key] = descriptor.value;
  }
  return result;
}
type Denial =
  | "invalid_request"
  | "invalid_grant"
  | "invalid_time"
  | "mismatch"
  | "remote"
  | "expired";
function deny(reason: Denial) {
  return { allowed: false, reason } as const;
}
export function decideDeviceRead(
  request: unknown,
  grant: unknown,
  now: number,
):
  | { readonly allowed: false; readonly reason: Denial }
  | {
      readonly allowed: true;
      readonly reason: "allowed";
      readonly request: Readonly<Record<string, unknown>>;
    } {
  if (!counter(now)) return deny("invalid_time");
  const current = snapshot(request, requestFields);
  if (!current) return deny("invalid_request");
  const stored = snapshot(grant, bindings);
  if (!stored) return deny("invalid_grant");
  for (const key of Object.keys(bindings))
    if (current[key] !== stored[key]) return deny("mismatch");
  if (current.requestingDevice !== current.targetDevice) return deny("remote");
  if (typeof stored.expiresAt !== "number" || stored.expiresAt <= now)
    return deny("expired");
  return {
    allowed: true,
    reason: "allowed",
    request: Object.freeze(current),
  } as const;
}
