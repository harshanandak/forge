import { inspect, readPrivateText } from "../adapters/fs/durable-io.ts";
import { dirname, resolve } from "node:path";
import {
  validateStoredOrigin,
  validateProject,
  invalid,
} from "../adapters/http/origin.ts";
import { windowsPrivateFiles } from "../adapters/process/windows-acl.ts";
import {
  privateEntry,
  privateFileGuard,
} from "../adapters/store-sqlite/private-files.ts";
import { readSecretFile, type RemoteDeps } from "./remote-connect.ts";
import { writeToken } from "./private-token.ts";
import {
  digest,
  object,
  conflict,
  unavailable,
} from "./remote-migrate-protocol.ts";

export async function remoteAdmin(
  route: "devices" | "revoke" | "status",
  input: unknown,
  deps: RemoteDeps,
): Promise<unknown> {
  if (
    route === "devices" &&
    process.platform !== "linux" &&
    process.platform !== "win32"
  )
    throw invalid("Private file output requires Linux or Windows.");
  const args = object(input);
  function field(key: string) {
    const value = args?.[key];
    if (typeof value !== "string" || !value.trim())
      throw invalid("Missing " + key);
    return value;
  }
  const origin = validateStoredOrigin(field("url").replace(/\/$/, ""));
  if (
    !/^https:|^http:\/\/(localhost|127(?:\.\d+){3}|\[::1\])(:\d+)?$/.test(
      origin,
    )
  )
    throw invalid("HTTP requires loopback.");
  const project = validateProject(field("project"));
  const adminToken = readSecretFile(field("adminTokenFile"), "project", {
    ...deps,
    readTokenFile(path) {
      const identity = inspect(path);
      if (!identity || !privateEntry(path, false))
        throw invalid("Missing file");
      if (process.platform === "win32")
        privateFileGuard(windowsPrivateFiles(), { requireOwner: true }).file(
          path,
        );
      return readPrivateText(
        dirname(path),
        path,
        4096,
        identity,
        undefined,
        true,
      );
    },
  });
  const unsafe = (text: string) =>
    text.includes(adminToken) || /fct_/i.test(text);
  if (
    Object.values(args ?? {}).some(
      (value) => typeof value === "string" && unsafe(value),
    )
  )
    throw invalid("Invalid admin arguments.");
  const bad = () => unavailable("Invalid admin response.");
  async function send(action: string, body?: object) {
    const http = (deps.fetch as typeof fetch | undefined) ?? fetch;
    const limit = AbortSignal.timeout(action === route ? 50000 : 5000);
    const signal = deps.signal ? AbortSignal.any([deps.signal, limit]) : limit;
    const response = await http(`${origin}/p/${project}/${action}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      redirect: "manual",
      signal,
      ...(body && { body: JSON.stringify(body) }),
    }).catch(() => undefined);
    const result = object(await response?.json().catch(() => undefined));
    const value = object(result?.value);
    if (
      action === "devices" &&
      result?.ok !== false &&
      (!response?.ok ||
        result?.ok !== true ||
        result.error !== undefined ||
        !validId(value?.id))
    )
      throw unavailable(
        "A token may have been created. Check GET /p/<project>/devices for the device and session, then run forge remote revoke with --id.",
      );
    if (!response?.ok || !result)
      throw unavailable("Admin request failed. Check host and credential.");
    if (result.ok !== true || result.error !== undefined || !value) throw bad();
    return value;
  }
  const tables = [
    "state_records",
    "state_events",
    "state_leases",
    "state_requests",
    "domain_cloud_requests",
    "domain_cloud_command_receipts",
  ];
  if (route === "status") {
    const {
      initialized,
      dump,
      v3,
      restore,
      selected,
      stopped,
      selectionReason,
    } = await send(route);
    if (typeof initialized !== "boolean") throw bad();
    function count(n: unknown) {
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
        throw bad();
      return n;
    }
    function status() {
      const d = object(dump),
        r = object(restore),
        v = object(v3);
      if (
        (dump !== undefined && !d) ||
        (restore !== undefined && !r) ||
        (v3 !== undefined && !v)
      )
        throw bad();
      if (d) {
        const limits = object(d.limits);
        const rows = Object.fromEntries(
          tables.map((t) => [t, count(object(d.rows)?.[t])]),
        );
        if (!Array.isArray(d.warnings)) throw bad();
        const warnings = d.warnings.map((item) => {
          const w = object(item);
          if (
            w?.code !== "DUMP_CAPACITY" ||
            typeof w.resource !== "string" ||
            ![...tables, "bytes"].includes(w.resource)
          )
            throw bad();
          return {
            code: w.code,
            resource: w.resource,
            used: count(w.used),
            limit: count(w.limit),
          };
        });
        return {
          initialized,
          dump: {
            rows,
            bytes: count(d.bytes),
            limits: {
              maxRows: count(limits?.maxRows),
              maxBytes: count(limits?.maxBytes),
            },
            warnings,
          },
        };
      }
      if (
        typeof selected !== "boolean" ||
        (initialized ? !v : !r) ||
        (v && typeof v.activated !== "boolean") ||
        (r && !digest(r.pin)) ||
        (stopped !== undefined && typeof stopped !== "boolean")
      )
        throw bad();
      return {
        initialized,
        selected,
        ...(typeof selectionReason === "string" &&
          [
            "PROJECTS is not bound",
            "PROJECTS could not resolve FORGE_V3_PROJECTS",
            "FORGE_V3_PROJECTS must be a comma-separated string",
            "FORGE_V3_PROJECTS has an invalid project name",
            "FORGE_V3_PROJECTS has a duplicate project name",
          ].includes(selectionReason) && { selectionReason }),
        ...(stopped !== undefined && { stopped }),
        ...(v && {
          v3: { coveredHead: count(v.coveredHead), activated: v.activated },
        }),
        ...(r && {
          restore: {
            staged: count(r.staged),
            next: count(r.next),
            pin: r.pin,
          },
        }),
      };
    }
    const result = status();
    if (unsafe(JSON.stringify(result))) throw bad();
    return result;
  }
  const validId = (id: unknown): id is string =>
    typeof id === "string" && /^[0-9a-f]{16}$/.test(id) && !unsafe(id);
  async function revoke(id: string) {
    const { device, expiresAt, released = [] } = await send("revoke", { id });
    if (
      typeof device !== "string" ||
      !device.trim() ||
      typeof expiresAt !== "string" ||
      !Number.isFinite(Date.parse(expiresAt)) ||
      !Array.isArray(released) ||
      released.some((s) => typeof s !== "string" || unsafe(s))
    )
      throw bad();
    return { released };
  }
  if (route === "revoke") {
    const id = field("id");
    if (!validId(id)) throw invalid("Provide a device token id.");
    return revoke(id);
  }
  const out = field("out"),
    device = field("device"),
    session = field("session");
  const { agent, harness, ttlMs } = args ?? {};
  if (
    typeof ttlMs !== "number" ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    ttlMs > 604800000
  )
    throw invalid(
      "Invalid TTL in milliseconds. The limit is 7 days (604800000).",
    );
  const path = resolve(deps.root, out);
  if (unsafe(path)) throw invalid("Invalid output path.");
  if (inspect(path)) throw conflict("Output already exists.");
  const body = { device, session, agent, harness, ttlMs };
  const { id, expiresAt, token } = await send(route, body);
  if (!validId(id)) throw bad();
  try {
    if (
      typeof token !== "string" ||
      !token.startsWith(`fct_${id}.`) ||
      !/^fct_[a-f0-9]{16}\.[\w-]{43}$/.test(token) ||
      token.includes(adminToken) ||
      typeof expiresAt !== "string" ||
      new Date(expiresAt).toISOString() !== expiresAt ||
      unsafe(expiresAt)
    )
      throw bad();
    writeToken(deps.root, out, Buffer.from(token + "\n")).release();
    return { id, expiresAt, path };
  } catch {
    const revoked = await revoke(id).then(
      () => true,
      () => false,
    );
    throw unavailable(
      `Device token ${id} was created but could not be saved. ${revoked ? "It was revoked." : "Revoke it by id."}`,
    );
  }
}
