import { expect, test } from "bun:test";
import { admitReceipt } from "../../cloud/src/receipt-admission.ts";
import type { TrackerItem } from "../../src/generated/types.ts";
import {
  admissionFixture,
  namespace,
  subject,
  type AdmissionFixture,
} from "./receipt-admission.fixture.ts";
import { merge } from "./merge-evidence.fixture.ts";

const id = "work-1";
const close = { id, pr: 490, reason: "Verified delivery" };
const files = (actualFiles: readonly string[]) => ({
  actualFiles,
  expectedFiles: actualFiles,
  filesAt: merge,
});
const revision = (f: AdmissionFixture) =>
  f.owner.get(namespace, subject)!.revision;

async function updateFiles(
  f: AdmissionFixture,
  names: readonly string[],
  requestId: string,
) {
  const response = await f.command(
    {
      id,
      body: "Delivered file fixture",
      expectRevision: revision(f),
      ...files(names),
    },
    "issue.update",
    { requestId },
  );
  expect(response.status).toBe(200);
  const { result } = (await response.json()) as { result: TrackerItem };
  return result;
}

test("stale close revision wins over a replaced delivery link", async () => {
  const f = await admissionFixture();
  try {
    const learned = await updateFiles(f, ["new.ts"], "learning");
    const edited = await updateFiles(f, ["later.ts"], "concurrent");
    f.link(2, "https://github.com/acme/forge/pull/491");
    const before = f.snapshot();
    await expect(
      f.command(close, "issue.close", { closeRevision: learned.revision }),
    ).rejects.toHaveProperty("error.code", "REVISION_CONFLICT");
    await expect(
      f.command(close, "issue.close", { closeRevision: edited.revision }),
    ).rejects.toHaveProperty("error.code", "INPUT_INVALID");
    expect(f.state.calls).toEqual([]);
    expect(f.state.credentials).toBe(0);
    expect(f.snapshot()).toEqual(before);
  } finally {
    f.dbSource.close();
  }
}, 30_000);

test("revision_fenced_close_conflicts_after_github_await", async () => {
  const f = await admissionFixture();
  try {
    const learned = await updateFiles(f, ["new.ts", "old.ts"], "learning");
    expect(learned).toMatchObject(files(["new.ts", "old.ts"]));
    let afterEdit: ReturnType<typeof f.snapshot> | undefined;
    f.state.onRead = async () => {
      const concurrent = await updateFiles(f, ["old.ts"], "concurrent");
      expect(concurrent.revision).toBe(learned.revision + 1);
      afterEdit = f.snapshot();
    };
    const call = { ...f.write, input: close, closeRevision: learned.revision };
    await expect(
      admitReceipt(f.db, f.owner, call, f.ports),
    ).rejects.toHaveProperty("error.code", "REVISION_CONFLICT");
    expect(f.state.prReads).toBe(2);
    expect(f.owner.get(namespace, subject)?.value).toMatchObject({
      status: "open",
      ...files(["old.ts"]),
    });
    const after = f.snapshot();
    expect(after.evidence).toEqual([]);
    expect(after).toEqual(afterEdit!);
  } finally {
    f.dbSource.close();
  }
}, 30_000);

test("guarded close replays a receipt committed during its first policy read", async () => {
  const f = await admissionFixture();
  const policyRead = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    const learned = await updateFiles(f, ["new.ts"], "learning");
    const call = { ...f.write, input: close, closeRevision: learned.revision };
    const pending = admitReceipt(f.db, f.owner, call, {
      ...f.ports,
      mergePolicy: async () => {
        const policy = await f.ports.mergePolicy();
        policyRead.resolve();
        await resume.promise;
        return policy;
      },
    });
    try {
      await policyRead.promise;
      expect(f.state.calls).toEqual([]);
      const committed = await admitReceipt(f.db, f.owner, call, f.ports);
      expect(committed).toMatchObject({
        status: "closed",
        revision: learned.revision + 1,
      });
      const before = f.snapshot();
      expect(before.evidence).toHaveLength(1);
      const githubCalls = f.state.calls.length;
      resume.resolve();
      await expect(pending).resolves.toEqual(committed);
      await expect(
        admitReceipt(
          f.db,
          f.owner,
          { ...call, requestId: "different-close" },
          f.ports,
        ),
      ).rejects.toHaveProperty("error.code", "REVISION_CONFLICT");
      expect(f.state.calls).toHaveLength(githubCalls);
      expect(f.snapshot()).toEqual(before);
    } finally {
      resume.resolve();
      await pending.catch(() => undefined);
    }
  } finally {
    f.dbSource.close();
  }
}, 30_000);

