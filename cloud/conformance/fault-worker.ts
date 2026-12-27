// Test-only entry for the conformance run (wrangler.test.jsonc). It wraps the shipped Project so a
// request carrying `x-cloud-fault: receipt-insert` fails its receipt insert: the raw routes' row in
// domain_cloud_requests and typed receipts in domain_cloud_command_receipts. The shipped Worker
// (src/worker.ts, wrangler.example.jsonc) imports nothing from this file, so a deploy cannot carry the switch.
//
// It also holds a faulted request inside the wrapper so a test can force two requests to overlap:
//   x-cloud-hold: <key>   the request pauses, already inside its own fault context, until a request
//                         with `x-cloud-after: <key>` has entered the wrapper.
//   x-cloud-after: <key>  the request waits until the held request is paused, then lets it resume
//                         and runs on while the held request finishes.
// A wait that is never met ends in a 504 BARRIER_TIMEOUT reply, which fails the test by name.
//
// Device login journeys (forge-1230) also use three more test-only switches:
//   x-cloud-fault: login-write   any write to the login row fails, so a request that answers with its
//                                normal refusal proves it never reached one
//   x-cloud-ip: <address>        the request's CF-Connecting-IP ("none" removes it, "empty" blanks it)
//   x-cloud-converge: <key>:<n>  the request pauses until n requests with the same key have arrived
// The Clerk upstream here is a test double: the code "owner" is the configured owner, anything else is refused.
import { AsyncLocalStorage } from "node:async_hooks";
import { Project as Shipped, domain } from "../src/project.ts";
import { Project as Deployed } from "../src/adapters/workers-oauth/compose.ts";
import {
  deviceCallbackProject,
  type DeviceUpstream,
} from "../src/auth/device-browser.ts";
import type { DurableSocket, DurableState } from "../src/store.ts";
import { createOidcVerifier } from "../../src/assembly/oidc.ts";
import { recordWrite, type StatementProfile } from "./write-profile.ts";
import { populateCost, COST_CLOCK } from "./cost-fixture.ts";
import { StateOwner } from "../../src/core/state/index.ts";
import { durableStore, writableStore } from "../src/store.ts";
import { createWorker } from "../src/worker.ts";
import { PROJECT_NAME, isProjectName } from "../src/project-name.ts";
import { sealOf } from "../src/v3-seal.ts";
import { parseV3Projects } from "../src/v3-selector.ts";
import { writeV3CostSeed } from "./v3-cost-seed.ts";

const worker = createWorker();
export { Directory } from "../src/adapters/workers-oauth/compose.ts";
const raw = new RegExp(
  `^/p/${PROJECT_NAME}/(claim|renew|release|holder|nowhere)$`,
);
const selector = "x-conformance-project";
const v3Selector = "x-conformance-v3";
const v3Selected = "1";

function envForObject(env: unknown, id: unknown): unknown {
  const vars = (env ?? {}) as Record<string, unknown>;
  const parsed = parseV3Projects(vars.FORGE_V3_PROJECTS);
  if (parsed.reason !== undefined || parsed.names.length === 0) return env;
  const objectId = (
    id as { toString?: () => string } | undefined
  )?.toString?.();
  if (objectId === undefined) return { ...vars, FORGE_V3_PROJECTS: "" };
  const projects = vars.PROJECTS as
    { idFromName?(name: string): unknown } | undefined;
  const selected = parsed.names.some(
    (name) => projects?.idFromName?.(name)?.toString() === objectId,
  );
  return selected ? env : { ...vars, FORGE_V3_PROJECTS: "" };
}

