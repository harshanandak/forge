import { expect, test } from "bun:test";
import { mcpToolName } from "../../src/contract/naming.ts";
import { HUMAN_REMOTE, MATRIX, NOTE, ONLY, type Step } from "./matrix.ts";
import {
  hostedMcp,
  nativeBuilt,
  nodeCli,
  stdioMcp,
  warmCli,
  type Group,
  type Surface,
} from "./surfaces.ts";

const TIMES = new Set([
  "createdAt",
  "updatedAt",
  "expiresAt",
  "receivedAt",
  "proposedAt",
]);

function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable);
  if (typeof value !== "object" || value === null) return value;
  const fields = value as Readonly<Record<string, unknown>>;
  if (fields.kind === "untrusted") return fields.text;
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, entry]) => {
      if (TIMES.has(key)) {
        expect(new Date(entry as string).toISOString()).toBe(entry as string);
        return [];
      }
      if (key === "holder") return [];
      if (key === "id" && typeof entry === "string")
        return [[key, entry.replace(/^project\/[0-9a-f]{16}\//, "")]];
      return [[key, comparable(entry)]];
    }),
  );
}

async function check(
  surface: Surface,
  group: Group,
  step: Step,
  noteId: string,
) {
  const differs = step.differs?.[group];
  if (step.afterHours !== undefined) surface.advance?.(step.afterHours);
  const outcome = await surface.call(
    step.op,
    {
      ...step.input,
      ...(step.input.id === NOTE ? { id: noteId } : {}),
      ...differs?.add,
    },
    step.as ?? "first",
  );
  const wanted = differs?.expect ?? step.expect;
  if ("code" in wanted) {
    expect(outcome, step.name).toMatchObject({ ok: false, ...wanted });
    return noteId;
  }
  if (!outcome.ok)
    throw new Error(`${step.name}: ${outcome.code}: ${outcome.message}`);
  const result = comparable(outcome.result) as Record<string, unknown>;
  for (const key of differs?.extra ?? []) {
    expect(result, step.name).toHaveProperty(key);
    delete result[key];
  }
  if ("result" in wanted) expect(result, step.name).toEqual(wanted.result);
  else expect(result, step.name).toMatchObject(wanted.includes);
  return step.op === "memory.add"
    ? (outcome.result as { id: string }).id
    : noteId;
}

async function passes(open: () => Promise<Surface>, group: Group) {
  const surface = await open();
  try {
    let noteId = "";
    for (const step of MATRIX)
      noteId = await check(surface, group, step, noteId);
    if (surface.tools === undefined) return;
    const listed = await surface.tools();
    for (const verb of HUMAN_REMOTE)
      expect(
        [...listed].filter(
          (name) =>
            name.endsWith("remote-" + verb) || name.endsWith("remote_" + verb),
        ),
      ).toEqual([]);
    const shared = new Set(MATRIX.map((step) => mcpToolName(step.op)!));
    const only = ONLY[group].flatMap((entry) => entry.tools);
    expect([...listed].sort()).toEqual([...shared, ...only].sort());
  } finally {
    await surface.close();
  }
}

const TIMEOUT = 240_000;

test(
  "the pure-Node CLI passes the parity matrix",
  async () => {
    await passes(nodeCli, "local");
  },
  TIMEOUT,
);

test(
  "the Node CLI passes the parity matrix through a warm daemon",
  async () => {
    await passes(() => warmCli("node"), "local");
  },
  TIMEOUT,
);

test(
  "local stdio MCP passes the parity matrix",
  async () => {
    await passes(stdioMcp, "local");
  },
  TIMEOUT,
);

test(
  "hosted HTTP /mcp passes the parity matrix",
  async () => {
    await passes(hostedMcp, "hosted");
  },
  TIMEOUT,
);

test.skipIf(!nativeBuilt() && process.env.FORGE_PARITY_NATIVE !== "1")(
  "the native CLI passes the parity matrix through a warm daemon",
  async () => {
    await passes(() => warmCli("native"), "local");
  },
  TIMEOUT,
);