test("guarded_close_replays_exact_receipt_after_a_later_edit", async () => {
  const f = await admissionFixture();
  try {
    const learned = await updateFiles(f, ["new.ts", "old.ts"], "learning");
    const fenced = { closeRevision: learned.revision };
    const response = await f.command(close, "issue.close", fenced);
    expect(response.status).toBe(200);
    const first = await response.text();
    expect(JSON.parse(first) as unknown).toMatchObject({
      result: { status: "closed", ...files(["new.ts", "old.ts"]) },
    });
    expect(f.snapshot().evidence).toHaveLength(1);
    const edited = await updateFiles(f, ["later.ts"], "later-edit");
    expect(edited.revision).toBeGreaterThan(learned.revision + 1);
    const before = f.snapshot();
    const githubCalls = f.state.calls.length;

    expect(await (await f.command(close, "issue.close", fenced)).text()).toBe(
      first,
    );
    const replay = { closeRevision: "replay" };
    expect(await (await f.command(close, "issue.close", replay)).text()).toBe(
      first,
    );
    for (const attempt of [
      () => f.command(close, "issue.close", { closeRevision: edited.revision }),
      () => f.command(close, "issue.close", { ...replay, requestId: "fresh" }),
      () => f.command({ ...close, reason: "Different" }, "issue.close", replay),
      () => f.command(close),
    ]) {
      await expect(attempt()).rejects.toHaveProperty(
        "error.code",
        "INPUT_CONFLICT",
      );
    }

    expect(f.snapshot()).toEqual(before);
    expect(f.state.calls).toHaveLength(githubCalls);
    f.owner.release(namespace, {
      subject,
      holder: f.holder,
      generation: f.lease.generation,
    });
    await expect(
      f.command(close, "issue.close", replay),
    ).rejects.toHaveProperty("error.code", "LEASE_STALE");
  } finally {
    f.dbSource.close();
  }
}, 30_000);

test("issue_links_returns_scoped_delivery_policy_without_writes", async () => {
  const f = await admissionFixture();
  try {
    const before = f.snapshot();
    const legacy = (await (await f.command({ id }, "issue.links")).json()) as {
      result: { records: unknown[] };
    };
    expect(legacy.result).not.toHaveProperty("deliveryPolicy");
    const response = await f.command({ id }, "issue.links", {
      includeDeliveryPolicy: true,
    });
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      result: {
        records: legacy.result.records,
        deliveryPolicy: {
          repository: "acme/forge",
          repositoryId: 42,
          baseBranch: "main",
        },
      },
    });
    f.env.GITHUB_MERGE_POLICY = undefined;
    await expect(
      f.command({ id }, "issue.links", {
        includeDeliveryPolicy: true,
      }),
    ).rejects.toHaveProperty("error.code", "UNAVAILABLE");
    expect(f.state.writeOpens).toBe(0);
    expect(f.state.calls).toEqual([]);
    expect(f.state.credentials).toBe(0);
    expect(f.snapshot()).toEqual(before);
  } finally {
    f.dbSource.close();
  }
}, 30_000);

test("merge policy admission and issue links reject invalid base refs", async () => {
  const f = await admissionFixture();
  try {
    const { digest: _digest, ...policy } = f.f.policy;
    const before = f.snapshot();
    for (const baseBranch of [
      "release..next",
      "release/.next",
      "release/next.lock",
      "release@{next",
      "release next",
      "release/\uD800",
    ]) {
      f.env.GITHUB_MERGE_POLICY = JSON.stringify({ ...policy, baseBranch });
      expect(await f.ports.mergePolicy()).toMatchObject({
        ok: false,
        code: "UNAVAILABLE",
      });
      await expect(
        f.command({ id }, "issue.links", { includeDeliveryPolicy: true }),
      ).rejects.toHaveProperty("error.code", "UNAVAILABLE");
    }
    f.env.GITHUB_MERGE_POLICY = JSON.stringify({
      ...policy,
      baseBranch: "release/next",
    });
    const response = await f.command({ id }, "issue.links", {
      includeDeliveryPolicy: true,
    });
    expect(await response.json()).toMatchObject({
      result: { deliveryPolicy: { baseBranch: "release/next" } },
    });
    expect(f.state.writeOpens).toBe(0);
    expect(f.state.calls).toEqual([]);
    expect(f.state.credentials).toBe(0);
    expect(f.snapshot()).toEqual(before);
  } finally {
    f.dbSource.close();
  }
}, 30_000);

test("close_preconditions_are_restricted_to_their_cloud_commands", async () => {
  const f = await admissionFixture();
  try {
    const before = f.snapshot();
    for (const attempt of [
      () =>
        f.command({ id, withoutReceipt: "manual" }, "issue.close", {
          closeRevision: revision(f),
        }),
      () => f.command(close, "issue.close", { closeRevision: 0 }),
      () => f.command(close, "issue.close", { closeRevision: "2" }),
      () => f.command(close, "issue.close", { includeDeliveryPolicy: true }),
      () => f.command({ id }, "issue.links", { includeDeliveryPolicy: false }),
      () => f.command({ id }, "issue.show", { includeDeliveryPolicy: true }),
    ]) {
      await expect(attempt()).rejects.toHaveProperty(
        "error.code",
        "INPUT_INVALID",
      );
    }
    expect(f.state.writeOpens).toBe(0);
    expect(f.state.calls).toEqual([]);
    expect(f.snapshot()).toEqual(before);
  } finally {
    f.dbSource.close();
  }
}, 30_000);
