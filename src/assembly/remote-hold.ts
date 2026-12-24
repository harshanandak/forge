import {
  validateProject,
  validateRemoteOrigin,
  validateStoredOrigin,
} from "../adapters/http/origin.ts";
import { placementOf, placementText } from "../contract/hold-placement.ts";
import type { RemoteHoldResult } from "../ports/cloud-login.ts";
import type { RemoteDeps } from "./remote-connect.ts";
import {
  conflict,
  failure,
  object,
  unavailable,
} from "./remote-migrate-protocol.ts";

const keys = new Set([
  "url",
  "project",
  "adminTokenEnv",
  "adminTokenFile",
  "release",
  "confirmStopped",
]);

export async function remoteHold(
  input: unknown,
  deps: RemoteDeps,
  readFile: (path: string) => string,
): Promise<RemoteHoldResult> {
  const given = object(input);
  if (
    !given ||
    Object.keys(given).some((key) => !keys.has(key)) ||
    typeof given.url !== "string" ||
    typeof given.project !== "string" ||
    (given.adminTokenEnv === undefined) ===
      (given.adminTokenFile === undefined) ||
    (given.release !== undefined && typeof given.release !== "boolean") ||
    (given.confirmStopped !== undefined &&
      typeof given.confirmStopped !== "boolean")
  )
    throw failure(
      "INPUT_INVALID",
      "Provide a URL, --project and exactly one of --admin-token-env or --admin-token-file.",
    );
  if (given.release && !given.confirmStopped)
    throw conflict(
      "Use --confirm-stopped only when certain the earlier move has stopped. Releasing while it runs can lose writes. If it finished, the target may be accepting writes and this project should stay held.",
    );
  const host = validateStoredOrigin(given.url.replace(/\/$/, ""));
  const project = validateProject(given.project);
  const name = given.adminTokenEnv;
  const file = given.adminTokenFile;
  const adminToken =
    typeof file === "string" && file.trim()
      ? readFile(file)
      : typeof name === "string" &&
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
          Object.hasOwn(deps.env, name)
        ? deps.env[name]?.trim()
        : undefined;
  if (!adminToken || adminToken.length > 1024 || /\s/.test(adminToken))
    throw failure("INPUT_INVALID", "A valid admin token is required.");
  const destination = { host, project };
  const malformed = () => unavailable("Invalid hold response from the host.");
  if (host.includes(adminToken) || project.includes(adminToken))
    throw failure("INPUT_INVALID", "Invalid hold destination.");

  async function send(method: "GET" | "POST") {
    const response = await (deps.fetch ?? fetch)(`${host}/p/${project}/hold`, {
      method,
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      redirect: "manual",
      signal: deps.signal,
      ...(method === "POST" ? { body: '{"action":"release"}' } : {}),
    }).catch(() => undefined);
    if (!response) throw unavailable("Could not reach the hold endpoint.");
    if (response.status >= 300 && response.status < 400)
      throw conflict("The hold request refused a redirect.");
    const reply = object(await response.json().catch(() => undefined));
    const error = object(reply?.error);
    if (method === "GET" && error?.code === "UNKNOWN_COMMAND")
      throw unavailable(
        "Upgrade the host before inspecting or releasing a hold.",
      );
    if (
      method === "POST" &&
      error?.code === "INPUT_CONFLICT" &&
      typeof error.message === "string" &&
      error.message.includes("reserved")
    )
      throw conflict("Release refused. The project is reserved for a move.");
    if (!response.ok || reply?.ok !== true || reply.error !== undefined)
      throw unavailable(
        "Hold request failed. Check the host and project admin credential.",
      );
    const value = object(reply.value);
    if (!value) throw malformed();
    return value;
  }

  const { state, move, placement } = await send("GET");
  const shown = placementOf(placement);
  const placed =
    typeof shown === "object" && shown.reportedDevice?.includes(adminToken)
      ? "unverified"
      : shown;
  const holder = {
    message: placementText(placed),
    ...(typeof placed === "string" ? {} : placed),
  };
  if (state === "reserved") {
    const row = object(move);
    if (
      !row ||
      typeof row.id !== "string" ||
      typeof row.origin !== "string" ||
      typeof row.project !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        row.id,
      ) ||
      [row.id, row.origin, row.project].some((part) =>
        part.includes(adminToken),
      )
    )
      throw malformed();
    const reservation = {
      id: row.id,
      origin: validateRemoteOrigin(row.origin, true),
      project: validateProject(row.project),
    };
    if (given.release)
      throw conflict(
        `Project reserved for move ${reservation.id}. Release refused.`,
      );
    return { ...destination, state, move: reservation, ...holder };
  }
  if (move !== undefined) throw malformed();
  if (state === "free")
    return given.release
      ? {
          ...destination,
          state,
          message: "No release needed; nothing was held.",
        }
      : { ...destination, state };
  if (state !== "held") throw malformed();
  if (!given.release) return { ...destination, state, ...holder };
  const result = await send("POST");
  if (result.held === false)
    return { ...destination, state: "free", message: "Hold released." };
  if (result.held === true)
    return { ...destination, state, message: "The project is still held." };
  throw malformed();
}
