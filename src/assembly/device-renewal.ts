import { meshIdentity } from "./mesh-identity.ts";
import * as crypto from "node:crypto";
import { defaultCloudFetch, readBody } from "../adapters/http/index.ts";
import { validateStoredOrigin } from "../adapters/http/origin.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { CloudFetch } from "../ports/cloud-http.ts";
import { resolveStoredCredential } from "./cloud-credential.ts";
import type * as Profile from "./cloud-profile.ts";
type Entry = Profile.CredentialEntry;
type Device = Profile.DeviceCredential;
export interface RenewOptions {
  root: string;
  fetch?: CloudFetch;
  key?: () => crypto.KeyObject;
  warn?: (message: string) => void;
}
type Run = (
  entry: Entry,
  stage: (next: Entry) => Promise<string>,
  save: (next: Entry) => void,
  handles: Profile.CredentialStore["handles"],
) => Promise<Device | undefined>;
const digest = (token: string) =>
  crypto.createHash("sha256").update(token.split(".")[1]!).digest("hex");
const week = 604800000;
const warning =
  "Could not renew device access. Check the clock. Release claims first, mint a new keyed token and reconnect with forge remote connect.";
export async function renewDevice(
  first: Entry,
  now: number,
  options: RenewOptions,
  locked: (run: Run) => Promise<Device | undefined>,
): Promise<Device | undefined> {
  const due = (entry: Entry) =>
    entry.renewal!.pending ||
    (now >= (entry.renewal!.retry ?? 0) &&
      now * 2 >= Date.parse(entry.expiresAt!) + entry.renewal!.since &&
      now < Date.parse(entry.expiresAt!));
  if (!due(first)) return;
  const warn = () =>
    options.warn ? options.warn(warning) : process.stderr.write(warning + "\n");
  let accepted: Device | undefined;
  try {
    return await locked(async (entry, stage, save, handles) => {
      if (!due(entry)) return;
      const { origin, project, id, device } = entry;
      validateStoredOrigin(origin);
      const r = entry.renewal!;
      const signal = AbortSignal.timeout(5000);
      const promote = (ref: string, since: number, expiry: number) => {
        const next = {
          ...entry,
          token: ref,
          expiresAt: new Date(expiry).toISOString(),
          renewal: { since },
        };
        accepted = { id, device, token, expiresAt: next.expiresAt };
        save(next);
        return accepted;
      };
      let token =
        "fct_" + id + "." + crypto.randomBytes(32).toString("base64url");
      if (r.pending) {
        const staged = { ...entry, token: r.pending };
        const candidate = await resolveStoredCredential(staged, handles);
        token = candidate.token;
        const { proveToken } = await import("./remote-connect.ts");
        try {
          const deps = { ...options, signal, now: () => now };
          await proveToken(deps, entry, candidate);
          return promote(r.pending, r.sent!, r.sent! + week);
        } catch (error) {
          if (!(
            error instanceof ForgeFailure && error.error.code === "AUTH_INVALID"
          ))
            throw error;
        }
      }
      const old = await resolveStoredCredential(entry, handles);
      if (now >= Date.parse(entry.expiresAt!)) return;
      const newHash = digest(token);
      const key =
        options.key?.() ?? meshIdentity(options.root).read()?.privateKey;
      if (!key) throw Error();
      const domain = "forge/serve/token-renew/v1";
      const proof = [domain, project, id, digest(old.token), newHash, now];
      const bytes = Buffer.from(JSON.stringify(proof));
      const signature = crypto.sign(null, bytes, key).toString("base64url");
      const pending = r.pending ?? (await stage({ ...entry, token }));
      save({ ...entry, renewal: { since: r.since, pending, sent: now } });
      const response = await (options.fetch ?? defaultCloudFetch)(
        origin + "/p/" + project + "/token/renew",
        {
          method: "POST",
          redirect: "manual",
          signal,
          headers: {
            authorization: "Bearer " + old.token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ newHash, time: now, signature }),
        },
      );
      if (response.status >= 500) {
        await response.body?.cancel();
        throw Error();
      }
      const body =
        response.status === 404
          ? undefined
          : (JSON.parse(await readBody(response, 4096, signal)) as {
              ok?: boolean;
              value?: { id: string; expiresAt: number };
              error?: { code: string };
            });
      if (response.status === 404 || body?.error?.code === "UNKNOWN_COMMAND") {
        await response.body?.cancel().catch(() => undefined);
        save({ ...entry, renewal: { since: r.since, retry: now + 86400000 } });
      } else if (
        response.status === 200 &&
        body?.ok === true &&
        body.value?.id === id &&
        Number.isSafeInteger(body.value.expiresAt) &&
        body.value.expiresAt > now &&
        body.value.expiresAt <= now + week + 120000
      ) {
        return promote(pending, now, body.value.expiresAt);
      }
      warn();
      return old;
    });
  } catch {
    warn();
    return accepted;
  }
}
