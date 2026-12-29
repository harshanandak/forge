import { ForgeFailure } from "../../../../src/contract/failure.ts";
import {
  DEFAULT_INVITE_TTL_MS,
  DIRECTORY_SCHEMA,
  ORG_REFUSALS,
  approverRole,
  assignFirstOrg,
  isMemberRole,
  listInvites,
  listMembers,
  MAX_INVITE_TTL_MS,
  memberRole,
  memberRoles,
  mintInvite,
  projectOrg,
  projectZone,
  redeemInvite,
  revokeInvite,
  revokeMember,
} from "../../auth/directory.ts";
import { writableStore, type DurableStorage } from "../../store.ts";

export interface DirectoryState {
  readonly storage: DurableStorage;
}

type Input = Record<string, unknown>;

const ok = (value: unknown) => Response.json({ ok: true, value });
const refused = (code: string, message: string, status = 400) =>
  Response.json(
    { ok: false, error: { code, message, retry: "never" } },
    { status },
  );
const refuseInvite = () =>
  refused("AUTH_FORBIDDEN", "This invite cannot be redeemed", 403);

const filled = (input: Input, key: string): string | undefined => {
  const value = input[key];
  return typeof value === "string" && value !== "" ? value : undefined;
};

const optionalApprover = (value: unknown): string | undefined | null => {
  if (value === undefined) return undefined;
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
    ? value
    : null;
};

