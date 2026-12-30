import { carriesToken } from "../adapters/http/index.ts";
import { ForgeFailure } from "../contract/failure.ts";
import {
  EPOCH_CHANGED,
  RevisionConflict,
  type StreamItem,
  type StreamReceipt,
} from "../contract/stream.ts";
import type { CloudHttp } from "../ports/cloud-http.ts";
import { resolveCredential } from "./cloud-credential.ts";
import type { CloudLeaseOptions } from "./cloud-state-client.ts";
import type { Sender } from "./stream-outbox.ts";

type Options = Omit<CloudLeaseOptions, "http"> & {
  http: Pick<CloudHttp, "origin" | "project" | "stream">;
};

const WAIT_CONFLICTS = new Set([
  "The project is held for migration",
  "The restored project is stopped",
  "The project is stopped",
]);

export function streamSender({
  http,
  key: credential,
  credentials,
  now,
  signal,
}: Options): Sender {
  const key = { ...credential };
  async function request(
    expectedEpoch?: string,
    batch?: readonly StreamItem[],
  ) {
    if (http.origin !== key.origin || http.project !== key.project)
      throw new Error(
        "Stream credential belongs to a different origin or project",
      );
    const { device, token } = await resolveCredential(credentials, key, now());
    if (batch?.some((item) => item.device !== device))
      throw new Error("Stream credential belongs to a different device");
    const items = batch?.map(({ device: _device, ...item }) => item);
    const { status, value } = await http.stream(
      token,
      batch ? "append" : "read",
      batch ? { expectedEpoch, items } : {},
      signal,
    );
    if (status === 401)
      throw new Error("Stream token revoked or expired; sign in again");
    if (status === 403)
      throw new Error(
        "Stream token lacks permission; use a writable device token",
      );
    const error = value.error;
    const errorRecord =
      error && typeof error === "object"
        ? (error as Record<string, unknown>)
        : undefined;
    const code = errorRecord?.code;
    const message = errorRecord?.message;
    if (
      status === 409 &&
      batch?.length === 1 &&
      batch[0]?.kind === "record" &&
      value.ok === false &&
      code === "REVISION_CONFLICT" &&
      typeof errorRecord?.revision === "number" &&
      Number.isSafeInteger(errorRecord.revision) &&
      errorRecord.revision >= 0 &&
      (errorRecord.body === null || typeof errorRecord.body === "string") &&
      !carriesToken(errorRecord.body, token)
    )
      throw new RevisionConflict(errorRecord.revision, errorRecord.body);
    if (
      status === 409 &&
      value.ok === false &&
      code === "INPUT_CONFLICT" &&
      typeof message === "string" &&
      WAIT_CONFLICTS.has(message)
    )
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message,
        retry: "safe",
      });
    if (
      status === 503 &&
      value.ok === false &&
      code === "STORAGE_LIMIT_EXCEEDED"
    )
      throw new ForgeFailure({
        code: "STORAGE_LIMIT_EXCEEDED",
        message:
          typeof message === "string" &&
          message &&
          !carriesToken(message, token)
            ? message
            : "Home stream storage is full",
        retry: "never",
      });
    if (
      status === 400 &&
      value.ok === false &&
      code === "INPUT_INVALID" &&
      message === EPOCH_CHANGED
    )
      throw new Error(EPOCH_CHANGED);
    if (status === 400 && value.ok === false && code === "INPUT_INVALID")
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message:
          typeof message === "string" &&
          message &&
          !carriesToken(message, token)
            ? message
            : "Home rejected stream edit as invalid",
        retry: "never",
      });
    if (status !== 200 || value.ok !== true)
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "Home refused stream request or gave no usable answer",
        retry: status >= 500 ? (batch ? "reconcile_first" : "safe") : "never",
      });
    return value.value;
  }
  return {
    origin: key.origin,
    project: key.project,
    async epoch() {
      const page = await request();
      if (
        page &&
        typeof page === "object" &&
        "next" in page &&
        page.next &&
        typeof page.next === "object" &&
        "epoch" in page.next &&
        typeof page.next.epoch === "string"
      )
        return page.next.epoch;
      throw new Error("Missing home epoch");
    },
    async appendIfEpoch(epoch, items) {
      const result = await request(epoch, items);
      if (!Array.isArray(result)) throw new Error("Missing home receipts");
      return result as StreamReceipt[];
    },
  };
}
