import * as crypto from "node:crypto";
import { ForgeFailure } from "../../contract/failure.ts";
import { refuse } from "../../core/trust/index.ts";
import type { StateOwner } from "../../core/state/index.ts";
import type { Actor, ForgeError } from "../../generated/types.ts";
import type { PrivateCreation } from "../../ports/private-creation.ts";

const namespace = "~builtin/board";
const lifetime = 30 * 86_400_000;
const digest = (token: string) =>
  crypto.createHash("sha256").update(token).digest();
type TokenInfo = {
  id: string;
  kind: "person" | "agent";
  name: string;
  principal: string;
  expiresAt: string;
  revoked: boolean;
};
type StoredToken = TokenInfo & { hash: string };
const safeMetadata = (info: TokenInfo) =>
  info != null &&
  Object.getPrototypeOf(info) === Object.prototype &&
  [info.name, info.principal].every(
    (value) => typeof value === "string" && !/[\w-]{43}/.test(value),
  );
const metadata = ({ hash: _, ...info }: StoredToken) => info;

function publicationFailure(error: unknown, discard: () => void): ForgeFailure {
  const refusal = error instanceof ForgeFailure ? error : undefined;
  let cause = error;
  if (
    refusal?.reasonId === "private-create-conflict" ||
    refusal?.reasonId === "private-create-unsupported" ||
    refusal?.error.code === "INPUT_INVALID"
  ) {
    try {
      discard();
    } catch (cleanup) {
      cause = new AggregateError(
        [error, cleanup],
        "Could not remove the unpublished Board token record.",
      );
    }
  }
  const detail: ForgeError = refusal?.error ?? {
    code: "UNAVAILABLE",
    message: "Could not confirm the Board token file.",
    retry: "reconcile_first",
  };
  const failure = new ForgeFailure(
    {
      ...detail,
      repair:
        detail.repair ??
        "Keep the existing output if it contains the intended token. To retry, use a new output path.",
    },
    refusal?.reasonId,
  );
  return Object.defineProperty(failure, "cause", { value: cause });
}

export function boardTokens(
  owner: StateOwner | undefined,
  project: string,
  now: () => number = Date.now,
) {
  const prefix = `token/${project}/`;
  const rows = () =>
    (owner?.list(namespace, prefix) ?? [])
      .map(({ key, revision, value }) => ({
        key,
        revision,
        info: value as StoredToken,
      }))
      .filter(({ info }) => safeMetadata(info));
  return {
    create(
      name: string,
      kind: TokenInfo["kind"],
      actor: Actor,
      write: (bytes: Uint8Array) => PrivateCreation,
    ): TokenInfo & Pick<PrivateCreation, "durability"> {
      if (!owner) refuse("PROVIDER_MISSING", "Board state is unavailable.");
      const id = crypto.randomUUID();
      const info = {
        id,
        name,
        kind,
        principal: `forge:${kind}:${kind === "agent" ? name : id}`,
        expiresAt: new Date(now() + lifetime).toISOString(),
        revoked: false,
      };
      if (!safeMetadata(info)) refuse("INPUT_INVALID", "Unsafe token name.");
      const token = `fbt_${crypto.randomBytes(32).toString("base64url")}`;
      const stored = { ...info, hash: digest(token).toString("hex") };
      const key = prefix + id;
      const { revision } = owner.put(namespace, key, stored, actor, {
        expectRevision: 0,
      });
      let file: PrivateCreation;
      try {
        file = write(Buffer.from(token));
      } catch (error) {
        throw publicationFailure(error, () => {
          owner.delete(namespace, key, actor, { expectRevision: revision });
        });
      }
      try {
        file.release();
      } catch {
        console.warn("Could not close Board token file handles.");
      }
      return { ...info, durability: file.durability };
    },
    list: (): TokenInfo[] => rows().map(({ info }) => metadata(info)),
    revoke(id: string, actor: Actor): boolean {
      const row = owner?.get(namespace, prefix + id);
      const info = row?.value as StoredToken;
      if (!owner || !row || !safeMetadata(info) || info.revoked) return false;
      try {
        owner.put(namespace, row.key, { ...info, revoked: true }, actor, {
          expectRevision: row.revision,
        });
      } catch (error) {
        if (
          error instanceof ForgeFailure &&
          error.error.code === "REVISION_CONFLICT"
        ) {
          const current = owner.get(namespace, row.key)?.value as StoredToken;
          if (safeMetadata(current) && current.revoked) return false;
        }
        throw error;
      }
      return true;
    },
    authenticate(authorization: string | undefined): TokenInfo | undefined {
      const token = authorization?.match(/^Bearer (fbt_[\w-]{43})$/i)?.[1];
      if (!token) return undefined;
      const candidate = digest(token);
      const records = rows();
      const time = now();
      const match = records.find(
        ({ info: { hash, revoked } }) =>
          !revoked &&
          typeof hash === "string" &&
          /^[a-f0-9]{64}$/.test(hash) &&
          crypto.timingSafeEqual(candidate, Buffer.from(hash, "hex")),
      );
      if (!match) return undefined;
      const { info, key, revision } = match;
      if (Date.parse(info.expiresAt) > time) return metadata(info);
      try {
        owner?.put(
          namespace,
          key,
          { ...info, revoked: true },
          { kind: "agent", id: "board-expiry" },
          { expectRevision: revision },
        );
      } catch {
        return undefined;
      }
      return undefined;
    },
  };
}
