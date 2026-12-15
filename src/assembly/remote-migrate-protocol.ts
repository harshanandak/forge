import { ForgeFailure } from "../contract/failure.ts";

export interface MigrationEndpoint {
  readonly origin: string;
  readonly project: string;
  readonly adminToken: string;
}

export type ObjectValue = Record<string, unknown>;
export type Archive = {
  readonly manifest: ObjectValue;
  readonly pin: string;
  readonly pages: readonly { readonly id: string; readonly body: string }[];
};

export const failure = (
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
export const conflict = (message: string, repair?: string): ForgeFailure =>
  failure("INPUT_CONFLICT", message, repair);
export const unavailable = (message: string): ForgeFailure =>
  failure("UNAVAILABLE", message);
export const object = (value: unknown): ObjectValue | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as ObjectValue)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
export const digest = (value: unknown): value is string =>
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

export const valueOf = (body: unknown): ObjectValue => {
  const value = object(envelopeOf(body).value);
  if (value === undefined)
    throw unavailable("The migration host returned an invalid result");
  return value;
};

export async function request(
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
  if (!response.ok) {
    envelopeOf(json);
    throw unavailable("The migration host refused the request");
  }
  return json;
}

export function archiveOf(body: unknown, identity: string): Archive {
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
