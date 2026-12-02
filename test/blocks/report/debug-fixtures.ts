import { expect } from "bun:test";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { type open, readDeviceReport, type reportFixture } from "./fixtures.ts";
import { fingerprint, namespace } from "./probes.ts";

export const bundleKey = (key: string) => `bundle/${key}`;

export async function setLevel(
  cli: Awaited<ReturnType<typeof open>>["cli"],
  level: "debug" | "local",
  noun = "report",
) {
  const args = [noun, "configure", "--input"];
  const first = await cli([...args, JSON.stringify({ level })]);
  const approval = approvalReply(first.envelope);
  const result = await cli([...args, JSON.stringify({ level, approval })]);
  expect(result.envelope).toMatchObject({ ok: true, result: { level } });
}

export const savedReport = (
  f: Pick<ReturnType<typeof reportFixture>, "device">,
  key = fingerprint,
) => readDeviceReport(f.device, namespace, key);

export function latest(
  saved: Awaited<ReturnType<typeof savedReport>>,
  key = fingerprint,
) {
  return saved.rows.find(({ key: rowKey }) => rowKey === bundleKey(key));
}
