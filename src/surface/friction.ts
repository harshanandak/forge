import { createHash } from "node:crypto";
import type { ResultEnvelope } from "../generated/types.ts";

export const FRICTION_CURSOR_CODE = "CURSOR_CONTINUED";

const DEFAULT_BOUND = 256;
const EMITTED_BOUND = 4096;
const THRESHOLD = 3;
const MAX_INPUT_DEPTH = 64;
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

function canonical(value: unknown, depth = 0): string {
  if (typeof value !== "object" || value === null)
    return JSON.stringify(value) ?? "null";
  if (depth > MAX_INPUT_DEPTH) throw new Error("Input is too deep to compare");
  if (Array.isArray(value))
    return `[${value.map((item) => canonical(item, depth + 1)).join(",")}]`;
  const fields = value as Record<string, unknown>;
  const pairs = Object.keys(fields)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonical(fields[key], depth + 1)}`,
    );
  return `{${pairs.join(",")}}`;
}

function inputDigest(input: unknown): string | undefined {
  try {
    return createHash("sha256").update(canonical(input)).digest("hex");
  } catch {
    return undefined;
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

function markOnce(set: Set<string>, key: string, bound: number): boolean {
  if (set.has(key) || set.size >= bound) return false;
  set.add(key);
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
  const emitted = new Set<string>();
  return {
    observe(op: string, input: unknown, result: ResultEnvelope) {
      if (!OPERATION.test(op) || op.startsWith("catalog.")) return [];
      const found: FrictionSignal[] = [];
      const code = result.ok ? undefined : result.error.code;
      if (code === "REVISION_CONFLICT" || code === "LEASE_HELD")
        found.push(signal("direct", op, code));
      if (!result.ok && validCode(code) && code !== "UNKNOWN_COMMAND") {
        const digest = inputDigest(input);
        if (
          digest !== undefined &&
          increment(failures, `${op}\0${digest}`, limit) >= THRESHOLD &&
          markOnce(emitted, `failure\0${op}`, EMITTED_BOUND)
        )
          found.push(signal("failure", op, code));
      }
      const fields =
        typeof input === "object" && input !== null && !Array.isArray(input)
          ? (input as Readonly<Record<string, unknown>>)
          : undefined;
      if (
        result.ok &&
        typeof fields?.cursor === "string" &&
        fields.cursor.length > 0 &&
        increment(cursors, op, limit) >= THRESHOLD &&
        markOnce(emitted, `cursor\0${op}`, EMITTED_BOUND)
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
