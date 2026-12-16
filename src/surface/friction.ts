import { createHash } from "node:crypto";
import type { ResultEnvelope } from "../generated/types.ts";

export const FRICTION_CURSOR_CODE = "LIMIT_EXCEEDED";

const DEFAULT_BOUND = 256;
const THRESHOLD = 3;
const OPERATION =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ERROR_CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

export interface FrictionSignal {
  readonly op: string;
  readonly code: string;
  readonly kind: "friction";
  readonly message: string;
}

export interface FrictionTracker {
  observe(
    op: string,
    input: unknown,
    result: ResultEnvelope,
  ): readonly FrictionSignal[];
}

function canonical(value: unknown, seen: Set<object>, depth: number): string {
  if (Array.isArray(value)) {
    if (seen.has(value) || depth > 16) return "null";
    seen.add(value);
    const text = `[${value.map((item) => canonical(item, seen, depth + 1)).join(",")}]`;
    seen.delete(value);
    return text;
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value) || depth > 16) return "null";
    seen.add(value);
    const fields = value as Record<string, unknown>;
    const text = `{${Object.keys(fields)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical(fields[key], seen, depth + 1)}`,
      )
      .join(",")}}`;
    seen.delete(value);
    return text;
  }
  return JSON.stringify(value) ?? "null";
}

function inputDigest(input: unknown): string {
  try {
    return createHash("sha256")
      .update(canonical(input, new Set(), 0))
      .digest("hex");
  } catch {
    return "unserializable";
  }
}

function increment(
  map: Map<string, number>,
  key: string,
  bound: number,
): number {
  const next = (map.get(key) ?? 0) + 1;
  if (map.has(key)) map.delete(key);
  else {
    while (map.size >= bound) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, next);
  return next;
}

function markOnce(set: Map<string, true>, key: string, bound: number): boolean {
  if (set.has(key)) return false;
  while (set.size >= bound) {
    const oldest = set.keys().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.set(key, true);
  return true;
}

function validCode(code: unknown): code is string {
  return typeof code === "string" && code.length <= 64 && ERROR_CODE.test(code);
}

function frictionMessage(
  session: "direct" | "failure" | "cursor",
  op: string,
  code: string,
): string {
  if (session === "failure") return `FRICTION repeated failure ${op}: ${code}`;
  if (session === "cursor")
    return `FRICTION cursor continuations ${op}: ${code}`;
  return `FRICTION ${op}: ${code}`;
}

function signal(
  session: "direct" | "failure" | "cursor",
  op: string,
  code: string,
): FrictionSignal {
  return {
    op,
    code,
    kind: "friction",
    message: frictionMessage(session, op, code),
  };
}

export function createFrictionTracker(
  bound: number = DEFAULT_BOUND,
): FrictionTracker {
  const limit =
    Number.isSafeInteger(bound) && bound > 0
      ? Math.min(bound, 4096)
      : DEFAULT_BOUND;
  const failures = new Map<string, number>();
  const cursors = new Map<string, number>();
  const emitted = new Map<string, true>();
  return {
    observe(op: string, input: unknown, result: ResultEnvelope) {
      if (
        !OPERATION.test(op) ||
        op.startsWith("report.") ||
        op.startsWith("catalog.")
      )
        return [];
      const found: FrictionSignal[] = [];
      const code = result.ok ? undefined : result.error.code;
      if (code === "REVISION_CONFLICT" || code === "LEASE_HELD")
        found.push(signal("direct", op, code));
      if (!result.ok && validCode(code) && code !== "UNKNOWN_COMMAND") {
        const key = `${op}\0${inputDigest(input)}`;
        if (
          increment(failures, key, limit) >= THRESHOLD &&
          markOnce(emitted, `failure\0${op}`, limit)
        )
          found.push(signal("failure", op, code));
      }
      const fields =
        typeof input === "object" && input !== null && !Array.isArray(input)
          ? (input as Readonly<Record<string, unknown>>)
          : undefined;
      if (
        typeof fields?.cursor === "string" &&
        fields.cursor.length > 0 &&
        increment(cursors, op, limit) >= THRESHOLD &&
        markOnce(emitted, `cursor\0${op}`, limit)
      )
        found.push(signal("cursor", op, FRICTION_CURSOR_CODE));
      return found;
    },
  };
}

const processTracker = createFrictionTracker();

export function observeFriction(
  op: string,
  input: unknown,
  result: ResultEnvelope,
): readonly FrictionSignal[] {
  try {
    return processTracker.observe(op, input, result);
  } catch {
    return [];
  }
}
