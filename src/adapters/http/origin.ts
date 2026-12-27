// The two cloud names a project may bind. They live apart from the transport so reading a
// binding does not load node:https.
import { ForgeFailure } from "../../contract/failure.ts";

const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The adapter's own INPUT_INVALID failure; index.ts marks it as its own for the request path. */
export const invalid = (message: string): ForgeFailure =>
  new ForgeFailure({ code: "INPUT_INVALID", message, retry: "never" });

/** An HTTPS origin and nothing else: no credentials, path, query or fragment, and already canonical. */
export function validateOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw invalid("origin must be an HTTPS origin such as https://host");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.origin !== origin ||
    url.hostname.endsWith(".")
  )
    throw invalid(
      "origin must be an HTTPS origin with no credentials, path, query or fragment",
    );
  return origin;
}

export function isPrivateOriginHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".ts.net") ||
    host.endsWith(".local")
  )
    return true;
  if (host.includes(":")) {
    if (host === "::1") return true;
    const first = Number.parseInt(host.split(":")[0] ?? "", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  const parts = host.split(".");
  if (parts.length === 1) return host !== "";
  if (parts.length === 4 && parts.every((part) => /^\d+$/.test(part))) {
    const [a = 0, b = 0] = parts.map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254)
    );
  }
  return false;
}

function parseStoredOrigin(origin: string): URL {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw invalid(
      "origin must be an HTTP or HTTPS origin such as https://host",
    );
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.origin !== origin ||
    url.hostname.endsWith(".")
  )
    throw invalid(
      "origin must be an HTTP or HTTPS origin with no credentials, path, query or fragment",
    );
  return url;
}

export function validateStoredOrigin(origin: string): string {
  const url = parseStoredOrigin(origin);
  if (url.protocol === "http:" && !isPrivateOriginHost(url.hostname))
    throw invalid(
      "origin must be an HTTPS origin, or a plain HTTP origin on a loopback, private, local or ts.net host",
    );
  return origin;
}

export function isTrailingDotStoredOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.origin !== origin ||
    !url.hostname.endsWith(".")
  )
    return false;
  const trimmed = new URL(origin);
  trimmed.hostname = url.hostname.slice(0, -1);
  if (trimmed.hostname === url.hostname || trimmed.hostname.endsWith("."))
    return false;
  try {
    return validateStoredOrigin(trimmed.origin) === trimmed.origin;
  } catch {
    return false;
  }
}

export function validateRemoteOrigin(origin: string, insecure = false): string {
  const url = parseStoredOrigin(origin);
  if (url.protocol === "https:" || insecure) return origin;
  if (isPrivateOriginHost(url.hostname)) return origin;
  throw invalid(
    "plain HTTP to a non-private host is refused; use HTTPS, a private or loopback address, or pass --insecure",
  );
}

/** The Worker's route grammar for a project name. */
export function validateProject(project: string): string {
  if (!PROJECT.test(project))
    throw invalid(
      "project must be 1 to 64 letters, digits, dots, hyphens or underscores, starting with a letter or digit",
    );
  return project;
}
