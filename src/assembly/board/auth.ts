import * as crypto from "node:crypto";
import { refuse } from "../../core/trust/index.ts";
import type { StateOwner } from "../../core/state/index.ts";
import type { Actor } from "../../generated/types.ts";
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
export function boardTokens(
  owner: StateOwner | undefined,
  project: string,
  now: () => number = Date.now,
) {
  const prefix = `token/${project}/`;
  const rows = () =>
    (owner?.list(namespace, prefix) ?? [])
      .map(({ value }) => value as StoredToken)
      .filter(safeMetadata);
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
      const file = write(Buffer.from(token));
      try {
        const stored = { ...info, hash: digest(token).toString("hex") };
        owner.put(namespace, prefix + id, stored, actor, { expectRevision: 0 });
      } catch {
        file.rollback();
        refuse("INTERNAL", "Could not store the Board token.");
      }
      try {
        file.release();
      } catch {
        console.warn("Could not close Board token file handles.");
      }
      return { ...info, durability: file.durability };
    },
    list: (): TokenInfo[] => rows().map(metadata),
    revoke(id: string, actor: Actor): boolean {
      const row = owner?.get(namespace, prefix + id);
      const info = row?.value as StoredToken;
      if (!owner || !row || !safeMetadata(info) || info.revoked) return false;
      owner.put(namespace, row.key, { ...info, revoked: true }, actor, {
        expectRevision: row.revision,
      });
      return true;
    },
    authenticate(authorization: string | undefined): TokenInfo | undefined {
      const token = authorization?.match(/^Bearer (fbt_[\w-]{43})$/i)?.[1];
      if (!token) return undefined;
      const candidate = digest(token);
      const time = now();
      const match = rows().find(
        ({ hash, revoked, expiresAt }) =>
          !revoked &&
          Date.parse(expiresAt) > time &&
          typeof hash === "string" &&
          /^[a-f0-9]{64}$/.test(hash) &&
          crypto.timingSafeEqual(candidate, Buffer.from(hash, "hex")),
      );
      return match && metadata(match);
    },
  };
}
