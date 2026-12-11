import { appReply as reply, SESSION_AGE } from "../../report-http.ts";
import { sha256 } from "../../tokens.ts";
import { isProjectName } from "../../project-name.ts";
import type {
  SessionCreate,
  SessionOperation,
} from "../../auth/report-session.ts";
import type { ClaimState } from "./redemption.ts";
import type { RedemptionNamespace as Namespace } from "./redemption.ts";

export const REPORT_PATH = "/__forge/report-session";
const KEY = "report-session";
const PROJECT_KEY = "report-session-project";

export async function record(
  ns: Namespace,
  id: string,
  op: SessionOperation | SessionCreate,
) {
  const create = typeof op === "object";
  const name = "forge-report-session:v1:" + (await sha256(id));
  const method = create ? "POST" : op;
  const url = "https://redemption.internal" + REPORT_PATH;
  const target = create
    ? url +
      "?until=" +
      op.until +
      "&project=" +
      encodeURIComponent(op.project)
    : url;
  const stub = ns.get(ns.idFromName(name));
  const response = await stub.fetch(new Request(target, { method }));
  const { status } = response;
  if (method !== "GET" || status !== 200) return { status };
  const text = await response.text();
  let until: unknown = Number(text);
  let project: unknown;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      until = (parsed as { until?: unknown }).until;
      project = (parsed as { project?: unknown }).project;
    }
  } catch {
    project = undefined;
  }
  if (!Number.isSafeInteger(until) || (until as number) <= 0)
    return { status: 401 };
  return project === undefined
    ? { status, until: until as number }
    : isProjectName(project)
      ? { status, until: until as number, project }
      : { status: 401 };
}

type Store = ClaimState["storage"];
type Clock = { now(): number };
export async function reportStore(req: Request, storage: Store, clock: Clock) {
  if (req.method === "DELETE") {
    await storage.deleteAll();
    return reply(204);
  }
  if (req.method === "GET") {
    const until = await storage.get<number>(KEY);
    if (until === undefined) return reply(401);
    if (clock.now() < until) {
      const project = await storage.get<string>(PROJECT_KEY);
      return reply(
        200,
        undefined,
        JSON.stringify(
          project === undefined ? { until } : { until, project },
        ),
      );
    }
    await storage.deleteAll();
    return reply(401);
  }
  if (req.method !== "POST") return reply(405, { Allow: "POST, GET, DELETE" });
  const params = new URL(req.url).searchParams;
  const until = Number(params.get("until"));
  const project = params.get("project");
  const left = until - clock.now();
  const inRange = left > 0 && left <= SESSION_AGE * 1000;
  if (!Number.isSafeInteger(until) || !inRange || !isProjectName(project))
    return reply(400);
  return storage.transaction(async (store) => {
    if ((await store.get(KEY)) !== undefined) return reply(409);
    await store.put(KEY, until);
    await store.put(PROJECT_KEY, project);
    await store.setAlarm(until);
    return reply(204);
  });
}
