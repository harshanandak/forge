import { randomUUID } from "node:crypto";
import { ForgeFailure } from "../contract/failure.ts";
import { canonicalJson } from "../core/config/pointer.ts";
import { PROJECT_ID_PATTERN } from "./project-manifest.ts";
import {
  heldRepair,
  isMoveId,
  refusedReservation,
  withoutTokens,
  type SourceMove,
} from "./remote-migrate-move.ts";
import {
  archiveOf,
  conflict,
  digest,
  failure,
  object,
  request,
  unavailable,
  valueOf,
  type Archive,
  type MigrationEndpoint,
} from "./remote-migrate-protocol.ts";

export interface RemoteMigrationJournalEntry {
  readonly sourceOrigin: string;
  readonly sourceProject: string;
  readonly targetOrigin: string;
  readonly targetProject: string;
  readonly projectIdentity: string;
  readonly moveId?: string;
  readonly envelopeDigest?: string;
  readonly activationDigest?: string;
}
export interface RemoteMigrationJournal {
  read(): RemoteMigrationJournalEntry | undefined;
  write(entry: RemoteMigrationJournalEntry): void;
  remove(): void;
}
export interface RemoteMigrationInput {
  readonly checkout: {
    readonly identity: string;
    readonly origin: string;
    readonly project: string;
  };
  readonly source: MigrationEndpoint;
  readonly target: MigrationEndpoint;
  readonly journal: RemoteMigrationJournal;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly exportTimeoutMs?: number;
}
export interface RemoteMigrationResult {
  readonly status: "migrated";
  readonly projectIdentity: string;
  readonly sourceProject: string;
  readonly targetProject: string;
  readonly envelopeDigest: string;
  readonly activationDigest: string;
  readonly pages: number;
}

const EXPORT_TIMEOUT_MS = 180_000;
const EXPORT_POLL_MS = 1_000;
const sleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const checkpointPending = (error: unknown): boolean =>
  error instanceof ForgeFailure &&
  error.error.code === "INPUT_CONFLICT" &&
  error.error.message.startsWith(
    "Cloud v3 export requires a completed checkpoint",
  );
const inputConflict = (error: unknown): error is ForgeFailure =>
  error instanceof ForgeFailure && error.error.code === "INPUT_CONFLICT";
const resumeComplete = (error: unknown): boolean =>
  inputConflict(error) &&
  error.error.message.startsWith("The project is not stopped awaiting resume");

async function exportWhenReady(
  input: RemoteMigrationInput,
  fetcher: typeof fetch,
): Promise<Archive> {
  const now = input.now ?? Date.now;
  const wait = input.wait ?? sleep;
  const deadline = now() + (input.exportTimeoutMs ?? EXPORT_TIMEOUT_MS);
  for (;;) {
    try {
      return archiveOf(
        await request(
          input.source,
          fetcher,
          input.signal,
          "export",
          "POST",
          JSON.stringify({ projectIdentity: input.checkout.identity }),
        ),
        input.checkout.identity,
      );
    } catch (error) {
      const remaining = deadline - now();
      if (!checkpointPending(error) || remaining <= 0) throw error;
      await wait(Math.min(EXPORT_POLL_MS, remaining), input.signal);
    }
  }
}

function heldFailure(
  error: unknown,
  signal: AbortSignal | undefined,
  release: string,
): unknown {
  if (
    signal?.aborted === true ||
    (error instanceof ForgeFailure &&
      error.error.code === "INVOCATION_CANCELLED")
  )
    return new ForgeFailure({
      code: "INVOCATION_CANCELLED",
      message: "The migration was cancelled.",
      retry: "never",
      repair: release,
    });
  if (!(error instanceof ForgeFailure))
    return new ForgeFailure({
      code: "UNAVAILABLE",
      message: "The migration could not be completed.",
      retry: "never",
      repair: release,
    });
  return new ForgeFailure({
    ...error.error,
    repair:
      error.error.repair === undefined
        ? release
        : `${error.error.repair} ${release}`,
  });
}

