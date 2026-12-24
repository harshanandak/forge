import { ForgeFailure } from "../contract/failure.ts";
import type {
  RemoteMoveHost as MoveHost,
  RemoteMovePreview,
} from "../ports/cloud-login.ts";
import type { RemoteMigrationInput as PreviewInput } from "./remote-migrate.ts";
import {
  conflict,
  digest,
  failure,
  object,
  request,
  valueOf,
  type ObjectValue,
} from "./remote-migrate-protocol.ts";

type Role = "source" | "target";
type Reply = ObjectValue | "not-served" | "conflict";
type Inspected = MoveHost & { readonly v3: ObjectValue | undefined };

async function read(
  input: PreviewInput,
  role: Role,
  route: "status" | "restore/verify",
): Promise<Reply> {
  const { fetch: fetcher = fetch, signal, source, target } = input;
  try {
    return valueOf(await request(input[role], fetcher, signal, route, "GET"));
  } catch (error) {
    if (signal?.aborted === true)
      throw failure("INVOCATION_CANCELLED", "The preview was cancelled.");
    if (!(error instanceof ForgeFailure)) throw error;
    const { code, message } = error.error;
    if (code === "UNKNOWN_COMMAND") return "not-served";
    const redirected = message.startsWith("The migration host redirected");
    if (route !== "status" && code === "INPUT_CONFLICT" && !redirected)
      return "conflict";
    const scrub = (text: string) =>
      text
        .replaceAll(source.adminToken, "[token]")
        .replaceAll(target.adminToken, "[token]");
    throw failure(scrub(code), `Reading the ${role} host: ${scrub(message)}`);
  }
}

function stateOf(initialized: unknown, prior: Reply): MoveHost["state"] {
  if (prior === "conflict")
    return initialized === false ? "partly-restored" : "in-use";
  const restore = object(prior);
  if (digest(restore?.pin) || digest(restore?.envelopeDigest))
    return "partly-restored";
  if (initialized === true) return "in-use";
  const empty = restore?.activated === false && restore.pin === null;
  return empty ? "empty" : "unknown";
}

async function inspect(input: PreviewInput, role: Role): Promise<Inspected> {
  const { origin, project } = input[role];
  const status = await read(input, role, "status");
  const prior = await read(input, role, "restore/verify");
  const { initialized, selected, v3 } = object(status) ?? {};
  return {
    origin,
    project,
    kind: typeof initialized === "boolean" ? "forge-cloud" : "unknown",
    state: stateOf(initialized, prior),
    v3: initialized === true ? object(v3) : undefined,
    support: {
      status: status === "not-served" ? status : "served",
      restoreVerify: prior === "not-served" ? prior : "served",
      selected: typeof selected === "boolean" ? selected : "unknown",
      projectIdentity: "unknown",
      hold: "unknown",
      export: "unknown",
      restore: "unknown",
    },
  };
}

function earlierMoveOf({ checkout, journal, source, target }: PreviewInput) {
  const entry = object(journal.read());
  if (!digest(entry?.envelopeDigest) || !digest(entry?.activationDigest))
    return undefined;
  const to = `${String(entry?.targetOrigin)}/p/${String(entry?.targetProject)}`;
  const sameSource =
    entry?.sourceOrigin === source.origin &&
    entry.sourceProject === source.project &&
    entry.projectIdentity === checkout.identity;
  const sameTarget = to === `${target.origin}/p/${target.project}`;
  const known = sameTarget ? "this-move" : "another-target";
  return { relation: sameSource ? known : "another-source", target: to };
}

export async function previewRemoteMove(
  input: PreviewInput,
): Promise<RemoteMovePreview> {
  const { source: from, target: to } = input;
  if (from.origin === to.origin && from.project === to.project)
    throw conflict(
      "The source and target are the same project on the same host.",
    );
  const earlier = earlierMoveOf(input);
  const { v3, ...source } = await inspect(input, "source");
  const { v3: _targetV3, ...target } = await inspect(input, "target");
  const toCloud = target.kind === "forge-cloud";
  return {
    status: "preview",
    projectIdentity: input.checkout.identity,
    source,
    target,
    ...(earlier === undefined ? {} : { earlierMove: earlier }),
    blockers: [
      toCloud &&
        "A move to Forge Cloud cannot be carried out yet; it can only be previewed.",
      ((source.kind === "forge-cloud" && v3 === undefined) ||
        source.state === "empty" ||
        source.state === "partly-restored") &&
        "The source holds no finished project to move.",
      source.support.selected === false &&
        "The source is not selected on its Forge Cloud, so it cannot be held or exported.",
      target.state === "in-use" &&
        earlier?.relation !== "this-move" &&
        "The target already holds a project.",
      target.support.restoreVerify === "not-served" &&
        "The target does not serve restore verification, which a move needs.",
      earlier?.relation === "another-target" &&
        `An earlier move to ${earlier.target} may already be live.`,
    ].filter((reason) => reason !== false),
    steps: [
      "Hold the source project, which stops its writes.",
      "Export the source; any partial restore on the target must match it.",
      "Restore and verify it on the target, then promote and resume.",
      "Save a credential for the target and switch this checkout to it.",
    ],
    approvals: toCloud
      ? ["The project owner approves promote, then resume, on Forge Cloud."]
      : ["The target admin token authorizes both promote and resume."],
  };
}
