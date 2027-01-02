import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { homedir } from "node:os";
import {
  readBody,
  validateProject,
  validateRemoteOrigin,
} from "../adapters/http/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { parseJsonWithUniqueNames } from "../contract/json-unique-names.ts";
import { isLoginSession } from "../contract/login-session.ts";
import { refuse } from "../core/trust/index.ts";
import type { Unavailable } from "../generated/types.ts";
import type { ForgeHandleStore } from "../ports/secret-provider.ts";
import { cloudCredentialStoreFor } from "./cloud-credential-store.ts";
import { openCloudFiles } from "./cloud-profile.ts";
import { readMeshNodeConfig, writeMeshNodeConfig } from "./mesh-config.ts";
import { MeshKey, meshIdentity, withMeshLock } from "./mesh-identity.ts";

const TOKEN = /^fct_([0-9a-f]{16})\.[A-Za-z0-9_-]{43}$/;
const DEVICE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NONE = " Nothing was written.";
const BAD = "Invalid join ticket. Issue a new one.";
type Step = "key" | "config" | "lease";
type Stdin = AsyncIterable<Uint8Array | string> & { isTTY?: boolean };
export interface EnrollDeps {
  stdin?: Stdin;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  handles?: ForgeHandleStore | Unavailable;
  beforeWrite?: (step: Step) => void;
}
const utf8 = (b: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(b);
const isB64 = (v: unknown, n?: number): v is string => {
  if (typeof v !== "string" || !/^[A-Za-z0-9_-]+$/.test(v)) return false;
  const buf = Buffer.from(v, "base64url");
  return (!n || buf.length === n) && buf.toString("base64url") === v;
};
function fail(code: "INPUT_INVALID" | "UNAVAILABLE", msg: string): never {
  refuse(code, msg);
}
function obj(text: string, keys: string[], err: () => never) {
  try {
    const v = parseJsonWithUniqueNames(text);
    if (
      typeof v === "object" &&
      v !== null &&
      !Array.isArray(v) &&
      Object.keys(v).length === keys.length &&
      keys.every((k) => k in v)
    )
      return v as Record<string, unknown>;
  } catch {
    err();
  }
  err();
}
async function readTicket(stdin: Stdin) {
  if (stdin.isTTY)
    fail(
      "INPUT_INVALID",
      "Stdin is a terminal. Pipe the ticket: printf '%s' \"$ticket\" | forge mesh enroll.",
    );
  const chunks: Buffer[] = [];
  let n = 0;
  try {
    for await (const c of stdin) {
      const b = Buffer.from(c);
      if ((n += b.byteLength) > 4096)
        fail("INPUT_INVALID", "The join ticket exceeds 4096 bytes.");
      chunks.push(b);
    }
    return (
      utf8(Buffer.concat(chunks, n)).trim() ||
      fail("INPUT_INVALID", "No join ticket received on stdin.")
    );
  } catch (e) {
    if (e instanceof ForgeFailure) throw e;
    fail("INPUT_INVALID", "Could not read a valid UTF-8 ticket from stdin.");
  }
}
export function parseTicket(raw: string): {
  v: 1;
  origin: string;
  project: string;
  id: string;
  secret: string;
} {
  function bad(): never {
    fail("INPUT_INVALID", BAD);
  }
  const enc = raw.startsWith("fjt1.") ? raw.slice(5) : "";
  if (!isB64(enc)) bad();
  let text = "";
  try {
    text = utf8(Buffer.from(enc, "base64url"));
  } catch {
    bad();
  }
  const { v, origin, project, id, secret } = obj(
    text,
    ["v", "origin", "project", "id", "secret"],
    bad,
  );
  if (
    v !== 1 ||
    typeof origin !== "string" ||
    typeof project !== "string" ||
    !isB64(id, 32) ||
    !isB64(secret, 32)
  )
    bad();
  try {
    if (
      validateRemoteOrigin(origin, false) !== origin ||
      validateProject(project) !== project
    )
      bad();
  } catch {
    bad();
  }
  return { v: 1, origin, project, id, secret };
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const revoke = (project: string, id: string) =>
  `Revoke token ${id} with forge serve device revoke --data-dir <dir> --project ${quote(project)} --id ${id}`;
const ownerCheck = (project: string) =>
  `The ticket may already be used. Check with forge serve device list --data-dir <dir> --project ${quote(project)} and revoke any new device with forge serve device revoke --data-dir <dir> --project ${quote(project)} --id <device-id>.`;
const scrub = (text: string, secrets: readonly string[]) =>
  secrets.reduce((s, v) => (v ? s.replaceAll(v, "[redacted]") : s), text);
function partial(
  step: Step,
  sk: boolean,
  sc: boolean,
  project: string,
  id: string,
  dev: string,
  cause?: ForgeFailure,
  secrets: readonly string[] = [],
): never {
  const k = sk ? "mesh/node-key.pem created" : "mesh/node-key.pem kept";
  const c = sc ? "mesh-node.json updated" : "mesh-node.json kept";
  const tail = "then issue a new ticket and run forge mesh enroll again.";
  const undoParts = [
    ...(sk ? ["mesh/node-key.pem"] : []),
    ...(sc ? ["added name/role in mesh-node.json"] : []),
  ];
  const undo = undoParts.length
    ? ` Undo: remove ${undoParts.join(" and ")}.`
    : "";
  const st =
    step === "key"
      ? "Nothing was saved."
      : `On disk: ${k}; ${step === "config" ? "" : `${c}; `}cloud/project-credentials.json not updated.`;
  const rep =
    step === "config"
      ? `${revoke(project, id)}, run forge mesh key --name ${dev}${sk ? " (or remove mesh/node-key.pem)" : ""}, ${tail}`
      : `${revoke(project, id)}, ${tail}${undo}`;
  const fix = cause?.error.repair
    ? scrub(cause.error.repair, secrets).trim()
    : "";
  const prefix = fix ? `${fix}${/[.!?]$/.test(fix) ? "" : "."} ` : "";
  const why = cause
    ? scrub(cause.error.message, secrets)
    : "Fix the folder's permissions or free disk space before trying again.";
  const msg = `Ticket accepted (used); ${step} write failed. ${st} ${why}`;
  refuse("UNAVAILABLE", msg, { repair: `${prefix}${rep}` });
}
export async function enroll(
  paths: { root: string; deviceRoot: string },
  parent?: AbortSignal,
  deps: EnrollDeps = {},
): Promise<{
  origin: string;
  project: string;
  device: string;
  role: string;
  expiresAt: string;
}> {
  const raw = await readTicket(deps.stdin ?? process.stdin);
  const t = parseTicket(raw);
  const { deviceRoot } = paths;
  const ids = meshIdentity(deviceRoot);
  const oldKey = ids.read();
  const oldCfg = readMeshNodeConfig(deviceRoot);
  const key = oldKey ?? new MeshKey(generateKeyPairSync("ed25519").privateKey);
  const pub = String(
    createPublicKey(key.privateKey).export({ format: "jwk" }).x,
  );
  const sig = sign(
    null,
    Buffer.from(
      JSON.stringify(["forge/serve/device-ticket/v1", t.project, t.id, pub]),
    ),
    key.privateKey,
  ).toString("base64url");
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? 10_000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  const now = (deps.now ?? Date.now)();
  const used = ` ${ownerCheck(t.project)}`;
  function stop(why: string, sent = true): never {
    const tail = sent ? `${NONE}${used}` : NONE;
    if (parent?.aborted)
      refuse("INVOCATION_CANCELLED", `Enrollment was cancelled.${tail}`);
    fail("UNAVAILABLE", `${timeout.aborted ? "Timed out." : why}${tail}`);
  }
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${t.origin}/device/redeem`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        id: t.id,
        secret: t.secret,
        publicKey: pub,
        signature: sig,
      }),
      signal,
    });
  } catch (e) {
    const why =
      e instanceof Error
        ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ""}`
        : "";
    stop(
      /redirect/i.test(why)
        ? "Server redirected request."
        : "Server unreachable.",
      !/redirect/i.test(why),
    );
  }
  if (res.status !== 200) {
    void res.body?.cancel().catch(() => undefined);
    if (res.status >= 300 && res.status < 400)
      fail("UNAVAILABLE", `Server redirected request.${NONE}`);
    refuse("AUTH_INVALID", `Server refused ticket.${NONE}`);
  }
  let text = "";
  try {
    text = await readBody(res, 8192, signal);
  } catch (e) {
    if (e instanceof ForgeFailure && /too large/i.test(e.error.message))
      fail("UNAVAILABLE", `Oversized join answer.${NONE}${used}`);
    stop("Unreadable join answer.");
  }
  function bad(): never {
    fail("UNAVAILABLE", `Malformed join answer.${NONE}${used}`);
  }
  const {
    token,
    id,
    device,
    session,
    expiresAt: end,
  } = obj(text, ["token", "id", "device", "session", "expiresAt"], bad);
  if (
    typeof token !== "string" ||
    typeof id !== "string" ||
    TOKEN.exec(token)?.[1] !== id ||
    typeof device !== "string" ||
    !DEVICE.test(device) ||
    typeof session !== "string" ||
    !isLoginSession(session) ||
    typeof end !== "number" ||
    !Number.isSafeInteger(end) ||
    end <= now ||
    end > now + 604_920_000
  )
    bad();
  const expiresAt = new Date(end).toISOString();
  let sk = false,
    sc = false,
    clash = false,
    role = oldCfg.role,
    step: Step = "key";
  try {
    await withMeshLock(deviceRoot, () => {
      if (!oldKey) {
        const cur = ids.read();
        if (cur && cur.publicKeyPem() !== key.publicKeyPem()) {
          clash = true;
          refuse(
            "INPUT_CONFLICT",
            "Another mesh key appeared; existing key kept.",
            {
              repair: `${revoke(t.project, id)}, then enroll with a new ticket.`,
            },
          );
        }
        if (!cur) {
          deps.beforeWrite?.("key");
          ids.write(key);
          sk = true;
        }
      }
      step = "config";
      const cfg = readMeshNodeConfig(deviceRoot);
      if (cfg.nodeId) role = cfg.role;
      else {
        role = cfg.role === "off" ? "worker" : cfg.role;
        deps.beforeWrite?.("config");
        writeMeshNodeConfig(deviceRoot, { ...cfg, nodeId: device, role });
        sc = true;
      }
    });
    step = "lease";
    deps.beforeWrite?.("lease");
    const env = { ...process.env, FORGE_DEVICE_ROOT: deviceRoot };
    const handles = deps.handles ? { handles: deps.handles } : {};
    const store = cloudCredentialStoreFor(openCloudFiles({ deviceRoot }), {
      root: paths.root,
      home: homedir(),
      env,
      ...handles,
    });
    await store.saveProjects(
      t.origin,
      [{ project: t.project, id, token, device, session, expiresAt }],
      true,
    );
  } catch (e) {
    if (clash && e instanceof ForgeFailure) throw e;
    const cause = e instanceof ForgeFailure ? e : undefined;
    const secrets = cause
      ? [
          raw,
          t.id,
          t.secret,
          token,
          pub,
          key.publicKeyPem(),
          key.privateKey
            .export({ format: "pem", type: "pkcs8" })
            .toString()
            .trim(),
        ]
      : [];
    partial(step, sk, sc, t.project, id, device, cause, secrets);
  }
  return { origin: t.origin, project: t.project, device, role, expiresAt };
}
