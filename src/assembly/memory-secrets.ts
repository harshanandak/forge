import { requireMemory } from "../registration.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  classify,
  MAX_CLASSIFY_INPUT_LENGTH,
} from "../core/classify/classify.ts";
import { isObject } from "../core/config/pointer.ts";

const fields = [
  "text",
  "scope",
  "subject",
  "predicate",
  "tags",
  "links",
  "rawTrail",
  "reason",
  "changedScope",
  "removedOwnerTags",
  "title",
  "consequences",
  "premises",
  "assumptions",
  "evidence",
  "rejectedAlternatives",
  "revisitTrigger",
  "docTargets",
  "withdrawn",
  "approval",
  "versionApproval",
  "ruleStamp",
];

const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isObject(value)) return Object.values(value).flatMap(strings);
  return [];
}

export function memoryProblem(note: unknown): string | undefined {
  if (!isObject(note)) return;
  if (
    note.at !== undefined &&
    (typeof note.at !== "string" || !requireMemory().validUtcIso(note.at))
  )
    return "Memory timestamp must be a valid UTC ISO-8601 timestamp.";
  const parts: string[] = [];
  const names: string[] = [];
  for (const name of fields) {
    const field = note[name];
    const values = strings(
      name === "text" && isObject(field) ? field.text : field,
    );
    if (!values.length) continue;
    names.push(name);
    for (const value of values) {
      if (value.length > MAX_CLASSIFY_INPUT_LENGTH)
        return `Memory ${name} is too large to check. Shorten it before saving.`;
      if (classify(value).hasNonPiiFinding)
        return `Possible secret in memory ${name}. Save the variable name instead of its value.`;
      parts.push(value);
    }
  }
  if (parts.length > 1) {
    const joined = parts.join("");
    if (joined.length > MAX_CLASSIFY_INPUT_LENGTH)
      return `Memory fields ${names.join(", ")} are too large to check together. Shorten them before saving.`;
    if (classify(joined).hasNonPiiFinding)
      return `Possible secret across memory ${names.join(", ")}. Save the variable name instead of its value.`;
  }
  for (const child of [
    note.proposal,
    ...rows(note.rejectedProposals),
    ...rows(note.previous),
  ]) {
    if (!child) continue;
    const problem = memoryProblem(child);
    if (problem) return problem;
  }
}

export function checkMemoryInput(op: string, input: unknown): void {
  if (!isObject(input)) return;
  if (
    ![
      "memory.add",
      "memory.convert",
      "memory.restore",
      "memory.move",
      "memory.forget",
      "memory.accept",
      "memory.reject",
      "memory.withdraw",
      "decision.propose",
      "decision.supersede",
      "decision.adopt",
    ].includes(op)
  )
    return;
  for (const entry of [input, ...rows(input.items)]) {
    const message = memoryProblem(entry);
    if (message)
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message,
        retry: "never",
      });
  }
}

export function checkedRestore(
  input: unknown,
): { input: unknown; message: string } | undefined {
  const bundle = input as { notes: { id: string }[] };
  const refused: string[] = [];
  const notes = bundle.notes.filter((note) => {
    const issue = memoryProblem(note);
    if (issue) refused.push(`${note.id} — ${issue}`);
    return !issue;
  });
  if (!refused.length) return;
  const message = `Refused ${refused.length} memory note${refused.length === 1 ? "" : "s"} (${refused.join(", ")}).`;
  if (!notes.length)
    throw new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });
  return { input: { ...bundle, notes }, message };
}
