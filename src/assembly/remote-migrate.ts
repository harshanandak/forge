import { ForgeFailure } from "../contract/failure.ts";
import { canonicalJson } from "../core/config/pointer.ts";
import { PROJECT_ID_PATTERN } from "./project-manifest.ts";

export interface MigrationEndpoint {
  readonly origin: string;
  readonly project: string;
  readonly adminToken: string;
}
export interface RemoteMigrationInput {
  readonly checkout: {
    readonly identity: string;
    readonly origin: string;
    readonly project: string;
  };
  readonly source: MigrationEndpoint;
  readonly target: MigrationEndpoint;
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

type ObjectValue = Record<string, unknown>;
type Archive = {
  readonly manifest: ObjectValue;
  readonly pin: string;
  readonly pages: readonly { readonly id: string; readonly body: string }[];
};
const EXPORT_TIMEOUT_MS = 180_000;
const EXPORT_POLL_MS = 1_000;
const failure = (
  code: string,
  message: string,
  repair?: string,
): ForgeFailure =>
  new ForgeFailure({
    code,
    message,
    retry: "never",
    ...(repair === undefined ? {} : { repair }),
  });
const conflict = (message: string, repair?: string): ForgeFailure =>
  failure("INPUT_CONFLICT", message, repair);
const unavailable = (message: string): ForgeFailure =>
  failure("UNAVAILABLE", message);
const object = (value: unknown): ObjectValue | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
const envelopeOf = (body: unknown): ObjectValue => {
  const root = object(body);
  if (root === undefined)
    throw unavailable("The migration host returned no JSON object");
  const error = object(root.error);
  if (error !== undefined)
    throw failure(
      text(error.code) ?? "UNAVAILABLE",
      text(error.message) ?? "The migration host refused the request",
    );
  if (root.ok === false)
    throw unavailable("The migration host refused the request");
  return root;
};
const valueOf = (body: unknown): ObjectValue => {
  const value = object(envelopeOf(body).value);
  if (value === undefined)
    throw unavailable("The migration host returned an invalid result");
  return value;
};

async function request(
  endpoint: MigrationEndpoint,
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
  route: string,
  method: string,
  body?: string,
  manifestDigest?: string,
): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${endpoint.adminToken}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (manifestDigest !== undefined)
    headers["x-forge-manifest-digest"] = manifestDigest;
  const response = await fetcher(
    `${endpoint.origin}/p/${endpoint.project}/${route}`,
    {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "manual",
      ...(signal === undefined ? {} : { signal }),
    },
  ).catch(() => undefined);
  if (response === undefined)
    throw unavailable("The migration host could not be reached");
  if (response.status >= 300 && response.status < 400)
    throw conflict(
      "The migration host redirected a bearer-authenticated request",
    );
  const json: unknown = await response.json().catch(() => undefined);
  if (json === undefined)
    throw unavailable("The migration host returned no JSON response");
  if (!response.ok) envelopeOf(json);
  return json;
}

function archiveOf(body: unknown, identity: string): Archive {
  const value = valueOf(body);
  const manifest = object(value.manifest);
  const pin = value.pin;
  const pages = value.pages;
  const pageShape = (page: unknown) => {
    const item = object(page);
    return (
      item !== undefined &&
      typeof item.id === "string" &&
      item.id !== "" &&
      typeof item.body === "string"
    );
  };
  if (
    manifest === undefined ||
    !digest(pin) ||
    manifest.format !== "forge-portable/6" ||
    manifest.projectIdentity !== identity ||
    manifest.envelopeDigest !== pin ||
    !Array.isArray(pages) ||
    !pages.every(pageShape)
  )
    throw conflict(
      "The source export did not match this checkout's project identity",
    );
  return {
    manifest,
    pin,
    pages: pages.map((page) => {
      const item = object(page)!;
      return { id: item.id as string, body: item.body as string };
    }),
  };
}

const sleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const checkpointPending = (error: unknown): boolean =>
  error instanceof ForgeFailure &&
  error.error.code === "INPUT_CONFLICT" &&
  error.error.message.startsWith(
    "Cloud v3 export requires a completed checkpoint",
  );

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

function heldFailure(error: unknown, source: MigrationEndpoint): unknown {
  if (!(error instanceof ForgeFailure)) return error;
  const release = `The source project is held for migration. Release it only when migration will not be rerun: POST ${source.origin}/p/${source.project}/hold with body {"action":"release"} using the source admin token.`;
  return new ForgeFailure({
    ...error.error,
    repair:
      error.error.repair === undefined
        ? release
        : `${error.error.repair} ${release}`,
  });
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
  let sourceHeld = false;
  try {
    let existingPin: string | undefined;
    try {
      const prior = valueOf(await call(input.target, "restore/verify", "GET"));
      if (digest(prior.envelopeDigest)) existingPin = prior.envelopeDigest;
    } catch (error) {
      if (
        error instanceof ForgeFailure &&
        error.error.code === "INPUT_CONFLICT"
      )
        throw conflict("The target project is not empty");
      if (
        !(error instanceof ForgeFailure) ||
        error.error.code !== "UNAVAILABLE"
      )
        throw error;
    }
    const held = valueOf(
      await call(
        input.source,
        "hold",
        "POST",
        JSON.stringify({ action: "hold" }),
      ),
    );
    if (held.held !== true)
      throw unavailable("The source project was not held");
    sourceHeld = true;
    const archive = await exportWhenReady(input, fetcher);
    if (existingPin !== undefined && existingPin !== archive.pin)
      throw conflict(
        "The target holds an unfinished restore of a different export",
      );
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
    const lifecycleBody = JSON.stringify({ activationDigest });
    for (const [route, state] of [
      ["restore/promote", "promoted"],
      ["restore/resume", "resumed"],
    ] as const) {
      const lifecycle = valueOf(
        await call(input.target, route, "POST", lifecycleBody),
      );
      if (lifecycle.state !== state)
        throw unavailable(`The target restore was not ${state}`);
    }
    return {
      status: "migrated",
      projectIdentity: identity,
      sourceProject: input.source.project,
      targetProject: input.target.project,
      envelopeDigest: archive.pin,
      activationDigest,
      pages: archive.pages.length,
    };
  } catch (error) {
    throw sourceHeld ? heldFailure(error, input.source) : error;
  }
}
