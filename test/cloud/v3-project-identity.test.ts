import { timingSafeEqual } from "node:crypto";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { ForgeFailure } from "../../src/contract/failure.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { bindProjectIdentity } from "../../cloud/src/v3-project-identity.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { guardFixture, newKey, noWrites, probe } from "./v3-project.fixture.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const timeout = 30_000;
const time = Date.parse("2026-12-15T03:00:00.000Z");
const env = { FORGE_CLOUD_PROJECT: "a", FORGE_CLOUD_ID_PREFIX: "forge" };
const identityA = "11111111-2222-4333-8444-555555555555";
const identityB = "66666666-7777-4888-8999-000000000000";
const actor = { kind: "agent", id: "fixture" };
const owner = {
  "X-Forge-Owner": "laptop",
  "X-Forge-Owner-Expires": String(time + 7_200_000),
};

beforeEach(() => setSystemTime(time));
afterEach(() => setSystemTime());

type Fixture = ReturnType<typeof guardFixture>;
type Exported = {
  manifest: { format: string; envelopeDigest?: string };
  pin: string;
  pages: { id: string; body: string }[];
};
type Reply = {
  status: number;
  body: {
    ok?: boolean;
    value?: Exported & Record<string, unknown>;
    error?: { code: string; message: string };
  };
};

async function populated(provisionBody: Record<string, unknown>) {
  const f = guardFixture(env);
  expect((await f.send("provision", provisionBody)).status).toBe(200);
  const create = {
    op: "issue.create",
    requestId: "create",
    input: { title: "Project identity" },
    context: { actor },
  };
  expect((await f.send(`${probe}/command`, create, owner)).status).toBe(200);
  for (let i = 0; i < 8; i++) {
    const reply = await f.send(`${probe}/checkpoint`, {});
    expect(reply.status).toBe(200);
    if (!(reply.body as { value: { more: boolean } }).value.more) break;
  }
  return f;
}

async function exportOver(f: Fixture, identity?: string): Promise<Reply> {
  const response = await f.fetch(
    new Request("https://fixture.example/p/a/export", {
      method: "POST",
      ...(identity === undefined
        ? {}
        : { body: JSON.stringify({ projectIdentity: identity }) }),
    }),
  );
  return {
    status: response.status,
    body: (await response.json()) as Reply["body"],
  };
}

function identityRow(f: Fixture): string | undefined {
  return f.db
    .query<{ identity: string }, []>(
      "SELECT identity FROM cloud_v3_project_identity WHERE id=1",
    )
    .get()?.identity;
}

test(
  "provision binds the project identity and export refuses a different one without writing",
  async () => {
    const f = await populated({ projectIdentity: identityA });
    using _db = f.db;
    expect(
      (await f.send("provision", { projectIdentity: identityA })).status,
    ).toBe(200);
    const reprovision = (await f.send("provision", {
      projectIdentity: identityB,
    })) as {
      status: number;
      body: { error?: { code: string; message: string } };
    };
    expect(reprovision.status).toBe(409);
    expect(reprovision.body.error?.code).toBe("INPUT_CONFLICT");
    expect(reprovision.body.error?.message).not.toContain(identityA);
    expect(reprovision.body.error?.message).not.toContain(identityB);
    const exported = await exportOver(f, identityA);
    expect(exported.status).toBe(200);
    expect(exported.body.value?.manifest.format).toBe("forge-portable/6");
    const effects = f.observeEffects();
    const refused = await exportOver(f, identityB);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("INPUT_CONFLICT");
    expect(refused.body.error?.message).not.toContain(identityA);
    expect(refused.body.error?.message).not.toContain(identityB);
    expect(effects()).toEqual(noWrites);
    expect(identityRow(f)).toBe(identityA);
  },
  timeout,
);

test(
  "an unbound project binds on its first identity-bearing export and then refuses others",
  async () => {
    const f = await populated({});
    using _db = f.db;
    expect((await exportOver(f, identityA)).status).toBe(200);
    const refused = await exportOver(f, identityB);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("INPUT_CONFLICT");
    const provisioned = (await f.send("provision", {
      projectIdentity: identityB,
    })) as {
      status: number;
      body: { error?: { code: string; message: string } };
    };
    expect(provisioned.status).toBe(409);
    expect(provisioned.body.error?.code).toBe("INPUT_CONFLICT");
    expect(
      (await f.send("provision", { projectIdentity: identityA })).status,
    ).toBe(200);
    expect(identityRow(f)).toBe(identityA);
  },
  timeout,
);

test(
  "the empty-body export is byte-identical before and after the identity is bound",
  async () => {
    const f = await populated({});
    using _db = f.db;
    const before = await exportOver(f);
    expect(before.status).toBe(200);
    expect(before.body.value?.manifest.format).toBe("forge-cloud-portable/5");
    expect((await exportOver(f, identityA)).status).toBe(200);
    const after = await exportOver(f);
    expect(after.status).toBe(200);
    expect(JSON.stringify(after.body.value)).toBe(
      JSON.stringify(before.body.value),
    );
  },
  timeout,
);

