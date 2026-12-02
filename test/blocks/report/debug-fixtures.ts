import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalState } from "../../../src/assembly/state.ts";
import { approvalReply } from "../../fixtures/owner-approval.mjs";
import { type open, readDeviceReport, type reportFixture } from "./fixtures.ts";
import { fingerprint, namespace, ok } from "./probes.ts";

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

export const projectId = "7d7775a5-3784-4869-9eaf-369406fa2a45";
export const replacementId = "cc424fc6-1a83-463b-aa8d-4cde59031fa7";

export async function tracker(
  f: ReturnType<typeof reportFixture>,
  id = projectId,
  earlierComments = 0,
) {
  const root = join(
    f.root,
    id === projectId ? "pinned-tracker" : "other-tracker",
  );
  mkdirSync(join(root, ".forge"), { recursive: true });
  const manifest = join(root, ".forge", "project.json");
  writeFileSync(manifest, JSON.stringify({ schema: 1, id }));
  writeFileSync(
    join(root, ".forge", "config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.config/1",
      blocks: {
        work: {
          source: { builtin: "forge/work" },
          config: { idPrefix: "fixture" },
        },
      },
    }),
  );
  let issue = "";
  let another = "";
  await f.withAssembly(
    async ({ call }) => {
      issue = String(
        ok(await call("issue.create", { title: "Existing issue" })).id,
      );
      another = String(
        ok(await call("issue.create", { title: "Different issue" })).id,
      );
      expect(issue).not.toBe(another);
      expect(ok(await call("issue.show", { id: issue })).title).toBe(
        "Existing issue",
      );
    },
    undefined,
    root,
  );
  const state = new LocalState(join(root, ".forge", "state.sqlite"));
  try {
    const owner = await state.open(earlierComments > 0);
    if (earlierComments > 0) {
      const storedIssue = issue.replace("fixture-", "work-");
      owner!.putMany(
        "forge/work",
        Array.from({ length: earlierComments }, (_, index) => ({
          key: `comment:${storedIssue}:${index + 1}`,
          value: { id: storedIssue, body: "Earlier note" },
          expectRevision: 0,
        })),
        { kind: "human", id: "report-fixture" },
      );
    }
    const row = owner?.get("forge/core-project", "identity");
    expect(row?.value).toMatchObject({ projectId: id });
    const storeId = String((row?.value as { id?: string }).id);
    expect(storeId).toMatch(/^[a-f0-9]{16}$/u);
    return { root, manifest, storeId, issue, another };
  } finally {
    await state.close();
  }
}

export function briefFor(bundle: {
  fingerprint: string;
  revision: number;
}): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(bundle))
    .digest("hex");
  return [
    `Report ${bundle.fingerprint} revision ${bundle.revision} digest ${digest}`,
    "",
    "Recent operations are limited to available local observations.",
    "",
    JSON.stringify(bundle, null, 2),
  ].join("\n");
}