export class Directory {
  readonly #storage: DurableStorage;
  #created = false;
  constructor(state: DirectoryState, _env?: unknown) {
    this.#storage = state.storage;
  }
  #db() {
    const db = writableStore(this.#storage);
    if (!this.#created) {
      this.#storage.transactionSync(() => {
        for (const statement of DIRECTORY_SCHEMA) db.run(statement);
      });
      this.#created = true;
    }
    return db;
  }
  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      const input: Input =
        request.method === "POST"
          ? (((await request.json()) as Input | null) ?? {})
          : {};
      if (typeof input !== "object" || Array.isArray(input))
        return refused("INPUT_INVALID", "The body must be a JSON object");
      if (route === "POST /invites") {
        const project = filled(input, "project"),
          role = filled(input, "role"),
          ttlMs = input.ttlMs ?? DEFAULT_INVITE_TTL_MS,
          actorApprover = optionalApprover(input.actorApprover);
        if (
          project === undefined ||
          !isMemberRole(role) ||
          typeof ttlMs !== "number" ||
          !Number.isSafeInteger(ttlMs) ||
          ttlMs <= 0 ||
          ttlMs > MAX_INVITE_TTL_MS ||
          actorApprover === null
        )
          return refused(
            "INPUT_INVALID",
            "An invite needs a valid role and a lifetime within 30 days",
          );
        return ok(
          await mintInvite(
            this.#db(),
            project,
            role,
            ttlMs,
            Date.now(),
            actorApprover,
          ),
        );
      }
      if (route === "GET /invites" || route === "GET /members") {
        const project = url.searchParams.get("project"),
          actorApprover = optionalApprover(
            url.searchParams.get("actorApprover") ?? undefined,
          );
        if (project === null || project === "" || actorApprover === null)
          return refused("INPUT_INVALID", "project is required");
        return ok(
          route === "GET /invites"
            ? listInvites(this.#db(), project, actorApprover)
            : listMembers(this.#db(), project, actorApprover),
        );
      }
      if (route === "POST /member-roles") {
        const projects = input.projects,
          issuer = filled(input, "issuer"),
          subject = filled(input, "subject");
        if (
          !Array.isArray(projects) ||
          projects.length > 256 ||
          !projects.every(
            (project): project is string =>
              typeof project === "string" && project !== "",
          ) ||
          issuer === undefined ||
          subject === undefined
        )
          return refused(
            "INPUT_INVALID",
            "projects, issuer and subject are required",
          );
        return ok({
          roles: Object.fromEntries(
            memberRoles(this.#db(), projects, issuer, subject),
          ),
        });
      }
      if (route === "GET /project-zone")
        return ok(
          projectZone(this.#db(), url.searchParams.get("project") ?? ""),
        );
      if (route === "GET /project-org")
        return ok(
          projectOrg(this.#db(), url.searchParams.get("project") ?? ""),
        );
      if (route === "POST /project-org") {
        const { project, expectedGeneration, createSlug, orgId } = input;
        try {
          return ok(
            assignFirstOrg(
              this.#db(),
              { project, expectedGeneration, createSlug, orgId },
              Date.now(),
            ),
          );
        } catch (error) {
          const refusal =
            error instanceof ForgeFailure ? error.error : undefined;
          const status = ORG_REFUSALS[refusal?.code ?? ""];
          if (refusal === undefined || status === undefined) throw error;
          return refused(refusal.code, refusal.message, status);
        }
      }
      if (route === "GET /member") {
        const project = url.searchParams.get("project"),
          issuer = url.searchParams.get("issuer"),
          subject = url.searchParams.get("subject");
        if (
          project === null ||
          project === "" ||
          issuer === null ||
          issuer === "" ||
          subject === null ||
          subject === ""
        )
          return refused(
            "INPUT_INVALID",
            "project, issuer and subject are required",
          );
        const role = memberRole(this.#db(), project, issuer, subject);
        return ok({ active: role !== undefined, ...(role ? { role } : {}) });
      }
      if (route === "GET /approver-member") {
        const project = url.searchParams.get("project"),
          approver = url.searchParams.get("approver");
        if (
          project === null ||
          project === "" ||
          approver === null ||
          !/^[0-9a-f]{64}$/.test(approver)
        )
          return refused("INPUT_INVALID", "project and approver are required");
        const role = approverRole(this.#db(), project, approver);
        return ok({ active: role !== undefined, ...(role ? { role } : {}) });
      }
      if (route === "POST /invites/revoke") {
        const project = filled(input, "project"),
          inviteId = filled(input, "inviteId"),
          actorApprover = optionalApprover(input.actorApprover);
        if (
          project === undefined ||
          inviteId === undefined ||
          actorApprover === null
        )
          return refused("INPUT_INVALID", "project and inviteId are required");
        return ok({
          revoked: revokeInvite(
            this.#db(),
            project,
            inviteId,
            Date.now(),
            actorApprover,
          ),
        });
      }
      if (route === "POST /members/revoke") {
        const project = filled(input, "project"),
          issuer = filled(input, "issuer"),
          subject = filled(input, "subject"),
          actorApprover = optionalApprover(input.actorApprover);
        if (
          project === undefined ||
          issuer === undefined ||
          subject === undefined ||
          actorApprover === null
        )
          return refused(
            "INPUT_INVALID",
            "project, issuer and subject are required",
          );
        const member = revokeMember(
          this.#db(),
          project,
          issuer,
          subject,
          Date.now(),
          actorApprover,
        );
        return member === undefined
          ? refused("NOT_FOUND", "No such member", 404)
          : ok(member);
      }
      if (route === "POST /redeem") {
        const secret = filled(input, "secret"),
          issuer = filled(input, "issuer"),
          subject = filled(input, "subject");
        if (
          secret === undefined ||
          issuer === undefined ||
          subject === undefined
        )
          return refuseInvite();
        const member = await redeemInvite(
          this.#db(),
          secret,
          { issuer, subject },
          Date.now(),
        );
        return member === undefined ? refuseInvite() : ok(member);
      }
      return refused("UNKNOWN_COMMAND", "No such directory route", 404);
    } catch (error) {
      if (
        error instanceof ForgeFailure &&
        error.error.code === "AUTH_FORBIDDEN"
      )
        return refused("AUTH_FORBIDDEN", error.error.message, 403);
      return refused("UNAVAILABLE", "The member directory is unavailable", 503);
    }
  }
}
