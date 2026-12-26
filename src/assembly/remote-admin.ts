import { inspect } from "../adapters/fs/durable-io.ts";
import { resolve } from "node:path";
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
  request,
  object,
  conflict,
  unavailable,
} from "./remote-migrate-protocol.ts";

export async function remoteAdmin(
  route: "devices" | "revoke",
  input: unknown,
  deps: RemoteDeps,
): Promise<unknown> {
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
      if (!privateEntry(path, false)) throw invalid("Missing file");
      if (process.platform === "win32")
        privateFileGuard(windowsPrivateFiles(), { requireOwner: true }).file(
          path,
        );
      if (!deps.readTokenFile) throw invalid("Missing file reader");
      return deps.readTokenFile(path);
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
  async function send(action: string, body: object) {
    const endpoint = { origin, project, adminToken };
    const http = (deps.fetch as typeof fetch | undefined) ?? fetch;
    const payload = JSON.stringify(body);
    const { signal } = deps;
    const reply = await request(
      endpoint,
      http,
      signal,
      action,
      "POST",
      payload,
    ).catch(() => undefined);
    const result = object(reply);
    if (!result)
      throw unavailable("Admin request failed. Check host and credential.");
    const value = object(result.value);
    if (result.ok !== true || result.error !== undefined || !value) throw bad();
    return value;
  }
  const validId = (id: unknown): id is string =>
    typeof id === "string" && /^[0-9a-f]{16}$/.test(id) && !unsafe(id);
  if (route === "revoke") {
    const id = field("id");
    if (!validId(id)) throw invalid("Provide a device token id.");
    const { released = [] } = await send(route, { id });
    if (
      !Array.isArray(released) ||
      released.some((s) => typeof s !== "string" || unsafe(s))
    )
      throw bad();
    return { released };
  }
  const out = field("out"),
    device = field("device");
  const { session, agent, harness, ttlMs } = args ?? {};
  if (
    typeof ttlMs !== "number" ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    ttlMs > 7776000000
  )
    throw invalid("Invalid TTL in milliseconds.");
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
    const revoked = await send("revoke", { id }).then(
      () => true,
      () => false,
    );
    throw unavailable(
      `Device token ${id} was created but could not be saved. ${revoked ? "It was revoked." : "Revoke it by id."}`,
    );
  }
}
