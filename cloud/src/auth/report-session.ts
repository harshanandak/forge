import type { DeviceBrowserOptions } from "./device-browser.ts";
import { isProjectName } from "../project-name.ts";
import { writeAgentAudit } from "../agent-audit.ts";
import { appReply, SESSION_AGE } from "../report-http.ts";
import { appAsset, appPage, validIssue } from "../report-app.ts";
import { same, sha256 } from "../tokens.ts";
import { ownerPolicy } from "./compose.ts";
import { importLoginKey, type LoginEnv } from "./project-login.ts";
import { isAdmitted } from "../v3-selector.ts";

const ACTIVE = "__Host-forge_report";
const PENDING = "__Host-forge_report_login";
const APP = "/app/";
const LOGIN_AGE = 600;
const random = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const cookie = (name: string, value: string, age: number) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;

export type SessionOperation = "GET" | "DELETE";
export type SessionCreate = Readonly<{ until: number; project: string }>;
type Backend = Required<
  Pick<DeviceBrowserOptions, "upstream" | "redemption">
> & {
  issuer: string;
  owner: string;
  clientId: string;
  now: () => number;
  session: (
    id: string,
    op: SessionOperation | SessionCreate,
  ) => Promise<{ status: number; until?: number; project?: string }>;
  fetchReport: (
    project: string,
    issue: string,
    until: number,
  ) => Promise<Response>;
};
type Configure = () => Backend;
export async function report(req: Request, env: LoginEnv, setup: Configure) {
  const url = new URL(req.url);
  const path = url.pathname;
  const start = path === "/app/sign-in",
    logout = path === "/app/logout";
  if (path === "/callback") {
    const states = url.searchParams.getAll("state");
    const family = (state: string) =>
      /^forge-(device|lane|report)\./.exec(state)?.[1] ??
      (state.includes(".") ? "unsupported" : "oauth");
    const families = new Set(states.map(family));
    families.delete("unsupported");
    const report = families.has("report");
    if (families.size > 1 || (report && states.length !== 1))
      return appReply(400);
    if (!report) return;
  } else if (!start && !logout && path !== APP) {
    return /^\/app(?:\/|$)/.test(path)
      ? (appAsset(path, req.method) ?? appReply(404))
      : undefined;
  }
  const method = logout ? "POST" : "GET";
  if (req.method !== method) return appReply(405, { Allow: method });
  if (logout && req.headers.get("Origin") !== url.origin) return appReply(403);

  const { FORGE_CLOUD_PROJECT: bootstrap, DEVICE_LOGIN_HMAC_KEY: secret } = env;
  if (!isProjectName(bootstrap) || typeof secret !== "string")
    return appReply(503);
  const {
    issuer,
    owner,
    clientId,
    now,
    upstream,
    redemption,
    session,
    fetchReport,
  } = setup();
  const key = await importLoginKey(secret);
  const binding = [url.origin, bootstrap, issuer, clientId, owner];
  const mac = async (name: string, data: string) => {
    const input = Buffer.from(JSON.stringify([binding, name, data]));
    const tag = await crypto.subtle.sign("HMAC", key, input);
    return Buffer.from(tag).toString("base64url");
  };
  const sign = async (name: string, data: string, age: number) =>
    cookie(name, data + "." + (await mac(name, data)), age);
  const read = async (name: string) => {
    const header = req.headers.get("Cookie") ?? "";
    const pattern = new RegExp(`(?:^|;)\\s*${name}=([^;]*)`, "g");
    const [match, duplicate] = header.matchAll(pattern);
    const value = match?.[1]?.trimEnd();
    if (duplicate || !value || value.length > 1024) return;
    const split = value.lastIndexOf(".");
    if (split <= 0) return;
    const data = value.slice(0, split);
    if (same(await mac(name, data), value.slice(split + 1))) return data;
  };

  if (start) {
    const [issue, duplicate] = url.searchParams.getAll("issue");
    if (duplicate !== undefined) return appReply(400);
    if (issue !== undefined && !validIssue(issue)) return appReply(400);
    const [requested, projectDuplicate] = url.searchParams.getAll("project");
    if (projectDuplicate !== undefined) return appReply(400);
    if (!isAdmitted(env, requested ?? bootstrap)) return appReply(400);
    const state = "forge-report." + random(),
      verifier = random();
    const data = [
      state,
      verifier,
      now() + LOGIN_AGE * 1000,
      issue,
      requested ?? bootstrap,
    ].join("~");
    return appReply(302, {
      Location: await upstream.begin(state, verifier),
      "Set-Cookie": await sign(PENDING, data, LOGIN_AGE),
    });
  }
  if (path === "/callback") {
    const pending = (await read(PENDING)) ?? "";
    const [state, verifier, deadline, issue, pendingProject] =
      pending.split("~");
    const project = pendingProject || bootstrap;
    if (!isAdmitted(env, project)) return appReply(401);
    const until = Number(deadline);
    if (!state || state !== url.searchParams.get("state") || !(now() < until))
      return appReply(401);
    const hash = await sha256("report-login:" + state);
    if (!(await redemption.claimOnce(hash, until))) return appReply(401);
    const proof = await upstream.verify(req, now(), verifier ?? "");
    if (!proof.ok) return appReply(401);
    const { identity } = proof;
    const { expiresAt, authenticatedAt } = identity;
    const at = now();
    if (at >= until || at >= expiresAt || at < authenticatedAt)
      return appReply(401);
    if (identity.agent !== undefined) {
      await writeAgentAudit("web", "report-login", "denied", identity.agent);
      return appReply(403);
    }
    const auth = ownerPolicy(issuer, owner).authorize({
      principal: { kind: "person", identity },
      project,
      action: path,
      authority: "single-owner",
    });
    if (!auth.allowed) return appReply(403);
    const id = random();
    const active = await sign(ACTIVE, id, SESSION_AGE);
    const saved = await session(id, {
      until: now() + SESSION_AGE * 1000,
      project,
    });
    if (saved.status !== 204) return appReply(503);
    const query = new URLSearchParams({
      ...(issue ? { issue } : {}),
      ...(project === bootstrap ? {} : { project }),
    });
    const Location =
      query.toString() === "" ? APP : APP + "?" + query.toString();
    const response = appReply(303, { Location, "Set-Cookie": active });
    response.headers.append("Set-Cookie", cookie(PENDING, "", 0));
    return response;
  }
  const id = await read(ACTIVE);
  if (logout) {
    if (id && (await session(id, "DELETE")).status !== 204)
      return appReply(503);
    const cleared = cookie(ACTIVE, "", 0);
    return appReply(303, { Location: APP, "Set-Cookie": cleared });
  }
  const [requested, projectDuplicate] = url.searchParams.getAll("project");
  if (projectDuplicate !== undefined) return appReply(400);
  if (!isAdmitted(env, requested ?? bootstrap)) return appReply(400);
  const selected = requested ?? bootstrap;
  const probe = async (): Promise<{
    until?: number;
    mismatch?: boolean;
  }> => {
    if (!id) return {};
    const { status, until: expiry, project: stored } = await session(id, "GET");
    if (status !== 200 && status !== 401)
      throw new Error("Session unavailable");
    if (status !== 200) return {};
    if ((stored ?? bootstrap) !== selected)
      return requested === undefined ? {} : { mismatch: true };
    return expiry !== undefined && now() < expiry ? { until: expiry } : {};
  };
  const { until, mismatch } = await probe();
  if (mismatch) return appReply(403);
  const [issue, duplicate] = url.searchParams.getAll("issue");
  if (issue === undefined)
    return appPage(until !== undefined, "", undefined, requested);
  const valid = duplicate === undefined && validIssue(issue);
  if (until === undefined)
    return appPage(false, "", valid ? { issue } : {}, requested);
  if (!valid) return appReply(400);
  const reply = await fetchReport(selected, issue, until);
  if ((await probe()).until === until) return reply;
  void reply.body?.cancel().catch(() => undefined);
  return appPage(false, "", {}, requested);
}
