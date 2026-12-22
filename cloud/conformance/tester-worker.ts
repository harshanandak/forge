import { createDefaultWorker } from "../src/adapters/workers-oauth/compose.ts";
import type { ClerkMcpPort, ClerkMcpVerification } from "../src/clerk-mcp.ts";
import {
  durableRedemption,
  type RedemptionNamespace,
} from "../src/adapters/workers-oauth/redemption.ts";
import { directoryClient } from "../src/auth/directory.ts";
import type { DeviceUpstream } from "../src/auth/device-browser.ts";
import { Project as BaseProject } from "../src/project.ts";
import { createOidcVerifier } from "../../src/assembly/oidc.ts";

export {
  CodeRedemption,
  Directory,
} from "../src/adapters/workers-oauth/compose.ts";

let signing: Promise<{ key: CryptoKey; jwks: string }> | undefined;
const keyPair = () =>
  (signing ??= (async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign"],
    );
    const { n, e } = await crypto.subtle.exportKey("jwk", pair.publicKey);
    return {
      key: pair.privateKey,
      jwks: JSON.stringify({
        keys: [{ kid: "conformance", kty: "RSA", alg: "RS256", n, e }],
      }),
    };
  })());

const b64 = (value: string | ArrayBuffer): string =>
  Buffer.from(
    new Uint8Array(
      typeof value === "string" ? new TextEncoder().encode(value) : value,
    ),
  ).toString("base64url");

const subjects = (owner: string): Readonly<Record<string, string>> => ({
  owner,
  tester: "user_ConformanceTester",
  second: "user_ConformanceSecond",
  stranger: "user_ConformanceStranger",
});

function multiUserClerk(env: unknown): DeviceUpstream {
  const vars = (env ?? {}) as Record<string, string>;
  const audience = String(vars.CLERK_CLIENT_ID);
  const issuer = String(vars.CLERK_ISSUER);
  const verifier = createOidcVerifier(
    {
      issuer,
      audience,
      algorithms: ["RS256"],
      jwksUrl: `${issuer}/.well-known/jwks.json`,
      cacheTtlMs: 300_000,
      refreshIntervalMs: 1_000,
      fetchTimeoutMs: 5_000,
    },
    { get: async () => (await keyPair()).jwks },
    { now: () => Date.now() },
  );
  const byCode = subjects(String(vars.FORGE_OWNER_SUBJECT));
  return {
    begin: (state) =>
      Promise.resolve(`${issuer}/authorize?s=${encodeURIComponent(state)}`),
    verify: async (request, now) => {
      const code = new URL(request.url).searchParams.get("code") ?? "";
      const sub = Object.hasOwn(byCode, code) ? byCode[code] : undefined;
      if (sub === undefined) return verifier.verify("refused", audience, now);
      const at = Math.floor(now / 1_000);
      const signed = `${b64(JSON.stringify({ alg: "RS256", kid: "conformance" }))}.${b64(
        JSON.stringify({
          iss: issuer,
          sub,
          aud: audience,
          iat: at - 2,
          auth_time: at - 2,
          exp: at + 3600,
        }),
      )}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        (await keyPair()).key,
        new TextEncoder().encode(signed),
      );
      return verifier.verify(`${signed}.${b64(signature)}`, audience, now);
    },
  };
}

export class Project extends BaseProject {
  constructor(
    ctx: ConstructorParameters<typeof BaseProject>[0],
    env?: unknown,
  ) {
    const vars = (env ?? {}) as Readonly<Record<string, unknown>>;
    const ns = vars.CODE_REDEMPTION as RedemptionNamespace | undefined;
    const directory = directoryClient(vars);
    super(ctx, env, {
      upstream: multiUserClerk(env),
      ...(typeof ns?.idFromName === "function" && typeof ns.get === "function"
        ? { redemption: durableRedemption(ns) }
        : {}),
      ...(directory === undefined ? {} : { directory }),
    });
  }
}

interface ConformanceMcpEntry {
  readonly subject: string;
  readonly agent?: string;
}

function conformanceMcpTokens(
  env: unknown,
): Readonly<Record<string, ConformanceMcpEntry>> {
  const vars = (env ?? {}) as Readonly<Record<string, unknown>>;
  const raw = vars.CONFORMANCE_MCP_TOKENS;
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return {};
    const table: Record<string, ConformanceMcpEntry> = {};
    for (const [token, entry] of Object.entries(parsed)) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as ConformanceMcpEntry).subject === "string"
      )
        table[token] = entry as ConformanceMcpEntry;
    }
    return table;
  } catch {
    return {};
  }
}

const conformanceMcp = (env: unknown): ClerkMcpPort | undefined => {
  const table = conformanceMcpTokens(env);
  if (Object.keys(table).length === 0) return undefined;
  return {
    verify: (request: Request): Promise<ClerkMcpVerification> => {
      const presented = /^Bearer (\S+)$/i.exec(
        request.headers.get("authorization") ?? "",
      )?.[1];
      const entry = presented === undefined ? undefined : table[presented];
      return Promise.resolve(
        entry === undefined
          ? { kind: "invalid_token" }
          : {
              kind: "verified",
              subject: entry.subject,
              agent: {
                id: entry.agent ?? "agt_two-agent-conformance",
              },
            },
      );
    },
  };
};

const worker = createDefaultWorker(conformanceMcp);

export default {
  fetch(
    request: Request,
    env: Parameters<typeof worker.fetch>[1],
  ): Response | Promise<Response> {
    if (new URL(request.url).pathname === "/fixture/ready")
      return new Response("ready");
    return worker.fetch(request, env);
  },
};
