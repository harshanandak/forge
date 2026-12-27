import { createHash } from "node:crypto";
import { nodeProjectFiles } from "../adapters/fs/project-files.ts";
import { readBoundedUtf8 } from "../surface/stdin-input.ts";
import {
  privateNames,
  createPrivateDirectory,
  inspect,
  readPrivateText,
  sameFile,
} from "../adapters/fs/durable-io.ts";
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
  failure,
  digest,
  object,
  conflict,
  unavailable,
} from "./remote-migrate-protocol.ts";

const BIND_CONFLICTS: ReadonlyMap<unknown, string> = new Map([
  [
    "The project already has another organisation",
    "The project already has another organization. Run forge remote status to see it. Moving a project is not supported yet.",
  ],
  [
    "Org slug already exists",
    "Another organization already uses this slug. Choose another slug, or join that organization with --org and its id.",
  ],
  [
    "The project had an organisation before",
    "The project had an organization before, so this command cannot set one.",
  ],
]);

function bindRefusal(status: number | undefined, error: unknown) {
  const { code, message } = object(error) ?? {};
  if (code === "UNKNOWN_COMMAND")
    return unavailable(
      "This server is too old for forge remote bind. Upgrade the server first. Nothing was changed.",
    );
  if (code === "NOT_FOUND")
    return failure(
      code,
      message === "No such org"
        ? "This server has no organization with that id. Nothing was changed."
        : "This server has no such project. Nothing was changed.",
    );
  if (code === "INPUT_CONFLICT")
    return conflict(
      BIND_CONFLICTS.get(message) ??
        "The server refused to set the organization. Check forge remote status.",
    );
  if (code === "INPUT_INVALID")
    return invalid(
      "The server refused the slug or organization id as invalid. Nothing was changed.",
    );
  if (status === 401 || status === 403)
    return unavailable("Admin request failed. Check host and credential.");
  return unavailable(
    "The server gave no clear answer, so the organization may have been set. Check the host. Running the same command again is safe.",
  );
}

function organizationOf(value: unknown) {
  const org = object(value);
  if (
    typeof org?.orgId !== "string" ||
    !/^org_[\w-]{1,64}$/.test(org.orgId) ||
    typeof org.slug !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(org.slug) ||
    typeof org.assignmentGeneration !== "number" ||
    !Number.isSafeInteger(org.assignmentGeneration) ||
    org.assignmentGeneration < 1
  )
    return undefined;
  return {
    orgId: org.orgId,
    slug: org.slug,
    assignmentGeneration: org.assignmentGeneration,
  };
}

function organizationStatus(value: unknown) {
  if (value === undefined) return { state: "not-reported" };
  const state = object(value)?.state;
  if (state === "unbound" || state === "unavailable") return { state };
  const org = organizationOf(value);
  return state === "bound" && org ? { state, ...org } : undefined;
}

