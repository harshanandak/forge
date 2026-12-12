import {
  decodeFieldReportBatch as decodeBatch,
  MAX_BATCH_BYTES,
  type FieldReportRow,
  type FieldReportUsage,
} from "../../field-reports/src/contract.ts";
import { buildFieldReportBatch as buildBatch } from "../blocks/report/export.ts";
import { record } from "../surface/dispatch.ts";
import {
  sharingTimestamp,
  validSharingDay,
  wireFingerprinter,
  wireInstallId,
} from "./report-sharing.ts";
export interface FrozenBatch {
  readonly version: 1;
  readonly day: number;
  readonly body: string;
  readonly digest: string;
}
export type FrozenDay = {
  day: number;
  rows: Omit<FieldReportRow, "line">[];
  usage?: FieldReportUsage;
};
const encoder = new TextEncoder();
export function parseFrozenBatch(value: unknown): FrozenBatch | undefined {
  const fields = record(value);
  const { version, day, body, digest } = fields ?? {};
  if (
    !fields ||
    Object.keys(fields).length !== 4 ||
    version !== 1 ||
    !validSharingDay(day) ||
    typeof body !== "string" ||
    Buffer.byteLength(body) > MAX_BATCH_BYTES ||
    typeof digest !== "string" ||
    !/^[0-9a-f]{64}$/u.test(digest)
  )
    return undefined;
  return { version: 1, day, body, digest };
}
export async function validateFrozenBatch(
  value: unknown,
  now: number,
): Promise<FrozenBatch | undefined> {
  const frozen = parseFrozenBatch(value);
  if (!frozen) return undefined;
  try {
    const decoded = await decodeBatch(encoder.encode(frozen.body), now);
    const exact =
      decoded.body === frozen.body &&
      decoded.digest === frozen.digest &&
      decoded.batch.day === sharingTimestamp(frozen.day).slice(0, 10);
    return exact ? frozen : undefined;
  } catch {
    return undefined;
  }
}
export async function buildFrozenCandidate(
  install: Parameters<typeof wireInstallId>[0],
  entry: FrozenDay,
  now: number,
): Promise<FrozenBatch | undefined> {
  try {
    const fingerprintFor = wireFingerprinter(install, entry.day);
    const day = sharingTimestamp(entry.day).slice(0, 10);
    const reports = entry.rows.map((row) => ({
      ...row,
      fingerprint: fingerprintFor(row.fingerprint),
    }));
    const built = await buildBatch(
      {
        installId: wireInstallId(install, entry.day),
        day,
        reports,
        ...(entry.usage ? { usage: entry.usage } : {}),
      },
      now,
    );
    if (built.rejectedRows.length) return undefined;
    const { body, digest } = built;
    return { version: 1, day: entry.day, body, digest };
  } catch {
    return undefined;
  }
}
