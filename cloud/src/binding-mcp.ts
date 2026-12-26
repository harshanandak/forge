type Grant = { owner: string; until: number; current: () => Promise<boolean> };
const grants = new WeakMap<object, Map<string, Grant>>();
export const refusal = () =>
  Response.json(
    { error: "Sign in again with forge auth login." },
    {
      status: 403,
      headers: { "X-Forge-Sign-In": "required", "Cache-Control": "no-store" },
    },
  );
export function grantMcp(
  project: object,
  owner: string,
  current: () => Promise<boolean>,
) {
  const pending = grants.get(project) ?? new Map<string, Grant>();
  grants.set(project, pending);
  const first = pending.keys().next();
  if (!first.done && pending.size >= 256) pending.delete(first.value);
  const id = crypto.randomUUID();
  pending.set(id, { owner, until: Date.now() + 15000, current });
  return Response.json({ id }, { headers: { "Cache-Control": "no-store" } });
}
export async function checkMcp(project: object, request: Request) {
  const grant = grants
    .get(project)
    ?.get(request.headers.get("X-Forge-Rpc") ?? "");
  if (
    !grant ||
    grant.owner !== request.headers.get("X-Forge-Owner") ||
    grant.until <= Date.now() ||
    !(await grant.current())
  )
    return refusal();
  return undefined;
}