function journalEntry(value: unknown): RemoteMigrationJournalEntry | undefined {
  const entry = object(value);
  if (entry === undefined) return undefined;
  const strings = [
    "sourceOrigin",
    "sourceProject",
    "targetOrigin",
    "targetProject",
    "projectIdentity",
  ].every((key) => typeof entry[key] === "string" && entry[key] !== "");
  const verified =
    digest(entry.envelopeDigest) && digest(entry.activationDigest);
  const reserved =
    entry.envelopeDigest === undefined && entry.activationDigest === undefined;
  const moving = isMoveId(entry.moveId);
  if (
    !strings ||
    (!moving && entry.moveId !== undefined) ||
    !(verified || (reserved && moving))
  )
    return undefined;
  return entry as unknown as RemoteMigrationJournalEntry;
}

function otherTarget(
  { source }: RemoteMigrationInput,
  { moveId, activationDigest, ...entry }: RemoteMigrationJournalEntry,
): ForgeFailure {
  const { targetOrigin: origin, targetProject: project } = entry;
  const live = activationDigest !== undefined;
  return conflict(
    live
      ? `An earlier migration to ${origin}/p/${project} may already be live; rerun with that target, or delete .forge/remote-migrate.json after discarding it`
      : `An earlier migration to ${origin}/p/${project} is unfinished; rerun with that target, or cancel it first`,
    moveId === undefined
      ? undefined
      : heldRepair(source, { id: moveId, origin, project }, live),
  );
}

function matchingJournal(
  input: RemoteMigrationInput,
): RemoteMigrationJournalEntry | undefined {
  const entry = journalEntry(input.journal.read());
  if (
    entry === undefined ||
    entry.sourceOrigin !== input.source.origin ||
    entry.sourceProject !== input.source.project ||
    entry.projectIdentity !== input.checkout.identity
  )
    return undefined;
  if (
    entry.targetOrigin !== input.target.origin ||
    entry.targetProject !== input.target.project
  )
    throw otherTarget(input, entry);
  return entry;
}

