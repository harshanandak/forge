import { parseJsonWithUniqueNames } from "../../contract/json-unique-names.ts";
import * as sec from "../../contract/secrets.ts";
import { digest } from "../../core/trust/index.ts";
import { MESSAGE_BYTES } from "../artifact-transfer/format.ts";
import type { MeshExchangeChannel } from "../mesh-exchange.ts";
import { COMMIT_SHA } from "./git-sync.ts";
import {
  encodeSettingsRequest,
  SETTINGS_BUNDLE_BYTES,
  settingsPrefix,
} from "./settings-carrier.ts";

const BRANCH_REF = /^refs\/heads\/[^\0\r\n ]+$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const MISMATCH = "Received settings bundle does not match the offered commit.";
const INVALID = "Received settings reply or bundle is invalid.";
const SECRET = "Secret found in the received settings history.";
const BIG = "Settings exceed the history scan or 8 MiB bundle limit.";

export const SETTINGS_ERRORS: Readonly<Record<string, string>> = {
  off: "Settings sharing is turned off on that device.",
  invalid: "Invalid settings request.",
  "not-full": "The settings folder on that device is not a full Git clone.",
  detached: "The settings folder on that device is not on a committed branch.",
  "too-large": BIG,
  secret: "Secret found in the settings history to be sent.",
  changed: "The settings branch changed during the transfer.",
  failed: "Could not prepare the settings bundle on that device.",
};

type Reply =
  | { error: string; files: string[] }
  | { same: true; commit: string; branch: string }
  | {
      commit: string;
      branch: string;
      digest: string;
      size: number;
      piece: Uint8Array;
    };

class Reject extends Error {}
const hasKeys = (
  o: Record<string, unknown>,
  req: string[],
  opt: string[] = [],
) =>
  req.every((k) => Object.hasOwn(o, k)) &&
  Object.keys(o).every((k) => req.includes(k) || opt.includes(k));
const abortedMsg = (d: AbortSignal) =>
  d.aborted
    ? "Timed out while receiving settings."
    : "Settings transfer was cancelled.";

export function decodeSettingsReply(bytes: Uint8Array): Reply | undefined {
  if (bytes.length > MESSAGE_BYTES) return undefined;
  const end = Buffer.from(
    bytes.subarray(0, Math.min(bytes.length, 1024)),
  ).indexOf(10);
  if (end < 0) return undefined;
  let parsed: unknown;
  try {
    const line = UTF8.decode(bytes.subarray(0, end));
    if (!line.startsWith(settingsPrefix)) return undefined;
    parsed = parseJsonWithUniqueNames(line.slice(settingsPrefix.length));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return undefined;
  const v = parsed as Record<string, unknown>;
  const piece = bytes.subarray(end + 1);
  if (typeof v.error === "string") {
    if (
      !hasKeys(v, ["error"], ["files"]) ||
      !Object.hasOwn(SETTINGS_ERRORS, v.error) ||
      piece.length
    )
      return undefined;
    if (v.files === undefined) return { error: v.error, files: [] };
    if (
      !Array.isArray(v.files) ||
      v.files.length > 10 ||
      !v.files.every((x) => typeof x === "string")
    )
      return undefined;
    return { error: v.error, files: v.files.map(sec.redactPathSecrets) };
  }
  const { commit, branch, digest: sum, size } = v;
  if (
    typeof commit !== "string" ||
    !COMMIT_SHA.test(commit) ||
    typeof branch !== "string" ||
    !BRANCH_REF.test(branch)
  )
    return undefined;
  if (v.same === true)
    return hasKeys(v, ["commit", "branch", "same"]) && !piece.length
      ? { same: true, commit, branch }
      : undefined;
  if (
    !hasKeys(v, ["commit", "branch", "digest", "size"]) ||
    typeof sum !== "string" ||
    !SHA256.test(sum) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > SETTINGS_BUNDLE_BYTES ||
    piece.length <= 0 ||
    piece.length > size
  )
    return undefined;
  return { commit, branch, digest: sum, size, piece };
}

export const exchangeAbort = (
  conn: Pick<MeshExchangeChannel, "exchange">,
  req: Uint8Array,
  signal: AbortSignal,
): Promise<Uint8Array> => {
  const why = () =>
    signal.reason instanceof Error ? signal.reason : new Error("aborted");
  if (signal.aborted) return Promise.reject(why());
  return new Promise((res, rej) => {
    const onAbort = () => rej(why());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => conn.exchange(req, signal))
      .then(res, rej)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
};

export async function receiveBundle(
  conn: Pick<MeshExchangeChannel, "exchange">,
  have: string | undefined,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<
  | { same: true; commit: string; branch: string }
  | { same: false; commit: string; branch: string; body: Buffer }
> {
  let [offset, size, count] = [0, 0, 0];
  let [commit, branch, sum]: Array<string | undefined> = [];
  const pieces: Uint8Array[] = [];
  for (;;) {
    if (signal.aborted) throw new Reject(abortedMsg(deadline));
    if (++count > 64)
      throw new Reject("The other device sent too many reply pieces.");
    let raw: Uint8Array;
    try {
      raw = await exchangeAbort(
        conn,
        encodeSettingsRequest(have, offset, commit, sum),
        signal,
      );
    } catch {
      throw new Reject(
        signal.aborted
          ? abortedMsg(deadline)
          : "Connection to the other device stopped during transfer.",
      );
    }
    const r = decodeSettingsReply(raw);
    if (!r) throw new Reject(INVALID);
    if ("error" in r)
      throw new Reject(
        r.files.length
          ? `${SETTINGS_ERRORS[r.error]!.replace(/\.$/, "")}: ${r.files.join(", ")}`
          : SETTINGS_ERRORS[r.error]!,
      );
    if ("same" in r) {
      if (have === undefined || r.commit !== have) throw new Reject(MISMATCH);
      if (sec.secretShape(r.branch)) throw new Reject(SECRET);
      return r;
    }
    if (!offset) ({ commit, branch, digest: sum, size } = r);
    else if (
      r.commit !== commit ||
      r.branch !== branch ||
      r.digest !== sum ||
      r.size !== size
    )
      throw new Reject("The settings offer changed during the transfer.");
    if (offset + r.piece.length > size) throw new Reject(BIG);
    pieces.push(r.piece);
    if ((offset += r.piece.length) < size) continue;
    const body = Buffer.concat(pieces);
    if (body.length !== size || digest(body) !== sum)
      throw new Reject("Received settings bundle digest does not match.");
    return { same: false as const, commit, branch, body };
  }
}
