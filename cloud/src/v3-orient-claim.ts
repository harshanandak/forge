import { ForgeFailure } from "../../src/contract/failure.ts";
import { fail } from "./issue-read.ts";
import { ORIENT_AND_CLAIM_OP } from "./hosted-registration.ts";
import { commandV3 } from "./v3-commands.ts";
import { orientMcpV3Issue } from "./v3-orient.ts";

const HELD_BY_OTHERS: ReadonlySet<string> = new Set([
  "LEASE_HELD",
  "CLAIM_BLOCKED",
]);

type Command = Parameters<typeof commandV3>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function claimOrRefusal(command: Command): Response | Record<string, unknown> {
  try {
    return commandV3(...command);
  } catch (error) {
    if (
      !(error instanceof ForgeFailure) ||
      !HELD_BY_OTHERS.has(error.error.code)
    )
      throw error;
    const { code, message, lease } = error.error;
    return {
      claimed: false,
      refusal: { code, message },
      ...(lease?.holder === undefined
        ? {}
        : {
            lease: {
              holder: lease.holder,
              generation: lease.generation,
              expiresAt: lease.expiresAt,
            },
          }),
    };
  }
}

export function orientSnapshot(
  db: Command[0],
  seal: Command[1],
  image: () => Command[2],
  text: string,
  host: Command[4],
): Response {
  return db.transaction(() => commandV3(db, seal, image(), text, host));
}

export async function mcpCommandV3(...command: Command): Promise<Response> {
  const [db, seal, image, text, host] = command;
  const body: unknown = JSON.parse(text);
  if (!isObject(body) || body.op !== ORIENT_AND_CLAIM_OP)
    return commandV3(...command);
  const { input } = body;
  if (!isObject(input) || typeof input.id !== "string")
    throw fail("INPUT_INVALID", "input must be { id, ttlSeconds? }");
  const oriented = orientMcpV3Issue(
    db,
    image,
    { id: input.id },
    host.now,
    host.prefix,
  );
  const claimed = claimOrRefusal([
    db,
    seal,
    image,
    JSON.stringify({ ...body, op: "issue.claim" }),
    host,
  ]);
  const outcome =
    claimed instanceof Response
      ? {
          claimed: true,
          lease: ((await claimed.json()) as { result: unknown }).result,
        }
      : claimed;
  return Response.json({
    ok: true,
    op: ORIENT_AND_CLAIM_OP,
    status: "OK",
    result: { ...oriented, ...outcome },
    warnings: [],
  });
}
