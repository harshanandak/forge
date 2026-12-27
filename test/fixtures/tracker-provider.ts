import tracker from "../../schemas/interfaces/forge.tracker.json" with { type: "json" };
import type {
  BlockManifest,
  OperationDeclaration,
} from "../../src/generated/types.ts";

export const TRACKER_INTERFACE: string = `${tracker.id}@${tracker.version}`;

export function trackerOperations(noun: string): BlockManifest["operations"] {
  return Object.fromEntries(
    Object.entries(tracker.operations).map(([verb, expected]) => [
      `${noun}.${verb}`,
      {
        input: "value.json",
        output: "value.json",
        context: expected.context as OperationDeclaration["context"],
        ...("leaseMode" in expected
          ? {
              leaseMode: expected.leaseMode as NonNullable<
                OperationDeclaration["leaseMode"]
              >,
            }
          : {}),
        timeoutMs: 1000,
        effects: expected.access === "write" ? [`${noun}:write`] : [],
        idempotent: expected.idempotent,
        callers: ["human", "agent"],
        stability: "experimental",
      },
    ]),
  );
}
