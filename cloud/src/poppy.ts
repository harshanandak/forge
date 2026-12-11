export type PoppyEnv = Readonly<Record<string, unknown>>;

export const POPPY_PATH = "/.well-known/poppy.json";
export const POPPY_BROWSER_SESSION_ENDPOINT = "POPPY_BROWSER_SESSION_ENDPOINT";

const POPPY_CACHE = "public, max-age=300, must-revalidate";

export function isPoppyBrowserSessionEndpoint(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value.startsWith("https://") ||
    /[\s\\?#]/.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.href === value &&
      url.hostname !== "" &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

export function poppyBrowserSessionEndpoint(env: PoppyEnv): string | undefined {
  const value = env[POPPY_BROWSER_SESSION_ENDPOINT];
  return isPoppyBrowserSessionEndpoint(value) ? value : undefined;
}

export function poppyRoute(
  request: Request,
  env: PoppyEnv,
): Response | undefined {
  const url = new URL(request.url);
  if (url.pathname !== POPPY_PATH) return undefined;
  void request.body?.cancel().catch(() => undefined);
  const endpoint = poppyBrowserSessionEndpoint(env);
  if (endpoint === undefined)
    return Response.json({ error: "not_found" }, { status: 404 });
  if (request.method !== "GET" && request.method !== "HEAD")
    return Response.json(
      { error: "method_not_allowed" },
      { status: 405, headers: { Allow: "GET, HEAD" } },
    );
  const body = JSON.stringify({
    protocol_version: "1.0",
    organization: { name: "Forge", domain: url.hostname },
    web: { browser_session_endpoint: endpoint },
  });
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": POPPY_CACHE,
    },
  });
}
