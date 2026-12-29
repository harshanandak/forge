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

export function streamSender({
  http,
  key,
  credentials,
  now,
  signal,
}: Options): Sender {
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
    const items = batch?.map(
      ({ device: _device, author: _author, ...item }) => item,
    );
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
    if (
      status === 409 &&
      batch?.length === 1 &&
      batch[0]?.kind === "record" &&
      value.ok === false &&
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "REVISION_CONFLICT" &&
      "revision" in error &&
      typeof error.revision === "number" &&
      Number.isSafeInteger(error.revision) &&
      error.revision >= 0 &&
      "body" in error &&
      (error.body === null || typeof error.body === "string") &&
      !carriesToken(error.body, token)
    )
      throw new RevisionConflict(error.revision, error.body);
    if (
      status === 400 &&
      error &&
      typeof error === "object" &&
      "message" in error &&
      error.message === EPOCH_CHANGED
    )
      throw new Error(error.message);
    if (status !== 200 || value.ok !== true)
      throw new ForgeFailure({
        code: "UNAVAILABLE",
        message: "Home refused stream request or gave no usable answer",
        retry: status >= 500 ? (batch ? "reconcile_first" : "safe") : "never",
      });
    return value.value;
  }
  return {
    async epoch() {
      const page = await request();
      if (
        page &&
        typeof page === "object" &&
        "next" in page &&
        page.next &&
        typeof page.next === "object" &&
        "epoch" in page.next &&
        typeof page.next.epoch === "string" &&
        page.next.epoch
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
