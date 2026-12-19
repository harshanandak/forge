import {
  admit,
  type Admission,
  type McpPolicy,
} from "../../src/blocks/cloud/mcp-admission.ts";

const idleMs = 15 * 60_000;
const tokenMs = 60_000;

interface Scope {
  readonly principalId: string;
  readonly projectId: string;
}

interface Session extends Scope {
  readonly generation: string;
  readonly expiresAt: number;
  readonly grant?: { readonly digest: string; readonly until: number };
}

export interface SessionStore {
  get(id: string): Session | undefined;
  set(id: string, session: Session): void;
}

const maxSessions = 1024;

export function memorySessions(now: () => number): SessionStore {
  const entries = new Map<string, Session>();
  let nextExpiry = Infinity;

  function sweep() {
    const time = now();
    if (time < nextExpiry) return;
    nextExpiry = Infinity;
    for (const [id, session] of entries) {
      if (session.expiresAt <= time) entries.delete(id);
      else nextExpiry = Math.min(nextExpiry, session.expiresAt);
    }
  }

  return {
    get(id) {
      sweep();
      return entries.get(id);
    },
    set(id, session) {
      sweep();
      if (entries.size >= maxSessions && !entries.has(id))
        throw new Error("MCP session capacity reached");
      entries.set(id, session);
      nextExpiry = Math.min(nextExpiry, session.expiresAt);
    },
  };
}

function bytes(value: unknown): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(value));
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function digest(policy: McpPolicy): Promise<string> {
  return hex(
    await crypto.subtle.digest(
      "SHA-256",
      bytes(policy.hardRules.map(({ id, text }) => [id, text])),
    ),
  );
}

function payload(id: string, session: Session): Uint8Array<ArrayBuffer> {
  return bytes([
    "forge.orient.v1",
    id,
    session.principalId,
    session.projectId,
    session.generation,
    session.grant?.digest,
    session.grant?.until,
  ]);
}

export interface McpSessions {
  open(scope: Scope): string;
  orient(
    id: string,
    scope: Scope,
    policy: McpPolicy,
    run: () => Promise<{
      ok: boolean;
      complete: boolean;
      continuation?: unknown;
    }>,
  ): Promise<string | undefined>;
  check(
    id: string,
    scope: Scope,
    policy: McpPolicy,
    op: string,
    token?: string,
  ): Promise<Admission>;
}

export function mcpSessions(
  store: SessionStore,
  key: CryptoKey,
  now: () => number,
): McpSessions {
  function current(id: string, scope: Scope) {
    const state = store.get(id);
    return state &&
      state.principalId === scope.principalId &&
      state.projectId === scope.projectId &&
      now() < state.expiresAt
      ? state
      : undefined;
  }

  return {
    open({ principalId, projectId }) {
      const id = crypto.randomUUID();
      store.set(id, {
        principalId,
        projectId,
        generation: crypto.randomUUID(),
        expiresAt: now() + idleMs,
      });
      return id;
    },
    async orient(id, scope, policy, run) {
      const previous = current(id, scope);
      if (!previous) return;
      const generation = crypto.randomUUID();
      const pending = {
        principalId: previous.principalId,
        projectId: previous.projectId,
        generation,
        expiresAt: previous.expiresAt,
      };
      store.set(id, pending);
      const seen = await digest(policy);
      if (current(id, scope)?.generation !== generation) return;
      const result = await run();
      if (
        result.ok !== true ||
        result.complete !== true ||
        result.continuation != null
      )
        return;
      const grant = { digest: seen, until: now() + tokenMs };
      const signed = await crypto.subtle.sign(
        "HMAC",
        key,
        payload(id, { ...pending, grant }),
      );
      if (current(id, scope)?.generation !== generation || now() >= grant.until)
        return;
      store.set(id, { ...pending, grant, expiresAt: now() + idleMs });
      return hex(signed);
    },
    async check(id, scope, policy, op, token) {
      const denied = admit({ ...policy, oriented: false }, op);
      if (denied.allowed || denied.code !== "ORIENT_REQUIRED") return denied;
      const state = current(id, scope);
      if (!state?.grant || state.grant.digest !== (await digest(policy)))
        return denied;
      if (token !== undefined) {
        if (!/^[0-9a-f]{64}$/.test(token)) return denied;
        const signature = Uint8Array.from(token.match(/../g) ?? [], (pair) =>
          Number.parseInt(pair, 16),
        );
        if (
          !(await crypto.subtle.verify(
            "HMAC",
            key,
            signature,
            payload(id, state),
          ))
        )
          return denied;
      }
      if (
        current(id, scope)?.generation !== state.generation ||
        (token !== undefined && now() >= state.grant.until)
      )
        return denied;
      store.set(id, { ...state, expiresAt: now() + idleMs });
      return admit({ ...policy, oriented: true }, op);
    },
  };
}
