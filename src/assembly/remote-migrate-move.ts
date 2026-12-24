import { ForgeFailure } from "../contract/failure.ts";
import {
  conflict,
  failure,
  type MigrationEndpoint,
} from "./remote-migrate-protocol.ts";

export interface SourceMove {
  readonly id: string;
  readonly origin: string;
  readonly project: string;
}
type Source = Pick<MigrationEndpoint, "origin" | "project">;

const MOVE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RESERVING_HOST = "Forge 0.0.18 or later";

export const isMoveId = (value: unknown): value is string =>
  typeof value === "string" && MOVE_ID.test(value);

const cancelCall = (source: Source, move: SourceMove): string =>
  `POST ${source.origin}/p/${source.project}/hold with body ${JSON.stringify({ action: "release", move })} using the source admin token, then delete .forge/remote-migrate.json`;

const liveNote = (move: SourceMove, live: boolean): string =>
  live
    ? `The target ${move.origin}/p/${move.project} may already be accepting writes: rerun the same command to finish, and discard that target before any release of the source. `
    : "";

export const heldRepair = (
  source: Source,
  move: SourceMove,
  live: boolean,
): string =>
  `${liveNote(move, live)}The source project may be held and reserved for this move. Release it only when migration will not be rerun: ${cancelCall(source, move)}.`;

export function refusedReservation(
  error: unknown,
  source: Source,
  move: SourceMove,
  live: boolean,
): ForgeFailure | undefined {
  if (!(error instanceof ForgeFailure)) return undefined;
  const { code, message } = error.error;
  if (
    code === "UNKNOWN_COMMAND" ||
    (code === "INPUT_INVALID" && message.startsWith("action must be"))
  )
    return failure(
      "UNAVAILABLE",
      "The source host is too old to reserve a move destination, so this run held nothing.",
      `${liveNote(move, live)}Update the source host to ${RESERVING_HOST}, then rerun the same command.`,
    );
  if (code !== "INPUT_CONFLICT") return undefined;
  if (message.startsWith("The project is reserved for a different move"))
    return conflict(
      message,
      `${liveNote(move, live)}This run held nothing. Finish or cancel the other move from the checkout that started it.`,
    );
  if (message.startsWith("The project was released while this move"))
    return conflict(
      message,
      `Discard anything already restored at ${move.origin}/p/${move.project}. Then cancel this move: ${cancelCall(source, move)}. Then rerun the same command.`,
    );
  return undefined;
}

export function withoutTokens(
  error: unknown,
  tokens: readonly string[],
): unknown {
  if (!(error instanceof ForgeFailure)) return error;
  const scrub = (text: string): string =>
    tokens.reduce((rest, token) => rest.replaceAll(token, "[token]"), text);
  const { code, message, repair } = error.error;
  return new ForgeFailure({
    ...error.error,
    code: scrub(code),
    message: scrub(message),
    ...(repair === undefined ? {} : { repair: scrub(repair) }),
  });
}
