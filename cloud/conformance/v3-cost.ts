import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scopeRequestId } from "../src/issue-request-id.ts";
import { bucketCountOf, bucketOf } from "../src/v3-store.ts";

interface V3Measurement {
  operation: string;
  size: number;
  sqlWrites: number;
  kvWrites: number;
  reads: number;
  kvGets: number;
  r2Gets: number;
  r2Puts: number;
  wallMs: number;
}
interface V3Reply {
  ok: boolean;
  op?: string;
  status?: string;
  result?: unknown;
  value?: unknown;
  error?: { code?: string };
}
const directory = process.env.RUNNER_TEMP!;
const v3Phases = ["sql", "r2"] as const;
const output = (size: number, phase: string) =>
  join(directory, `v3-cost-${size}-${phase}.json`);
const v3Base = process.env.CLOUD_BASE!;
const v3Project = process.env.FORGE_CLOUD_PROJECT!;
const MAX_RESTORE_WRITES = 14;
const MAX_CHECKPOINT_WRITES = 70;
const v3Sizes = [1000, 8000];
const v3Core = [
  "issue.create",
  "issue.update",
  "issue.claim",
  "issue.claim.replay",
  "checkpoint.bucket-doubling",
  "checkpoint.ordinary",
  "worst.checkpoint",
];

