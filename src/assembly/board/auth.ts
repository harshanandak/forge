import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { refuse } from "../../core/trust/index.ts";
import type { StateOwner } from "../../core/state/index.ts";
import type { Actor } from "../../generated/types.ts";
import type { PrivateCreation } from "../../ports/private-creation.ts";

const namespace = "~builtin/board";
const lifetime = 30 * 86_400_000;
const digest = (token: string) => createHash("sha256").update(token).digest();
type Kind = "person" | "agent";
type TokenInfo = {
  id: string;
  kind: Kind;
  name: string;
  principal: string;
  expiresAt: string;
  revoked: boolean;
};
type StoredToken = TokenInfo & { hash: string };
const metadata = ({ hash: _, ...info }: StoredToken) => info;
export function boardTokens(
  owner: StateOwner | undefined,
  project: string,
  now: () => number = Date.now,
) {
  const prefix = `token/${project}/`;
  const rows = () =>
    (owner?.list(namespace, prefix) ?? []).map(
      (row) => row.value as StoredToken,
    );
  return {
    create(
      name: string,
      kind: Kind,
      actor: Actor,
      write: (bytes: Uint8Array) => PrivateCreation,
    ): TokenInfo {
      if (/^(?:fbt_)?[A-Za-z0-9_-]{43}$/i.test(name))
        refuse("INPUT_INVALID", "Choose a name that is not a bearer token.");
      if (!owner)
        refuse("PROVIDER_MISSING", "Board device state is unavailable");
      const id = randomUUID();
      const token = `fbt_${randomBytes(32).toString("base64url")}`;
      const principal = `forge:${kind}:${kind === "agent" ? name : id}`;
      const info = {
        id,
        name,
        kind,
        principal,
        expiresAt: new Date(now() + lifetime).toISOString(),
        revoked: false,
      };
      const file = write(Buffer.from(token));
      try {
        owner.put(
          namespace,
          prefix + id,
          { ...info, hash: digest(token).toString("hex") },
          actor,
          { expectRevision: 0 },
        );
      } catch {
        file.rollback();
        refuse("INTERNAL", "Could not store the Board token.");
      }
      file.release();
      return info;
    },
    list: (): TokenInfo[] => rows().map(metadata),
    revoke(id: string, actor: Actor): boolean {
      const row = owner?.get(namespace, prefix + id);
      const info = row?.value as StoredToken | undefined;
      if (!owner || !row || !info || info.revoked) return false;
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
          timingSafeEqual(candidate, Buffer.from(hash, "hex")),
      );
      return match && metadata(match);
    },
  };
}
