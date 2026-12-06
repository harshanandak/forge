import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface V3Measurement {
  operation: string;
  size: number;
  sqlWrites: number;
  kvWrites: number;
  reads: number;
  kvGets: number;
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
const output = (size: number) => join(directory, `v3-cost-${size}.json`);
const v3Base = process.env.CLOUD_BASE!;
const v3Project = process.env.FORGE_CLOUD_PROJECT!;
const v3Sizes = [50, 200];
const v3Core = [
  "issue.create",
  "issue.update",
  "issue.claim",
  "issue.claim.replay",
  "checkpoint",
];

if (process.argv[2] === "report") {
  const results = v3Sizes.flatMap(
    (size) => JSON.parse(readFileSync(output(size), "utf8")) as V3Measurement[],
  );
  const names = [...new Set(results.map((r) => r.operation))];
  for (const operation of v3Core)
    assert.ok(names.includes(operation), `${operation} was not measured`);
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
  assert.match(v3Base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const actor = { kind: "agent", id: "v3-cost" };
  const device = "v3-cost-device";
  let sequence = 0;
  let token = "";
  const results: V3Measurement[] = [];

  async function call(
    route: string,
    body: unknown,
    extra: Record<string, string> = {},
  ) {
    const started = performance.now();
    const response = await fetch(`${v3Base}/p/${v3Project}/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-conformance-project": v3Project,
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
    assert.equal(response.status, 200, `${operation} HTTP ${response.status}`);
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
    results.push(row);
    console.log(`V3_COST ${JSON.stringify(row)}`);
    writeFileSync(output(size), JSON.stringify(results, null, 2));
    return reply.result ?? reply.value;
  }
  async function measure(
    operation: string,
    route: string,
    body: unknown,
    extra: Record<string, string> = {},
  ): Promise<unknown> {
    const { response, reply, wallMs } = await call(route, body, extra);
    return record(operation, response, reply, wallMs);
  }

  const provisioned = await call("test-v3", {});
  assert.equal(provisioned.response.status, 200);
  assert.equal(provisioned.reply.ok, true);
  const issued = await call("devices", {
    device,
    session: "v3-cost-session",
    ttlMs: 3_600_000,
  });
  assert.equal(issued.response.status, 200);
  assert.equal(issued.reply.ok, true);
  token = (issued.reply.value as { token: string }).token;
  assert.equal(typeof token, "string");
  const bearer = { authorization: `Bearer ${token}` };
  const created: string[] = [];
  for (let index = 0; index < size; index++) {
    const seeded = await call(
      "command",
      {
        requestId: `seed-${index + 1}`,
        op: "issue.create",
        input: { title: `v3 cost seed ${index + 1}` },
        context: { actor },
      },
      bearer,
    );
    assert.equal(seeded.response.status, 200);
    assert.equal(seeded.reply.ok, true);
    created.push((seeded.reply.result as { id: string }).id);
  }
  assert.equal(created.length, size);

  const made = (await measure(
    "issue.create",
    "command",
    {
      requestId: `cost-${++sequence}`,
      op: "issue.create",
      input: { title: "Measured create" },
      context: { actor },
    },
    bearer,
  )) as { id: string };
  assert.equal(typeof made.id, "string");
  const setup = await call(
    "command",
    {
      requestId: `cost-${++sequence}`,
      op: "issue.claim",
      input: { id: created[0], ttlSeconds: 600 },
      context: { actor, session: { id: "v3-cost-session" } },
    },
    bearer,
  );
  assert.equal(setup.response.status, 200);
  assert.equal(setup.reply.ok, true);
  const held = setup.reply.result as { generation: number };
  const revised = (await measure(
    "issue.update",
    "command",
    {
      requestId: `cost-${++sequence}`,
      op: "issue.update",
      input: { id: created[0], expectRevision: 1, title: "Measured update" },
      context: {
        actor,
        session: { id: "v3-cost-session" },
        leaseGeneration: held.generation,
      },
    },
    bearer,
  )) as { revision: number };
  assert.equal(revised.revision, 2);
  const granted = (await measure(
    "issue.claim",
    "command",
    {
      requestId: `cost-${++sequence}`,
      op: "issue.claim",
      input: { id: created[1], ttlSeconds: 600 },
      context: { actor, session: { id: "v3-cost-session" } },
    },
    bearer,
  )) as { generation: number };
  assert.equal(granted.generation, 1);
  const replayed = await call(
    "command",
    {
      requestId: `cost-${sequence}`,
      op: "issue.claim",
      input: { id: created[1], ttlSeconds: 600 },
      context: { actor, session: { id: "v3-cost-session" } },
    },
    bearer,
  );
  assert.equal(replayed.response.status, 200);
  assert.equal(replayed.reply.ok, true);
  assert.deepEqual(replayed.reply.result, granted);
  record(
    "issue.claim.replay",
    replayed.response,
    replayed.reply,
    replayed.wallMs,
  );

  const owner = {
    "X-Forge-Owner": device,
    "X-Forge-Owner-Expires": String(Date.now() + 3_600_000),
  };
  const holder = { actor, session: { id: "v3-cost-raw" } };
  const subject = `v3-cost-raw-${size}`;
  const rawClaim = await call(
    "test-v3/claim",
    {
      subject,
      holder,
      ttlMs: 600_000,
      requestId: `cost-${++sequence}`,
    },
    owner,
  );
  if (rawClaim.response.status === 404) {
    for (const operation of ["claim", "renew", "release"])
      console.log(`SKIP v3 ${operation}: the test route answered 404`);
  } else {
    const lease = record(
      "claim",
      rawClaim.response,
      rawClaim.reply,
      rawClaim.wallMs,
    ) as { generation: number };
    assert.ok(Number.isSafeInteger(lease.generation));
    const renewed = (await measure(
      "renew",
      "test-v3/renew",
      {
        subject,
        holder,
        generation: lease.generation,
        ttlMs: 900_000,
        requestId: `cost-${++sequence}`,
      },
      owner,
    )) as { generation: number };
    assert.ok(Number.isSafeInteger(renewed.generation));
    await measure(
      "release",
      "test-v3/release",
      {
        subject,
        holder,
        generation: renewed.generation,
        requestId: `cost-${++sequence}`,
      },
      owner,
    );
  }
  await measure("checkpoint", "test-v3/checkpoint", {});
  console.log(
    `PASS v3 cost: ${size} source issues, ${results.length} measured operations`,
  );
}