export async function migrateCloudToServe(
  input: RemoteMigrationInput,
): Promise<RemoteMigrationResult> {
  const fetcher = input.fetch ?? fetch;
  const signal = input.signal;
  if (
    input.checkout.origin !== input.source.origin ||
    input.checkout.project !== input.source.project
  )
    throw conflict(
      "The checkout cloud binding does not match the migration source",
    );
  const identity = input.checkout.identity;
  if (!PROJECT_ID_PATTERN.test(identity))
    throw failure(
      "INPUT_INVALID",
      "The checkout project identity is not a UUID",
    );
  const call = (
    endpoint: MigrationEndpoint,
    route: string,
    method: string,
    body?: string,
    manifestDigest?: string,
  ) => request(endpoint, fetcher, signal, route, method, body, manifestDigest);
  const journal = matchingJournal(input);
  const move: SourceMove = {
    id: journal?.moveId ?? randomUUID(),
    origin: input.target.origin,
    project: input.target.project,
  };
  const entry: RemoteMigrationJournalEntry = {
    ...journal,
    sourceOrigin: input.source.origin,
    sourceProject: input.source.project,
    targetOrigin: move.origin,
    targetProject: move.project,
    projectIdentity: identity,
    moveId: move.id,
  };
  const live = journal?.activationDigest !== undefined;
  const guide = (mayBeLive: boolean) =>
    heldRepair(input.source, move, mayBeLive);
  let guidance = journal === undefined ? undefined : guide(live);
  try {
    let rememberedPin: string | undefined;
    let promoted: string | undefined;
    try {
      const prior = valueOf(await call(input.target, "restore/verify", "GET"));
      if (prior.activated === false) {
        if (digest(prior.pin)) rememberedPin = prior.pin;
        else if (prior.pin !== null)
          throw unavailable("The target restore state was invalid");
      } else if (digest(prior.envelopeDigest)) {
        rememberedPin = prior.envelopeDigest;
      } else throw unavailable("The target restore state was invalid");
    } catch (error) {
      if (!inputConflict(error)) throw error;
      if (journal?.activationDigest === undefined)
        throw conflict("The target project is not empty");
      rememberedPin = journal.envelopeDigest;
      promoted = journal.activationDigest;
    }
    if (journal?.moveId === undefined)
      try {
        input.journal.write(entry);
      } catch {
        throw unavailable(
          "The move could not be recorded in this checkout, so this run held nothing.",
        );
      }
    guidance = guide(live);
    const reservation = { action: "hold", move };
    const held = await call(
      input.source,
      "hold",
      "POST",
      JSON.stringify(reservation),
    )
      .then(valueOf)
      .catch((error: unknown) => {
        const refusal = refusedReservation(error, input.source, move, live);
        if (refusal === undefined) throw error;
        if (journal === undefined) input.journal.remove();
        guidance = undefined;
        throw refusal;
      });
    if (
      held.held !== true ||
      canonicalJson(held.move ?? null) !== canonicalJson(move)
    )
      throw unavailable("The source project was not reserved for this move");
    const archive = await exportWhenReady(input, fetcher);
    if (rememberedPin !== undefined && rememberedPin !== archive.pin)
      throw conflict(
        "The source export changed after the target restore started",
      );
    const result = (activationDigest: string): RemoteMigrationResult => ({
      status: "migrated",
      projectIdentity: identity,
      sourceProject: input.source.project,
      targetProject: input.target.project,
      envelopeDigest: archive.pin,
      activationDigest,
      pages: archive.pages.length,
    });
    const resume = async (activationDigest: string): Promise<void> => {
      try {
        const lifecycle = valueOf(
          await call(
            input.target,
            "restore/resume",
            "POST",
            JSON.stringify({ activationDigest }),
          ),
        );
        if (lifecycle.state !== "resumed")
          throw unavailable("The target restore was not resumed");
      } catch (error) {
        if (!resumeComplete(error)) throw error;
      }
    };
    if (promoted !== undefined) {
      await resume(promoted);
      return result(promoted);
    }
    for (const [page, member] of archive.pages.entries()) {
      const uploaded = valueOf(
        await call(
          input.target,
          "restore",
          "POST",
          JSON.stringify({
            page,
            ...member,
            ...(page === 0 ? { manifest: archive.manifest } : {}),
          }),
          page === 0 ? archive.pin : undefined,
        ),
      );
      if (uploaded.page !== page)
        throw unavailable(
          "The target restore returned an invalid page receipt",
        );
    }
    const verified = valueOf(await call(input.target, "restore/verify", "GET"));
    if (
      verified.envelopeDigest !== archive.pin ||
      verified.publicDigest !== archive.manifest.publicDigest ||
      verified.coveredHead !== archive.manifest.head ||
      canonicalJson(verified.pages) !== canonicalJson(archive.manifest.pages) ||
      !digest(verified.activationDigest)
    )
      throw conflict(
        "The target restore verification did not match the pinned export",
      );
    const activationDigest = verified.activationDigest;
    try {
      input.journal.write({
        ...entry,
        envelopeDigest: archive.pin,
        activationDigest,
      });
    } catch (error) {
      if (input.signal?.aborted === true) throw error;
      throw unavailable(
        "The target is restored but not promoted; rerunning the same command is safe.",
      );
    }
    guidance = guide(true);
    const lifecycle = valueOf(
      await call(
        input.target,
        "restore/promote",
        "POST",
        JSON.stringify({ activationDigest }),
      ),
    );
    if (lifecycle.state !== "promoted")
      throw unavailable("The target restore was not promoted");
    await resume(activationDigest);
    return result(activationDigest);
  } catch (error) {
    throw withoutTokens(
      guidance === undefined ? error : heldFailure(error, signal, guidance),
      [input.source.adminToken, input.target.adminToken],
    );
  }
}