export default {
  fetch(request: Request, env: Parameters<typeof worker.fetch>[1]) {
    const headerProject = request.headers.get(selector);
    const pathname = new URL(request.url).pathname;
    const segment = pathname.split("/")[2];
    const deviceCallback =
      pathname === "/callback" &&
      new URL(request.url).searchParams
        .getAll("state")
        .some((state) => state.startsWith("forge-device."));
    const callbackProject = deviceCallback
      ? (deviceCallbackProject(request) ??
        (isProjectName(env.FORGE_CLOUD_PROJECT)
          ? env.FORGE_CLOUD_PROJECT
          : null))
      : null;
    const project =
      headerProject ??
      (segment !== undefined && isProjectName(segment) ? segment : null) ??
      callbackProject;
    if (project === null) return worker.fetch(request, env);
    if (headerProject !== null && !isProjectName(headerProject))
      return new Response(null, { status: 400 });
    const headers = new Headers(request.headers);
    if (headerProject !== null && headers.get(v3Selector) === v3Selected)
      return env.PROJECTS.get(env.PROJECTS.idFromName(project)).fetch(
        new Request(request, { headers }),
      );
    headers.delete(selector);
    const listed = parseV3Projects(env.FORGE_V3_PROJECTS).names.includes(
      project,
    );
    const selected =
      headerProject !== null && raw.test(pathname)
        ? {
            ...env,
            FORGE_CLOUD_PROJECT: project,
            ...(listed ? {} : { FORGE_V3_PROJECTS: "" }),
          }
        : listed
          ? env
          : { ...env, FORGE_V3_PROJECTS: "" };
    return worker.fetch(new Request(request, { headers }), selected);
  },
};

const RECEIPT_INSERT =
  /^\s*INSERT INTO domain_cloud_(?:requests|command_receipts)\b/i;
const LOGIN_WRITE = /^\s*(INSERT|UPDATE|DELETE)\b[^;]*\bdomain_cloud_login\b/i;
// A typed command receipt is a state record in namespace forge/cloud keyed request:<requestId>, so the fault
// matches the state owner's insert on its bound namespace and key, never on caller text.
const RECORD_INSERT = /^\s*INSERT INTO state_records\b/i;
const isReceiptInsert = (
  statement: string,
  bindings: readonly unknown[],
): boolean =>
  RECEIPT_INSERT.test(statement) ||
  (RECORD_INSERT.test(statement) &&
    bindings[0] === "forge/cloud" &&
    typeof bindings[1] === "string" &&
    bindings[1].startsWith("request:"));

// Each request runs inside its own context, so the fault decision follows that request through every
// await. Requests that overlap in one Durable Object cannot see each other's decision.
interface Fault {
  readonly receiptInsert: boolean;
  readonly loginWrite: boolean;
  readonly limit: string | undefined;
  readonly kvFault: boolean;
  readonly insert: boolean;
  sql: number;
  kv: number;
  reads: number;
  kvGets: number;
  r2Gets: number;
  r2Puts: number;
  readonly portableMissing: boolean;
  readonly portableTamper: boolean;
  readonly profile: Map<string, StatementProfile> | undefined;
}
const current = new AsyncLocalStorage<Fault>();

const WAIT_LIMIT_MS = 10_000;

interface Gate {
  readonly promise: Promise<void>;
  readonly open: () => void;
}
function gate(): Gate {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
// True when the gate opened, false when the limit passed first.
export async function opens(wait: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), WAIT_LIMIT_MS);
  });
  try {
    return await Promise.race([wait.then(() => true), limit]);
  } finally {
    clearTimeout(timer);
  }
}
const barrierTimeout = (what: string): Response =>
  Response.json(
    { ok: false, error: { code: "BARRIER_TIMEOUT", message: what } },
    { status: 504 },
  );

interface Pair {
  readonly held: Gate;
  readonly entered: Gate;
}

const MAX_CLAIM_MS = 660_000;
const redeemed = new Map<string, number>();
const redemption = {
  claimOnce: (hash: string, until: number): Promise<boolean> => {
    const now = Date.now();
    if (!Number.isFinite(until) || until <= now || until > now + MAX_CLAIM_MS)
      return Promise.resolve(false);
    if ((redeemed.get(hash) ?? 0) > now) return Promise.resolve(false);
    redeemed.set(hash, until);
    return Promise.resolve(true);
  },
};
// The key that signs the test owner's ID token is made on first use, since workerd refuses key generation
// at module load. The shipped OIDC verifier checks the token against it, so no test file is imported.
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