export async function remoteAdmin(
  route: "devices" | "revoke" | "status" | "dump" | "restore" | "org/bind",
  input: unknown,
  deps: RemoteDeps,
): Promise<unknown> {
  if (
    (route === "devices" || route === "dump") &&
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
  async function send(action: string, body?: object | string) {
    const http = (deps.fetch as typeof fetch | undefined) ?? fetch;
    const limit = AbortSignal.timeout(
      action === route || route === "dump" ? 50000 : 5000,
    );
    const signal = deps.signal ? AbortSignal.any([deps.signal, limit]) : limit;
    const response = await http(`${origin}/p/${project}/${action}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      redirect: "manual",
      signal,
      ...(body && {
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    }).catch(() => undefined);
    async function read() {
      if (route !== "dump") return response?.json();
      if (!response?.body) throw bad();
      const body = await readBoundedUtf8(response.body, 8 * 1024 * 1024);
      if (body.kind !== "ok") throw bad();
      return JSON.parse(body.text) as unknown;
    }
    const result = object(await read().catch(() => undefined));
    if (route === "dump") {
      const code = object(result?.error)?.code;
      if (code === "INPUT_CONFLICT")
        throw conflict("For v3 projects use cloud/scripts/v3-backup.mjs.");
      if (code === "DUMP_CHANGED")
        throw failure(
          code,
          "Project changed during dump. Retry in a new folder.",
        );
    }
    if (!response?.ok || !result) {
      if (route === "dump")
        throw unavailable(
          "Dump interrupted. The server was only read. Discard the folder marked .incomplete and retry in a new folder.",
        );
      if (route === "restore" && action === "status")
        throw unavailable(
          "Could not check target status. No restore pages were sent. Local pages are unchanged.",
        );
    }
    if (route === "org/bind" && !(response?.ok && result?.ok === true))
      throw bindRefusal(response?.status, result?.error);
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
  function count(n: unknown) {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw bad();
    return n;
  }
  if (route === "restore") {
    const folder = resolve(deps.root, field("from"));
    const malformed = () => invalid("Invalid or incomplete v2 dump folder.");
    const files = nodeProjectFiles(folder, { strict: true });
    const filename = (page: number) => String(page).padStart(6, "0") + ".json";
    function read(page: number) {
      const data = files.read(filename(page), 4 * 1024 * 1024);
      const body = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(data);
      return { body, hash: createHash("sha256").update(data).digest("hex") };
    }
    let hashes: string[];
    try {
      if (!inspect(folder)?.isDirectory()) throw malformed();
      const names = privateNames(folder).sort();
      if (!names.length || names.length > tables.length * 30000)
        throw malformed();
      hashes = names.map((name, page) => {
        if (name !== filename(page)) throw malformed();
        const { body, hash } = read(page);
        const value = object(JSON.parse(body));
        const last = page === names.length - 1;
        if (
          value?.format !== "forge-cloud-dump-page/2" ||
          Object.keys(value).length !== 5 ||
          value.page !== page ||
          value.last !== last ||
          !object(value.tables) ||
          (last
            ? value.next !== null
            : typeof value.next !== "string" ||
              !value.next ||
              value.next.length > 3145827)
        )
          throw malformed();
        return hash;
      });
    } catch {
      throw malformed();
    }
    const status = await send("status");
    if ("v3" in status || "selected" in status || "restore" in status)
      throw conflict("For v3 projects use cloud/scripts/v3-backup.mjs.");
    if (status.initialized === true)
      throw conflict("Project already initialized. Check status and dump.");
    const usage = object(status.dump);
    const rows = object(usage?.rows);
    if (status.initialized !== false || !usage || !rows) throw bad();
    if (usage.bytes !== 0 || tables.some((table) => rows[table] !== 0))
      throw conflict("Target is not empty. Check status and dump.");
    const restored = Object.fromEntries(tables.map((t) => [t, 0]));
    for (const [page, expected] of hashes.entries()) {
      const last = page === hashes.length - 1;
      try {
        const { body, hash } = read(page);
        if (hash !== expected) throw malformed();
        const value = await send(route, body);
        if (value.page !== page || value.done !== last) throw bad();
        const rows = object(value.restored);
        for (const t of tables)
          restored[t] = count(restored[t]! + count(rows?.[t]));
        if (last) {
          const { stopWindow } = value;
          if (
            !Array.isArray(stopWindow) ||
            stopWindow.length !== 2 ||
            count(stopWindow[0]) > count(stopWindow[1]) ||
            unsafe(JSON.stringify({ restored, stopWindow }))
          )
            throw bad();
          return { restored, stopWindow };
        }
      } catch {
        throw unavailable(
          `Restore page ${page} failed. Local pages are unchanged. ${last ? "The project may be initialized. Inspect status and dump before retrying." : "The server may have staged pages. Rerun to restart at page 0."}${page === 0 ? " For v3 use cloud/scripts/v3-backup.mjs." : ""}`,
        );
      }
    }
    throw bad();
  }
  if (route === "dump") {
    const path = resolve(deps.root, field("out"));
    if (unsafe(path)) throw invalid("Invalid output path.");
    if (inspect(path)) throw conflict("Output already exists.");
    try {
      createPrivateDirectory(path);
      if (process.platform === "win32")
        privateFileGuard(windowsPrivateFiles()).directory(path, true);
    } catch {
      throw conflict("Cannot create a new private output folder.");
    }
    const folder = inspect(path);
    if (!folder?.isDirectory()) throw conflict("Output folder changed.");
    const marker = writeToken(
      path,
      ".incomplete",
      Buffer.from("Incomplete dump"),
    );
    try {
      const credential = (text: string) =>
        text.includes(adminToken) || /fct_[a-f0-9]{16}\.[\w-]{43}/.test(text);
      let cursor = "start";
      for (let page = 0; page < tables.length * 30000; page++) {
        const value = await send("dump?cursor=" + encodeURIComponent(cursor));
        const { next, last } = value;
        const bytes = Buffer.from(
          JSON.stringify(value, (key, item: unknown) => {
            if (
              credential(key) ||
              (typeof item === "string" && credential(item))
            )
              throw bad();
            return item;
          }),
        );
        const current = inspect(path);
        if (!current || !sameFile(current, folder))
          throw conflict("Output folder changed.");
        if (
          value.format !== "forge-cloud-dump-page/2" ||
          value.page !== page ||
          !object(value.tables) ||
          bytes.length > 4 * 1024 * 1024 ||
          typeof last !== "boolean" ||
          (last
            ? next !== null
            : typeof next !== "string" || !next || next.length > 3145827)
        )
          throw bad();
        writeToken(
          path,
          String(page).padStart(6, "0") + ".json",
          bytes,
        ).release();
        if (last) {
          marker.rollback();
          return { pages: page + 1, path };
        }
        cursor = String(next);
      }
      throw unavailable("Dump exceeds the page limit.");
    } finally {
      marker.release();
    }
  }
  if (route === "org/bind") {
    const { createOrg, org } = args ?? {};
    const value = await send(route, {
      ...(createOrg === undefined ? { orgId: org } : { createSlug: createOrg }),
      expectedGeneration: 0,
    });
    const bound = organizationOf(value);
    if (
      !bound ||
      value.project !== project ||
      typeof value.changed !== "boolean" ||
      (createOrg === undefined
        ? bound.orgId !== org
        : bound.slug !== createOrg) ||
      unsafe(JSON.stringify(bound))
    )
      throw bindRefusal(undefined, undefined);
    return {
      project,
      ...bound,
      changed: value.changed,
      status: value.changed ? "set" : "already set",
    };
  }
  if (route === "status") {
    const {
      initialized,
      dump,
      v3,
      restore,
      selected,
      stopped,
      selectionReason,
      organization,
    } = await send(route);
    const reported = organizationStatus(organization);
    if (typeof initialized !== "boolean" || !reported) throw bad();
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
    const result = { ...status(), organization: reported };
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