test(
  "a tampered identity row fails closed as unavailable",
  async () => {
    const f = await populated({ projectIdentity: identityA });
    using _db = f.db;
    expect((await exportOver(f, identityA)).status).toBe(200);
    f.db.run("UPDATE cloud_v3_project_identity SET identity=?", [identityB]);
    for (const identity of [identityA, identityB]) {
      const refused = await exportOver(f, identity);
      expect(refused.status).toBe(503);
      expect(refused.body.error?.code).toBe("UNAVAILABLE");
    }
  },
  timeout,
);

test(
  "the binding survives a restart",
  async () => {
    const f = await populated({});
    using _db = f.db;
    expect((await exportOver(f, identityA)).status).toBe(200);
    f.restart();
    const refused = await exportOver(f, identityB);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("INPUT_CONFLICT");
    expect((await exportOver(f, identityA)).status).toBe(200);
  },
  timeout,
);

test(
  "restore binds the archive identity on the target",
  async () => {
    const source = await populated({});
    using _source = source.db;
    const archive = (await exportOver(source, identityA)).body.value!;
    const target = guardFixture(env);
    using _target = target.db;
    let last: Awaited<ReturnType<Fixture["send"]>> | undefined;
    for (const [page, member] of archive.pages.entries()) {
      last = await target.send(
        "restore",
        {
          page,
          ...member,
          ...(page === 0 ? { manifest: archive.manifest } : {}),
        },
        page === 0 ? { "X-Forge-Manifest-Digest": archive.pin } : {},
      );
      expect(last.status).toBe(200);
    }
    expect(last).toMatchObject({ body: { value: { verified: true } } });
    expect(identityRow(target)).toBe(identityA);
    const db = writableStore(target.storage);
    const seal = target.seal();
    expect(() =>
      bindProjectIdentity(db, seal, seal.scope, identityA),
    ).not.toThrow();
    let conflict: unknown;
    try {
      bindProjectIdentity(db, seal, seal.scope, identityB);
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(ForgeFailure);
    expect((conflict as ForgeFailure).error.code).toBe("INPUT_CONFLICT");
    expect((conflict as ForgeFailure).error.message).not.toContain(identityA);
    expect((conflict as ForgeFailure).error.message).not.toContain(identityB);
  },
  timeout,
);

test(
  "two concurrent first exports bind exactly one identity",
  async () => {
    const f = await populated({});
    using _db = f.db;
    const [a, b] = await Promise.all([
      exportOver(f, identityA),
      exportOver(f, identityB),
    ]);
    const outcomes = [a.status, b.status].sort();
    expect(outcomes).toEqual([200, 409]);
    const loser = a.status === 200 ? b : a;
    expect(loser.body.error?.code).toBe("INPUT_CONFLICT");
    const winner = a.status === 200 ? identityA : identityB;
    const bound = identityRow(f);
    expect(bound).toBe(winner);
    expect((await exportOver(f, winner)).status).toBe(200);
    expect(
      (await exportOver(f, winner === identityA ? identityB : identityA))
        .status,
    ).toBe(409);
  },
  timeout,
);

test("a matching claim after a seal key rotation re-signs the binding so the old key can be dropped", () => {
  const f = guardFixture(env);
  using _db = f.db;
  const db = writableStore(f.storage);
  const scope = { toString: () => "rotated" };
  const [first, second] = [newKey(), newKey()];
  const bind = (keys: Record<string, string>, identity: string) =>
    bindProjectIdentity(db, sealOf(keys, scope), "rotated", identity);
  const code = (run: () => void) => {
    try {
      run();
    } catch (error) {
      return (error as ForgeFailure).error.code;
    }
    return "ok";
  };
  const rotated = { V3_SEAL_KEY: second, V3_SEAL_KEY_PREVIOUS: first };
  bind({ V3_SEAL_KEY: first }, identityA);
  expect(code(() => bind({ V3_SEAL_KEY: second }, identityA))).toBe(
    "UNAVAILABLE",
  );
  expect(code(() => bind(rotated, identityB))).toBe("INPUT_CONFLICT");
  expect(code(() => bind({ V3_SEAL_KEY: second }, identityA))).toBe(
    "UNAVAILABLE",
  );
  expect(code(() => bind(rotated, identityA))).toBe("ok");
  expect(code(() => bind({ V3_SEAL_KEY: second }, identityA))).toBe("ok");
  expect(code(() => bind({ V3_SEAL_KEY: second }, identityB))).toBe(
    "INPUT_CONFLICT",
  );
}, 30_000);

test("a malformed provision identity names the field", async () => {
  const f = guardFixture(env);
  using _db = f.db;
  const refused = await f.send("provision", { projectIdentity: "not-a-uuid" });
  expect(refused).toMatchObject({
    status: 400,
    body: {
      error: {
        code: "INPUT_INVALID",
        message: "projectIdentity must be a valid UUID",
      },
    },
  });
}, 30_000);