/** The Clerk double: the code "owner" returns the owner's signed ID token; any other code is refused. */
export function clerk(env: unknown, identityTtl = 3600): DeviceUpstream {
  const vars = (env ?? {}) as Record<string, string>;
  const audience = String(vars.CLERK_CLIENT_ID);
  const verifier = createOidcVerifier(
    {
      issuer: String(vars.CLERK_ISSUER),
      audience,
      algorithms: ["RS256"],
      jwksUrl: `${vars.CLERK_ISSUER}/.well-known/jwks.json`,
      cacheTtlMs: 300_000,
      refreshIntervalMs: 1_000,
      fetchTimeoutMs: 5_000,
    },
    { get: async () => (await keyPair()).jwks },
    { now: () => Date.now() },
  );
  return {
    begin: (state) =>
      Promise.resolve(
        `https://clerk.test/authorize?s=${encodeURIComponent(state)}`,
      ),
    verify: async (request, now) => {
      if (new URL(request.url).searchParams.get("code") !== "owner")
        return verifier.verify("refused", audience, now);
      const at = Math.floor(now / 1_000);
      const signed = `${b64(JSON.stringify({ alg: "RS256", kid: "conformance" }))}.${b64(
        JSON.stringify({
          iss: vars.CLERK_ISSUER,
          sub: vars.FORGE_OWNER_SUBJECT,
          aud: audience,
          iat: at - 2,
          auth_time: at - 2,
          exp: at + identityTtl,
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

function countedPortableEnv(
  env: unknown,
  boot: { r2Gets: number; r2Puts: number },
): unknown {
  const vars = (env ?? {}) as Record<string, unknown>;
  const bucket = vars.FORGE_V3_PORTABLE_R2 as
    | {
        put(key: string, bytes: Uint8Array): Promise<unknown>;
        get(key: string): Promise<unknown>;
      }
    | null
    | undefined;
  if (
    bucket === undefined ||
    bucket === null ||
    typeof bucket.put !== "function" ||
    typeof bucket.get !== "function"
  )
    return env;
  return {
    ...vars,
    FORGE_V3_PORTABLE_R2: {
      async put(key: string, bytes: Uint8Array) {
        (current.getStore() ?? boot).r2Puts++;
        return bucket.put(key, bytes);
      },
      async get(key: string) {
        const fault = current.getStore();
        (fault ?? boot).r2Gets++;
        if (fault?.portableMissing === true) return null;
        const object = (await bucket.get(key)) as {
          arrayBuffer(): Promise<ArrayBuffer>;
        } | null;
        if (object === null || fault?.portableTamper !== true) return object;
        const bytes = new Uint8Array(await object.arrayBuffer());
        bytes[0] = bytes[0] === 123 ? 125 : 123;
        return { arrayBuffer: () => Promise.resolve(bytes.buffer) };
      },
    },
  };
}

export class Project extends Shipped {
  readonly #boot: {
    sql: number;
    kv: number;
    reads: number;
    kvGets: number;
    r2Gets: number;
    r2Puts: number;
  };
  readonly #seed: (records: number) => void;
  readonly #cold: () => Shipped;
  readonly #wrapped: DurableState;
  readonly #outerEnv: unknown;
  readonly #browser: ConstructorParameters<typeof Shipped>[2];
  readonly #v3 = new Map<string | undefined, Shipped>();
  readonly #pairs = new Map<string, Pair>();
  readonly #converging = new Map<string, { seen: number; gate: Gate }>();

  constructor(ctx: DurableState, env?: unknown) {
    const boot = { sql: 0, kv: 0, reads: 0, kvGets: 0, r2Gets: 0, r2Puts: 0 };
    env = countedPortableEnv(env, boot);
    const derived = envForObject(env, ctx.id);
    const inject = (kv = false, statement = "") => {
      const fault = current.getStore();
      if (
        fault?.limit &&
        fault.kvFault === kv &&
        (!fault.insert ||
          /^INSERT INTO state_(?:records|events)\b/i.test(statement))
      )
        throw new Error(fault.limit);
    };
    const runtime = ctx as DurableState & {
      acceptWebSocket?: (
        socket: DurableSocket,
        tags: readonly string[],
      ) => void;
      getWebSockets?: (tag?: string) => readonly DurableSocket[];
      setWebSocketAutoResponse?: (pair: unknown) => void;
    };
    const state: DurableState = {
      ...(ctx.id === undefined ? {} : { id: ctx.id }),
      sockets: {
        accept(socket, tags) {
          runtime.acceptWebSocket?.(socket, tags);
        },
        open: (tag) => runtime.getWebSockets?.(tag) ?? [],
        autoResponse(request, response) {
          const Pair = (
            globalThis as {
              WebSocketRequestResponsePair?: new (
                request: string,
                response: string,
              ) => unknown;
            }
          ).WebSocketRequestResponsePair;
          if (Pair !== undefined)
            runtime.setWebSocketAutoResponse?.(new Pair(request, response));
        },
      },
      storage: {
        sql: {
          exec: (statement, ...bindings) => {
            inject(false, statement);
            if (
              current.getStore()?.receiptInsert === true &&
              isReceiptInsert(statement, bindings)
            )
              throw new Error("Injected receipt insert failure");
            if (
              current.getStore()?.loginWrite === true &&
              LOGIN_WRITE.test(statement)
            )
              throw new Error("Injected login write failure");
            const cursor = ctx.storage.sql.exec(statement, ...bindings);
            const rows = cursor.toArray();
            const written = (cursor as { rowsWritten?: number }).rowsWritten;
            const read = (cursor as { rowsRead?: number }).rowsRead;
            if (!Number.isSafeInteger(written) || written! < 0)
              throw new Error("Missing SQL rowsWritten measurement");
            if (!Number.isSafeInteger(read) || read! < 0)
              throw new Error("Missing SQL rowsRead measurement");
            (current.getStore() ?? boot).sql += written!;
            (current.getStore() ?? boot).reads += read!;
            recordWrite(
              current.getStore()?.profile,
              statement,
              bindings,
              written!,
              read!,
            );
            return { toArray: () => rows };
          },
        },
        kv: {
          put(key, value) {
            inject(true);
            ctx.storage.kv.put(key, value);
            (current.getStore() ?? boot).kv++;
          },
        },
        transactionSync: (body) => ctx.storage.transactionSync(body),
        get: (key) => {
          inject(true);
          (current.getStore() ?? boot).kvGets++;
          return ctx.storage.get(key);
        },
        put: async (key, value) => {
          inject(true);
          await ctx.storage.put(key, value);
          (current.getStore() ?? boot).kv++;
        },
        delete: async (key) => {
          inject(true);
          const deleted = await ctx.storage.delete(key);
          if (deleted) (current.getStore() ?? boot).kv++;
          return deleted;
        },
        setAlarm: (time) => ctx.storage.setAlarm?.(time) ?? Promise.resolve(),
        getAlarm: () => ctx.storage.getAlarm?.() ?? Promise.resolve(null),
      },
    };
    const browser = { upstream: clerk(env), redemption };
    super(state, derived, browser);
    this.#cold = () => new Deployed(state, derived);
    this.#wrapped = state;
    this.#outerEnv = env;
    this.#browser = browser;
    this.#boot = boot;
    this.#seed = (records) => {
      const owner = new StateOwner(durableStore(state.storage), {
        now: () => COST_CLOCK,
      });
      owner.initialize([domain]);
      if (owner.count("forge/work", "issue:") !== 0)
        throw new Error("Command cost fixture target is not empty");
      populateCost(owner, records, true);
      if (owner.count("forge/work", "issue:") !== records)
        throw new Error("Command cost fixture row count differs");
    };
  }

  #pair(key: string): Pair {
    let pair = this.#pairs.get(key);
    if (pair === undefined) {
      pair = { held: gate(), entered: gate() };
      this.#pairs.set(key, pair);
    }
    return pair;
  }

  // Runs inside the request's fault context. Returns a reply only when a wait was never met.
  async #rendezvous(request: Request): Promise<Response | undefined> {
    const hold = request.headers.get("x-cloud-hold");
    const after = request.headers.get("x-cloud-after");
    if (hold !== null) {
      const pair = this.#pair(hold);
      pair.held.open();
      if (!(await opens(pair.entered.promise)))
        return barrierTimeout(`no request entered while "${hold}" was held`);
    } else if (after !== null) {
      const pair = this.#pair(after);
      if (!(await opens(pair.held.promise)))
        return barrierTimeout(`no request was held for "${after}"`);
      pair.entered.open();
    }
    return undefined;
  }

  // Pauses until n requests with this key are inside the wrapper, then lets them all run.
  async #converge(request: Request): Promise<Response | undefined> {
    const [key = "", count = "0"] = (
      request.headers.get("x-cloud-converge") ?? ""
    ).split(":");
    if (key === "") return undefined;
    const entry = this.#converging.get(key) ?? { seen: 0, gate: gate() };
    this.#converging.set(key, entry);
    if (++entry.seen >= Number(count)) entry.gate.open();
    return (await opens(entry.gate.promise))
      ? undefined
      : barrierTimeout(`fewer than ${count} requests reached "${key}"`);
  }

  #v3Project(name?: string): Shipped {
    const sibling: DurableState = { ...this.#wrapped, testV3: true };
    const vars = (this.#outerEnv ?? {}) as Record<string, unknown>;
    const projects = vars.PROJECTS as
      { idFromName?(name: string): unknown } | undefined;
    const objectId = this.#wrapped.id?.toString();
    const selector = vars.FORGE_V3_PROJECTS;
    const costRun =
      typeof selector === "string" && selector.startsWith("ci-v3-cost-");
    const env =
      objectId === undefined || !costRun
        ? this.#outerEnv
        : {
            ...vars,
            ...(name === undefined ? {} : { FORGE_CLOUD_PROJECT: name }),
            FORGE_V3_PROJECTS:
              name === undefined || name === "ci-v3-cost"
                ? "ci-v3-cost"
                : `ci-v3-cost,${name}`,
            PROJECTS: {
              idFromName: (name: string) =>
                name === "ci-v3-cost"
                  ? { toString: () => objectId }
                  : projects?.idFromName?.(name),
            },
          };
    const cached = this.#v3.get(name);
    if (cached !== undefined) return cached;
    const created = new Shipped(sibling, env, this.#browser);
    this.#v3.set(name, created);
    return created;
  }

  async #seedV3Cost(request: Request): Promise<Response> {
    if (request.method !== "POST")
      return Response.json({ ok: false }, { status: 405 });
    if (this.#v3.size !== 0)
      return Response.json({ ok: false }, { status: 409 });
    const body = (await request.json()) as { size?: unknown };
    if (body.size !== 1000 && body.size !== 8000)
      return Response.json({ ok: false }, { status: 400 });
    const url = new URL(request.url);
    const setup = new Shipped(
      { ...this.#wrapped, testV3: true },
      this.#outerEnv,
      this.#browser,
    );
    const provision = await setup.fetch(
      new Request(
        url.origin + url.pathname.replace(/\/test-v3\/seed$/, "/test-v3"),
        {
          method: "POST",
          body: "{}",
        },
      ),
    );
    if (provision.status !== 200) return provision;
    const value = writeV3CostSeed(
      writableStore(this.#wrapped.storage),
      sealOf(
        this.#outerEnv as Readonly<Record<string, unknown>>,
        this.#wrapped.id,
      ),
      body.size,
    );
    return Response.json({ ok: true, value });
  }

  override webSocketMessage(socket: DurableSocket, message: unknown): void {
    super.webSocketMessage(socket, message);
  }

  override webSocketClose(socket: DurableSocket): void {
    super.webSocketClose(socket);
  }

  override webSocketError(socket: DurableSocket): void {
    super.webSocketError(socket);
  }

  override fetch(request: Request): Promise<Response> {
    const kind = request.headers.get("x-cloud-fault");
    const fault: Fault = {
      receiptInsert: kind === "receipt-insert",
      loginWrite: kind === "login-write",
      limit:
        kind === "quota" || kind === "quota-kv" || kind === "quota-insert"
          ? "Exceeded allowed rows written in Durable Objects free tier."
          : kind === "read-quota"
            ? "Exceeded allowed rows read in Durable Objects free tier."
            : kind === "storage-full" || kind === "full-insert"
              ? "database or disk is full: SQLITE_FULL"
              : undefined,
      kvFault: kind === "quota-kv",
      insert: kind === "quota-insert" || kind === "full-insert",
      sql: this.#boot.sql,
      kv: this.#boot.kv,
      reads: this.#boot.reads,
      kvGets: this.#boot.kvGets,
      r2Gets: this.#boot.r2Gets,
      r2Puts: this.#boot.r2Puts,
      portableMissing: kind === "portable-missing",
      portableTamper: kind === "portable-tamper",
      profile: request.headers.has("x-cloud-write-profile")
        ? new Map()
        : undefined,
    };
    this.#boot.sql = this.#boot.kv = 0;
    this.#boot.reads = this.#boot.kvGets = 0;
    this.#boot.r2Gets = this.#boot.r2Puts = 0;
    const ip = request.headers.get("x-cloud-ip");
    if (ip !== null) {
      const headers = new Headers(request.headers);
      headers.delete("CF-Connecting-IP");
      if (ip !== "none")
        headers.set("CF-Connecting-IP", ip === "empty" ? "" : ip);
      request = new Request(request, { headers });
    }
    return current.run(fault, async () => {
      const seed = request.headers.get("x-cloud-command-seed");
      if (seed !== null) {
        if (
          !/^(1000|8000)$/.test(seed) ||
          request.method !== "POST" ||
          !new URL(request.url).pathname.endsWith("/devices")
        )
          throw new Error("Invalid command cost setup request");
        this.#seed(Number(seed));
      }
      const unmet =
        (await this.#rendezvous(request)) ?? (await this.#converge(request));
      const v3 = request.headers.get(v3Selector);
      const conformanceProject = request.headers.get(selector);
      if (v3 !== null) {
        const headers = new Headers(request.headers);
        headers.delete(v3Selector);
        headers.delete(selector);
        request = new Request(request, { headers });
      }
      const seeded =
        v3 === v3Selected &&
        new URL(request.url).pathname.endsWith("/test-v3/seed")
          ? await this.#seedV3Cost(request)
          : undefined;
      const target =
        v3 === v3Selected
          ? this.#v3Project(
              conformanceProject !== null && isProjectName(conformanceProject)
                ? conformanceProject
                : new URL(request.url).pathname.split("/")[2],
            )
          : undefined;
      const response =
        unmet ??
        seeded ??
        (await (request.headers.has("x-cloud-cold")
          ? this.#cold().fetch(request)
          : target === undefined
            ? super.fetch(request)
            : target.fetch(request)));
      if (response.status === 101) return response;
      if (kind === "drop-reply") {
        await response.text().catch(() => undefined);
        return new Response(null, { status: 500 });
      }
      const headers = new Headers(response.headers);
      headers.set("x-cloud-sql-writes", String(fault.sql));
      headers.set("x-cloud-kv-writes", String(fault.kv));
      headers.set("x-cloud-sql-reads", String(fault.reads));
      headers.set("x-cloud-kv-gets", String(fault.kvGets));
      headers.set("x-cloud-r2-gets", String(fault.r2Gets));
      headers.set("x-cloud-r2-puts", String(fault.r2Puts));
      if (fault.profile)
        return Response.json(
          {
            response: await response.json(),
            profile: [...fault.profile.values()],
          },
          { status: response.status, headers },
        );
      return new Response(response.body, { status: response.status, headers });
    });
  }
}
