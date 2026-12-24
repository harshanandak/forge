import { mirrorRead, type ReadCommand } from "./read.ts";
import { publisher, stage, type Storage } from "./store.ts";
import {
  isVerifiedIdentity,
  type VerifiedIdentity,
} from "../../../src/ports/identity.ts";
import { isProjectName } from "../project-name.ts";
import { isProjectIdentity } from "../v3-project-identity.ts";

type Pin = { name: string; source: string; issuer: string; subject: string };
type MirrorPin = Pin & { idPrefix?: string };
type Id = { toString(): string; name?: string };
interface Env {
  FORGE_MIRRORS?: unknown;
  MIRROR_INTERNAL_KEY?: string;
  CLERK_ISSUER?: string;
  CLERK_CLIENT_ID?: string;
  MIRRORS?: {
    idFromName(name: string): Id;
    get(id: Id): { fetch(request: Request): Promise<Response> };
  };
}
export type PublisherCredential = {
  verify(request: Request, source: string): Promise<boolean>;
};
export const refused = () => new Response(null, { status: 404 });
export const reserved = (name: unknown) =>
  typeof name === "string" && name.startsWith("~");

function configured(env: Env, name: string) {
  const rows: unknown = env.FORGE_MIRRORS;
  if (!Array.isArray(rows)) return;
  const seen = new Set<string>();
  let found: MirrorPin | undefined;
  for (const raw of rows as unknown[]) {
    if (
      !raw ||
      typeof raw !== "object" ||
      ![
        "issuer,name,source,subject",
        "idPrefix,issuer,name,source,subject",
      ].includes(Object.keys(raw).sort().join(","))
    )
      return;
    const pin = raw as MirrorPin;
    if (
      !reserved(pin.name) ||
      !isProjectName(pin.name.slice(1)) ||
      !isProjectIdentity(pin.source) ||
      typeof pin.subject !== "string" ||
      !/^[!-~]{1,255}$/.test(pin.subject) ||
      typeof pin.issuer !== "string" ||
      pin.issuer !== env.CLERK_ISSUER ||
      !URL.canParse(pin.issuer) ||
      new URL(pin.issuer).protocol !== "https:" ||
      new URL(pin.issuer).origin !== pin.issuer ||
      seen.has(pin.name.toLowerCase())
    )
      return;
    seen.add(pin.name.toLowerCase());
    if (name === pin.name) found = pin;
  }
  return found;
}
const encode = (value: string) => new TextEncoder().encode(value);
function key(env: Env) {
  const secret = env.MIRROR_INTERNAL_KEY;
  if (typeof secret !== "string" || secret.length < 32) return;
  return crypto.subtle.importKey(
    "raw",
    encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
function message(pin: MirrorPin, until: number, command: unknown) {
  return encode(
    JSON.stringify([
      command,
      pin.name,
      pin.source,
      pin.issuer,
      pin.subject,
      pin.idPrefix,
      until,
    ]),
  );
}
export function readMirror(
  env: Env,
  name: string,
  identity: VerifiedIdentity,
  read?: ReadCommand,
) {
  const command = read ? { op: read.op, input: read.input } : null;
  return forward(env, name, identity, command);
}
export function managePublisher(
  env: Env,
  name: string,
  identity: VerifiedIdentity,
  action: string,
  expires: number,
) {
  return forward(env, name, identity, { action, expires });
}
async function forward(
  env: Env,
  name: string,
  identity: VerifiedIdentity,
  command: unknown,
): Promise<Response> {
  const pin = configured(env, name);
  const now = Date.now();
  if (
    !pin ||
    !env.MIRRORS ||
    !isVerifiedIdentity(identity) ||
    identity.agent !== undefined ||
    !env.CLERK_CLIENT_ID ||
    identity.audience !== env.CLERK_CLIENT_ID ||
    identity.issuer !== pin.issuer ||
    identity.subject !== pin.subject ||
    identity.authenticatedAt > now ||
    identity.expiresAt <= now
  )
    return refused();
  const signing = await key(env);
  if (!signing) return refused();
  const until = Math.min(identity.expiresAt, now + 10000);
  const mac = await crypto.subtle.sign(
    "HMAC",
    signing,
    message(pin, until, command),
  );
  return env.MIRRORS.get(env.MIRRORS.idFromName(pin.name)).fetch(
    new Request(
      command && typeof command === "object" && "action" in command
        ? "https://mirror.internal/credential"
        : "https://mirror.internal/read",
      {
        method: "POST",
        body: JSON.stringify({
          until,
          command,
          mac: Array.from(new Uint8Array(mac)),
        }),
      },
    ),
  );
}
export class Mirror {
  readonly #env: Env;
  readonly #id: Id;
  readonly #storage: Storage | undefined;
  constructor(ctx: { id: Id; storage?: Storage }, env: Env) {
    this.#storage = ctx.storage;
    this.#env = env;
    this.#id = ctx.id;
  }
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return refused();
    const pin = configured(this.#env, this.#id.name ?? "");
    if (
      !pin ||
      this.#env.MIRRORS?.idFromName(pin.name).toString() !== this.#id.toString()
    )
      return refused();
    try {
      const storage = this.#storage;
      if (request.url === "https://mirror.internal/publish") {
        if (storage) return await stage(storage, pin, request);
        return new Response("publisher not configured", { status: 403 });
      }
      const { until, mac, command } = (await request.json()) as {
        until: number;
        mac: unknown;
        command: unknown;
      };
      if (
        !Number.isSafeInteger(until) ||
        until <= Date.now() ||
        until > Date.now() + 10000 ||
        !Array.isArray(mac) ||
        mac.length !== 32 ||
        !mac.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      )
        return refused();
      const verifying = await key(this.#env);
      if (
        !verifying ||
        !(await crypto.subtle.verify(
          "HMAC",
          verifying,
          new Uint8Array(mac),
          message(pin, until, command),
        )) ||
        until <= Date.now()
      )
        return refused();
      if (
        command &&
        typeof command === "object" &&
        "action" in command &&
        storage &&
        request.url === "https://mirror.internal/credential"
      )
        return publisher(storage, pin, command);
      if (
        storage &&
        command &&
        typeof command === "object" &&
        "op" in command &&
        request.url === "https://mirror.internal/read"
      )
        return mirrorRead(storage, pin.idPrefix, command as ReadCommand);
      if (command !== null || request.url !== "https://mirror.internal/read")
        return refused();
      return new Response("not ready", { status: 503 });
    } catch {
      return refused();
    }
  }
}