if (process.argv[2] === "report") {
  const results = v3Sizes.flatMap((size) =>
    v3Phases.flatMap(
      (phase) =>
        JSON.parse(
          readFileSync(output(size, phase), "utf8"),
        ) as V3Measurement[],
    ),
  );
  const names = [...new Set(results.map((r) => r.operation))];
  for (const operation of v3Core)
    assert.ok(names.includes(operation), `${operation} was not measured`);
  const v3R2 = [
    "export.r2",
    "restore.r2",
    "promote.r2",
    "resume.r2",
    "checkpoint.r2",
    "read.r2",
  ];
  for (const operation of v3R2)
    assert.ok(names.includes(operation), `${operation} was not measured`);
  for (const row of results.filter((r) => r.operation === "export.r2"))
    assert.equal(
      row.r2Puts,
      1,
      `export.r2 put ${row.r2Puts} at size ${row.size}`,
    );
  for (const row of results.filter((r) => r.operation === "restore.r2"))
    assert.equal(
      row.r2Puts,
      0,
      `restore.r2 put ${row.r2Puts} at size ${row.size}`,
    );
  const fits = names.map((operation) => {
    const points = results
      .filter((r) => r.operation === operation)
      .sort((a, b) => a.size - b.size);
    assert.equal(points.length, v3Sizes.length);
    const [a, b] = points as [V3Measurement, V3Measurement];
    const fit = (pick: (row: V3Measurement) => number) => {
      const perRecord = (pick(b) - pick(a)) / (b.size - a.size);
      return {
        fixed: pick(a) - perRecord * a.size,
        perRecord,
        points: points.length,
      };
    };
    return {
      operation,
      writes: fit((row) => row.sqlWrites + row.kvWrites),
      reads: fit((row) => row.reads),
      r2Gets: fit((row) => row.r2Gets),
      r2Puts: fit((row) => row.r2Puts),
      wallMs: fit((row) => row.wallMs),
    };
  });
  console.log(`V3_COST_FIT ${JSON.stringify(fits)}`);
  writeFileSync(
    join(directory, "v3-cost.json"),
    JSON.stringify({ results, fits }, null, 2),
  );
} else {
  const size = Number(process.argv[2]);
  assert.ok(v3Sizes.includes(size));
  const phase = process.argv[3] as (typeof v3Phases)[number];
  assert.ok(v3Phases.includes(phase), "phase must be sql or r2");
  assert.match(v3Base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const actor = { kind: "agent", id: "v3-cost" };
  const device = "v3-cost-device";
  let sequence = 0;
  const results: V3Measurement[] = [];

  function logWorkerdMem(step: string): void {
    if (phase !== "r2") return;
    let best: { pid: number; vmRssKb: number; vmHwmKb: number } | undefined;
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        if (readFileSync(`/proc/${entry}/comm`, "utf8").trim() !== "workerd")
          continue;
        const status = readFileSync(`/proc/${entry}/status`, "utf8");
        const hwm = /^VmHWM:\s*(\d+)\s*kB$/m.exec(status);
        const rss = /^VmRSS:\s*(\d+)\s*kB$/m.exec(status);
        if (hwm === null || rss === null) continue;
        const vmHwmKb = Number(hwm[1]);
        const vmRssKb = Number(rss[1]);
        if (best === undefined || vmHwmKb > best.vmHwmKb)
          best = { pid: Number(entry), vmRssKb, vmHwmKb };
      } catch {
        continue;
      }
    }
    if (best !== undefined)
      console.log(
        `V3_COST_MEM ${JSON.stringify({ phase, size, step, ...best })}`,
      );
  }

  async function call(
    route: string,
    body: unknown,
    extra: Record<string, string> = {},
    project = v3Project,
  ) {
    const started = performance.now();
    const response = await fetch(`${v3Base}/p/${project}/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-conformance-project": project,
        "x-conformance-v3": "1",
        ...extra,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const wallMs = Math.round(performance.now() - started);
    const reply = (await response.json()) as V3Reply;
    return { response, reply, wallMs };
  }
  function record(
    operation: string,
    response: Response,
    reply: V3Reply,
    wallMs: number,
  ): unknown {
    assert.equal(
      response.status,
      200,
      `${operation} HTTP ${response.status} ${JSON.stringify(reply.error ?? { ok: reply.ok })}`,
    );
    assert.equal(
      reply.ok,
      true,
      `${operation} ${reply.error?.code ?? "not ok"}`,
    );
    const metric = (name: string) => {
      const raw = response.headers.get(`x-cloud-${name}`);
      assert.match(raw ?? "", /^\d+$/);
      return Number(raw);
    };
    const row: V3Measurement = {
      operation,
      size,
      sqlWrites: metric("sql-writes"),
      kvWrites: metric("kv-writes"),
      reads: metric("sql-reads"),
      kvGets: metric("kv-gets"),
      r2Gets: metric("r2-gets"),
      r2Puts: metric("r2-puts"),
      wallMs,
    };
    for (const value of [
      row.sqlWrites,
      row.kvWrites,
      row.reads,
      row.kvGets,
      row.wallMs,
    ])
      assert.ok(Number.isSafeInteger(value) && value >= 0);
    if (operation.startsWith("checkpoint."))
      assert.ok(
        row.sqlWrites + row.kvWrites <= MAX_CHECKPOINT_WRITES,
        `${operation} wrote ${row.sqlWrites}+${row.kvWrites}`,
      );
    results.push(row);
    console.log(`V3_COST ${JSON.stringify(row)}`);
    logWorkerdMem(operation);
    writeFileSync(output(size, phase), JSON.stringify(results, null, 2));
    return reply.result ?? reply.value;
  }
  async function measure(
    operation: string,
    route: string,
    body: unknown,
    extra: Record<string, string> = {},
    project = v3Project,
  ): Promise<unknown> {
    const { response, reply, wallMs } = await call(route, body, extra, project);
    return record(operation, response, reply, wallMs);
  }

  async function postEmpty(
    project: string,
    route: string,
    extra: Record<string, string> = {},
  ) {
    const started = performance.now();
    const response = await fetch(`${v3Base}/p/${project}/${route}`, {
      method: "POST",
      headers: {
        "x-conformance-project": project,
        "x-conformance-v3": "1",
        ...extra,
      },
      signal: AbortSignal.timeout(120_000),
    });
    const wallMs = Math.round(performance.now() - started);
    const reply = (await response.json()) as V3Reply;
    return { response, reply, wallMs };
  }
  async function ownerCall(
    path: string,
    form?: Record<string, string>,
    cookie?: string,
    project?: string,
  ) {
    const origin = new URL(v3Base).origin;
    const response = await fetch(`${v3Base}${path}`, {
      method: form === undefined ? "GET" : "POST",
      redirect: "manual",
      headers: {
        ...(form === undefined
          ? {}
          : { "content-type": "application/x-www-form-urlencoded", origin }),
        ...(cookie === undefined ? {} : { cookie }),
        ...(project === undefined
          ? {}
          : {
              "x-conformance-project": project,
              "x-conformance-v3": "1",
            }),
      },
      ...(form === undefined
        ? {}
        : { body: new URLSearchParams(form).toString() }),
      signal: AbortSignal.timeout(20_000),
    });
    return {
      status: response.status,
      text: await response.text(),
      headers: response.headers,
    };
  }
  async function approveOwner(
    approval: { approval: string; url: string },
    project: string,
  ) {
    const page = await ownerCall(approval.url, undefined, undefined, project);
    assert.equal(page.status, 200);
    const csrf = /^__Host-forge_promote=([^;]+)/.exec(
      page.headers.get("set-cookie") ?? "",
    )?.[1];
    assert.equal(typeof csrf, "string");
    const cookie = `__Host-forge_promote=${csrf}`;
    const preview = await ownerCall(
      "/promote-approval",
      { csrf: csrf!, id: approval.approval },
      cookie,
      project,
    );
    assert.equal(preview.status, 200);
    const ticket =
      /action="\/promote-approval\/approve">[^]*?name="ticket" value="([^"]+)"/.exec(
        preview.text,
      )?.[1];
    assert.equal(typeof ticket, "string");
    const decision = await ownerCall(
      "/promote-approval/approve",
      { csrf: csrf!, ticket: ticket!, confirm: "yes" },
      cookie,
      project,
    );
    assert.equal(decision.status, 302);
    const location = decision.headers.get("location") ?? "";
    const state = new URL(location).searchParams.get("s") ?? "";
    assert.notEqual(state, "");
    const bind = (decision.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(bind.startsWith("__Host-forge_promote_"));
    const callback = await ownerCall(
      `/callback?${new URLSearchParams({ state, code: "owner" })}`,
      undefined,
      bind,
      project,
    );
    assert.equal(callback.status, 200);
  }

  const created = Array.from(
    { length: size },
    (_value, index) => `work-${index + 1}`,
  );
  if (phase === "sql") {
    const seeded = await call("test-v3/seed", { size });
    assert.equal(seeded.response.status, 200);
    assert.equal(seeded.reply.ok, true);
    console.log(
      `V3_COST_SEED ${JSON.stringify({ size, ...(seeded.reply.value as object) })}`,
    );
    const issued = await call("devices", {
      device,
      session: "v3-cost-session",
      ttlMs: 3_600_000,
    });
    assert.equal(issued.response.status, 200);
    assert.equal(issued.reply.ok, true);
    const token = (issued.reply.value as { token: string }).token;
    assert.equal(typeof token, "string");
    const bearer = { authorization: `Bearer ${token}` };

    await measure("checkpoint.bucket-doubling", "test-v3/checkpoint", {});
    const view = await fetch(`${v3Base}/p/${v3Project}/test-v3`, {
      headers: {
        "x-conformance-project": v3Project,
        "x-conformance-v3": "1",
      },
      signal: AbortSignal.timeout(120_000),
    });
    assert.equal(view.status, 200);
    const root = (await view.json()) as {
      value: Parameters<typeof bucketCountOf>[0];
    };
    const buckets = bucketCountOf(root.value);
    const tokenId = (issued.reply.value as { id: string }).id;
    assert.equal(typeof tokenId, "string");
    const used = new Set([created[2]!]);
    const ordinaryBuckets = Math.min(13, Math.max(1, buckets - 1));
    const worstBuckets = Math.min(15, buckets);
    async function workload(number: number, limit: number, prefix: string) {
      const fallback = bucketOf("record", `r${number}`, buckets);
      const touched = new Set([fallback]);
      function reserve(...ordinals: number[]) {
        const next = new Set([...touched, ...ordinals]);
        if (next.size !== Math.min(limit, touched.size + ordinals.length))
          return false;
        for (const ordinal of ordinals) touched.add(ordinal);
        return true;
      }
      function issue(update: boolean) {
        const id = created.find(
          (key, index) =>
            !used.has(key) &&
            reserve(
              bucketOf("lease", `issue:${key}`, buckets),
              ...(update ? [bucketOf("record", `r${index + 1}`, buckets)] : []),
            ),
        );
        assert.ok(id);
        used.add(id);
        return id;
      }
      const first = issue(true);
      const second = issue(false);
      const subject = created
        .map((id) => `v3-cost-raw-${number}-${id}`)
        .find((key) => reserve(bucketOf("lease", key, buckets)));
      assert.ok(subject);
      const targets = Array.from({ length: buckets }, (_, i) => i)
        .filter((i) => !touched.has(i))
        .slice(0, limit - touched.size);
      function choose(family: "command" | "lease", claim = false) {
        const outcome = targets.shift() ?? fallback;
        const witness = claim ? (targets.shift() ?? fallback) : undefined;
        const tag = ++sequence;
        for (let i = 0; i < 100_000; i++) {
          const raw = `cost-${tag}-${i}`;
          const scoped = scopeRequestId(
            family,
            family === "command"
              ? ["token", tokenId, device]
              : ["owner", device, device],
            raw,
          );
          if (
            bucketOf("outcome", scoped, buckets) === outcome &&
            (witness === undefined ||
              bucketOf("witness", scoped, buckets) === witness)
          )
            return raw;
        }
        assert.fail(
          `No request id for ${family} buckets ${outcome}/${witness}`,
        );
      }
      const made = (await measure(
        prefix + "issue.create",
        "command",
        {
          requestId: choose("command"),
          op: "issue.create",
          input: { title: "Measured create" },
          context: { actor },
        },
        bearer,
      )) as { id: string };
      assert.equal(typeof made.id, "string");
      assert.equal(made.id, `work-${number}`);
      const setup = await call(
        "command",
        {
          requestId: choose("command", true),
          op: "issue.claim",
          input: { id: first, ttlSeconds: 600 },
          context: { actor, session: { id: "v3-cost-session" } },
        },
        bearer,
      );
      assert.equal(setup.response.status, 200);
      assert.equal(setup.reply.ok, true);
      const held = setup.reply.result as { generation: number };
      const revised = (await measure(
        prefix + "issue.update",
        "command",
        {
          requestId: choose("command"),
          op: "issue.update",
          input: { id: first, expectRevision: 1, title: "Measured update" },
          context: {
            actor,
            session: { id: "v3-cost-session" },
            leaseGeneration: held.generation,
          },
        },
        bearer,
      )) as { revision: number };
      assert.equal(revised.revision, 2);
      const claimId = choose("command", true);
      const granted = (await measure(
        prefix + "issue.claim",
        "command",
        {
          requestId: claimId,
          op: "issue.claim",
          input: { id: second, ttlSeconds: 600 },
          context: { actor, session: { id: "v3-cost-session" } },
        },
        bearer,
      )) as { generation: number };
      assert.equal(granted.generation, 1);
      const replayed = await call(
        "command",
        {
          requestId: claimId,
          op: "issue.claim",
          input: { id: second, ttlSeconds: 600 },
          context: { actor, session: { id: "v3-cost-session" } },
        },
        bearer,
      );
      assert.equal(replayed.response.status, 200);
      assert.equal(replayed.reply.ok, true);
      assert.deepEqual(replayed.reply.result, granted);
      record(
        prefix + "issue.claim.replay",
        replayed.response,
        replayed.reply,
        replayed.wallMs,
      );

      const owner = {
        "X-Forge-Owner": device,
        "X-Forge-Owner-Expires": String(Date.now() + 3_600_000),
      };
      const holder = { actor, session: { id: "v3-cost-raw" } };
      const rawClaim = await call(
        "test-v3/claim",
        {
          subject,
          holder,
          ttlMs: 600_000,
          requestId: choose("lease", true),
        },
        owner,
      );
      const lease = record(
        prefix + "claim",
        rawClaim.response,
        rawClaim.reply,
        rawClaim.wallMs,
      ) as { generation: number };
      assert.ok(Number.isSafeInteger(lease.generation));
      const renewed = (await measure(
        prefix + "renew",
        "test-v3/renew",
        {
          subject,
          holder,
          generation: lease.generation,
          ttlMs: 1_500_000,
          requestId: choose("lease"),
        },
        owner,
      )) as { generation: number };
      assert.ok(Number.isSafeInteger(renewed.generation));
      await measure(
        prefix + "release",
        "test-v3/release",
        {
          subject,
          holder,
          generation: renewed.generation,
          requestId: choose("lease"),
        },
        owner,
      );
      assert.equal(targets.length, 0);
      await measure(
        prefix ? "worst.checkpoint" : "checkpoint.ordinary",
        "test-v3/checkpoint",
        {},
      );
      const row = results.at(-1)!;
      return row.sqlWrites + row.kvWrites;
    }
    const ordinary = await workload(size + 1, ordinaryBuckets, "");
    const worst = await workload(size + 2, worstBuckets, "worst.");
    const writesPerBucket = 2 * 2;
    const fixedWrites = ordinary - writesPerBucket * ordinaryBuckets;
    assert.equal(worst, fixedWrites + writesPerBucket * worstBuckets);
  }
  if (phase === "r2") {
    logWorkerdMem("start");
    const exportReply = await postEmpty(v3Project, "export");
    const exported = record(
      "export.r2",
      exportReply.response,
      exportReply.reply,
      exportReply.wallMs,
    ) as {
      pin: string;
      r2Key?: string;
      manifest: { pages: readonly unknown[] };
    };
    assert.equal(typeof exported.pin, "string");
    assert.equal(typeof exported.r2Key, "string");
    assert.ok(
      exported.manifest.pages.length > 10,
      `cost backup pages ${exported.manifest.pages.length}`,
    );
    assert.equal(exportReply.response.headers.get("x-cloud-r2-puts"), "1");
    assert.equal(exportReply.response.headers.get("x-cloud-r2-gets"), "2");
    assert.ok(
      Number(exportReply.response.headers.get("x-cloud-sql-writes")) < 10,
    );

    const target = `v3-cost-restore-${size}`;
    const reference = {
      format: "forge-cloud-portable-r2/1",
      pin: exported.pin,
      r2Key: exported.r2Key,
    };
    const restored = (await measure(
      "restore.r2",
      "restore",
      reference,
      {},
      target,
    )) as {
      verified: boolean;
    };
    assert.equal(restored.verified, true);
    const restoreRow = results.at(-1)!;
    assert.equal(restoreRow.r2Puts, 0);
    assert.equal(restoreRow.r2Gets, 1);
    assert.ok(
      restoreRow.sqlWrites + restoreRow.kvWrites <= MAX_RESTORE_WRITES,
      `restore wrote ${restoreRow.sqlWrites}+${restoreRow.kvWrites}`,
    );
    const duplicate = (await measure(
      "restore.r2.retry",
      "restore",
      reference,
      {},
      target,
    )) as { verified: boolean };
    assert.equal(duplicate.verified, true);
    assert.equal(results.at(-1)!.sqlWrites + results.at(-1)!.kvWrites, 0);
    assert.equal(results.at(-1)!.r2Gets, 2);

    const missing = await fetch(`${v3Base}/p/${target}/status`, {
      headers: {
        "x-conformance-project": target,
        "x-conformance-v3": "1",
        "x-cloud-fault": "portable-missing",
      },
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(missing.status, 503);
    assert.equal(
      ((await missing.json()) as { error?: { code?: string } }).error?.code,
      "PORTABLE_OBJECT_UNAVAILABLE",
    );
    logWorkerdMem("fault.portable-missing.status");

    const tamperedTarget = `${target}-tampered`;
    const tampered = await call(
      "restore",
      reference,
      { "x-cloud-fault": "portable-tamper" },
      tamperedTarget,
    );
    assert.equal(tampered.response.status, 400);
    assert.equal(tampered.reply.error?.code, "RESTORE_INVALID_ROW");
    assert.equal(tampered.response.headers.get("x-cloud-sql-writes"), "0");
    logWorkerdMem("fault.portable-tamper.restore");

    const missingRestore = await call(
      "restore",
      reference,
      { "x-cloud-fault": "portable-missing" },
      `${target}-missing`,
    );
    assert.equal(missingRestore.response.status, 503);
    assert.equal(
      missingRestore.reply.error?.code,
      "PORTABLE_OBJECT_UNAVAILABLE",
    );
    assert.equal(
      missingRestore.response.headers.get("x-cloud-sql-writes"),
      "0",
    );
    logWorkerdMem("fault.portable-missing.restore");

    const tamperedRead = await fetch(`${v3Base}/p/${target}/status`, {
      headers: {
        "x-conformance-project": target,
        "x-conformance-v3": "1",
        "x-cloud-fault": "portable-tamper",
      },
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(tamperedRead.status, 503);
    assert.equal(
      ((await tamperedRead.json()) as { error?: { code?: string } }).error
        ?.code,
      "PORTABLE_OBJECT_UNAVAILABLE",
    );
    logWorkerdMem("fault.portable-tamper.status");

    const issuedTarget = await call(
      "devices",
      { device, session: "v3-cost-restored", ttlMs: 3_600_000 },
      {},
      target,
    );
    assert.equal(issuedTarget.response.status, 200);
    logWorkerdMem("devices.target");
    const targetToken = (issuedTarget.reply.value as { token: string }).token;
    const targetBearer = { authorization: `Bearer ${targetToken}` };
    const approvalReply = await call("promotion", {}, targetBearer, target);
    assert.equal(approvalReply.response.status, 200);
    const approval = approvalReply.reply.value as {
      approval: string;
      url: string;
    };
    await approveOwner(approval, target);
    logWorkerdMem("promote.approve");
    const promoted = (await measure(
      "promote.r2",
      "promote",
      { approval: approval.approval },
      targetBearer,
      target,
    )) as { state: string };
    assert.equal(promoted.state, "promoted");
    const promoteRow = results.at(-1)!;
    assert.ok(
      promoteRow.sqlWrites + promoteRow.kvWrites < 10,
      `promotion wrote ${promoteRow.sqlWrites}+${promoteRow.kvWrites}`,
    );
    const resumeApprovalReply = await call(
      "promotion",
      {},
      targetBearer,
      target,
    );
    assert.equal(resumeApprovalReply.response.status, 200);
    const resumeApproval = resumeApprovalReply.reply.value as {
      approval: string;
      url: string;
    };
    await approveOwner(resumeApproval, target);
    logWorkerdMem("resume.approve");
    const resumed = (await measure(
      "resume.r2",
      "resume",
      { approval: resumeApproval.approval },
      targetBearer,
      target,
    )) as { state: string };
    assert.equal(resumed.state, "resumed");
    const targetClaim = (await measure(
      "claim.r2",
      "command",
      {
        requestId: `cost-${++sequence}`,
        op: "issue.claim",
        input: { id: created[2], ttlSeconds: 600 },
        context: { actor, session: { id: "v3-cost-restored" } },
      },
      targetBearer,
      target,
    )) as { generation: number };
    assert.ok(Number.isSafeInteger(targetClaim.generation));
    const changed = (await measure(
      "update.r2",
      "command",
      {
        requestId: `cost-${++sequence}`,
        op: "issue.update",
        input: { id: created[2], expectRevision: 1, title: "Changed title" },
        context: {
          actor,
          session: { id: "v3-cost-restored" },
          leaseGeneration: targetClaim.generation,
        },
      },
      targetBearer,
      target,
    )) as { revision: number };
    assert.equal(changed.revision, 2);
    const reverted = (await measure(
      "update.r2.revert",
      "command",
      {
        requestId: `cost-${++sequence}`,
        op: "issue.update",
        input: {
          id: created[2],
          expectRevision: 2,
          title: "v3 cost seed 3",
        },
        context: {
          actor,
          session: { id: "v3-cost-restored" },
          leaseGeneration: targetClaim.generation,
        },
      },
      targetBearer,
      target,
    )) as { revision: number };
    assert.equal(reverted.revision, 3);
    await measure("checkpoint.r2", "test-v3/checkpoint", {}, {}, target);
    sequence++;
    const shown = (await measure(
      "read.r2",
      "command",
      {
        requestId: `cost-${sequence}`,
        op: "issue.show",
        input: { id: created[2] },
        context: { actor },
      },
      targetBearer,
      target,
    )) as { id: string; title: string };
    assert.equal(shown.id, created[2]);
    assert.equal(shown.title, "v3 cost seed 3");
    assert.equal(results.at(-1)!.r2Gets, 1);
  }

  console.log(
    `PASS v3 cost: ${size} source issues, ${results.length} measured operations`,
  );
}
