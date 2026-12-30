import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { createV3Host, type V3Call } from "../../cloud/src/serve-bridge.ts";
import { bindProjectIdentity } from "../../cloud/src/v3-project-identity.ts";
import { SERVE_ADMIN_APPROVER } from "../../cloud/src/v3-promote.ts";
import type { Portable6 } from "../../cloud/src/v3-portable.ts";
import { sealOf } from "../../cloud/src/v3-seal.ts";
import { digestValue } from "../../src/core/config/pointer.ts";
import { makeDatabase, type TestDatabase } from "./support.ts";

const timeout = 30_000;
const identity = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
const otherIdentity = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const sourceSeal = "A".repeat(43);
const targetSeal = "B".repeat(43);
const secondSeal = "C".repeat(43);
type Host = ReturnType<typeof createV3Host>;
type Page = { id: string; body: string };
type Exported = { manifest: Portable6; pin: string; pages: Page[] };

const admin = (
  db: TestDatabase,
  seal: string,
  route: string,
  method: string,
  body = "",
  manifestDigest?: string,
): V3Call => ({
  project: "proj",
  route,
  state: false,
  body,
  db,
  seal,
  auth: { kind: "admin" },
  now: Date.now(),
  method,
  search: "",
  presented: undefined,
  ...(manifestDigest === undefined ? {} : { manifestDigest }),
});

async function populatedSource(host: Host, db: TestDatabase) {
  const issued = await host.tokens.issue(
    db,
    sourceSeal,
    { device: "laptop", session: "s1", ttlMs: 3_600_000 },
    Date.now(),
  );
  const reply = await host.handler({
    ...admin(
      db,
      sourceSeal,
      "command",
      "POST",
      JSON.stringify({
        requestId: "create",
        op: "issue.create",
        input: { title: "Portable" },
        context: { actor: { kind: "agent", id: "agent-1" } },
      }),
    ),
    auth: {
      kind: "device",
      tokenId: issued.tokenId,
      device: issued.device,
      session: issued.session,
      expiresAt: issued.expiresAt,
    },
    presented: issued.token,
  });
  expect(reply.status).toBe(200);
  await checkpointed(host, db, sourceSeal);
}

async function exported(
  host: Host,
  db: TestDatabase,
  body: string,
  seal = sourceSeal,
) {
  const reply = await host.handler(admin(db, seal, "export", "POST", body));
  expect(reply.status).toBe(200);
  const bodyOf =
    reply.stream === undefined
      ? reply.body
      : await new Response(reply.stream).json();
  return (bodyOf as { value: Exported }).value;
}

async function refused(
  host: Host,
  db: TestDatabase,
  seal: string,
  route: string,
  body: string,
) {
  return host.handler(admin(db, seal, route, "POST", body)).then(
    () => undefined,
    (error: unknown) => error,
  );
}

type LifecycleReply = Awaited<ReturnType<Host["handler"]>>;

async function lifecycle(
  host: Host,
  db: TestDatabase,
  route: string,
  activationDigest: string,
  seal = targetSeal,
): Promise<LifecycleReply> {
  return host.handler(
    admin(db, seal, route, "POST", JSON.stringify({ activationDigest })),
  );
}

async function lifecycleFailure(
  host: Host,
  db: TestDatabase,
  route: string,
  activationDigest: string,
): Promise<unknown> {
  return lifecycle(host, db, route, activationDigest).then(
    () => undefined,
    (error: unknown) => error,
  );
}

function boundIdentity(db: TestDatabase): string | undefined {
  const row = db.get(
    "SELECT identity FROM cloud_v3_project_identity WHERE id=1",
  );
  return typeof row?.identity === "string" ? row.identity : undefined;
}

function committedState(db: TestDatabase): string {
  return JSON.stringify({
    root: db.get("SELECT body, seal FROM cloud_v3_root WHERE id=1"),
    commits: db.all(
      "SELECT sequence, body, mac FROM cloud_v3_commits ORDER BY sequence",
    ),
  });
}

async function deviceCommand(
  host: Host,
  db: TestDatabase,
  token: string,
  body: Record<string, unknown>,
  seal = targetSeal,
) {
  const identity = await host.tokens.authorize(db, seal, token, Date.now());
  return host.handler({
    ...admin(db, seal, "command", "POST", JSON.stringify(body)),
    auth: {
      kind: "device",
      tokenId: identity.tokenId,
      device: identity.device,
      session: identity.session,
      expiresAt: identity.expiresAt,
    },
    presented: token,
  });
}

async function restore(
  host: Host,
  db: TestDatabase,
  archive: Exported,
  seal = targetSeal,
) {
  let last: Awaited<ReturnType<Host["handler"]>> | undefined;
  for (const [page, member] of archive.pages.entries()) {
    last = await host.handler(
      admin(
        db,
        seal,
        "restore",
        "POST",
        JSON.stringify({
          page,
          ...member,
          ...(page === 0 ? { manifest: archive.manifest } : {}),
        }),
        page === 0 ? archive.pin : undefined,
      ),
    );
    if (last.status !== 200) break;
  }
  return last!;
}

async function checkpointed(host: Host, db: TestDatabase, seal: string) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const checkpoint = await host.handler(
      admin(db, seal, "test-v3/checkpoint", "POST", "{}"),
    );
    expect(checkpoint.status).toBe(200);
    if ((checkpoint.body as { value: { more: unknown } }).value.more !== true)
      return;
  }
  throw new Error("checkpoint did not finish");
}

async function verifiedActivation(host: Host, db: TestDatabase, seal: string) {
  const verify = await host.handler(admin(db, seal, "restore/verify", "GET"));
  expect(verify.status).toBe(200);
  return String(
    (verify.body as { value: { activationDigest: unknown } }).value
      .activationDigest,
  );
}

test(
  "serve maintenance never scans or seals plaintext rows with a platform key configured",
  async () => {
    const host = createV3Host({
      env: { CLOUD_KEK_CURRENT: randomBytes(32).toString("base64url") },
    });
    const db = makeDatabase();
    const get = db.get.bind(db);
    let plaintextScans = 0;
    db.get = (sql, params) => {
      if (
        sql ===
          "SELECT 1 FROM cloud_v3_pages WHERE typeof(body)='text' LIMIT 1" ||
        sql ===
          "SELECT 1 FROM cloud_v3_commits WHERE typeof(body)='text' LIMIT 1"
      )
        plaintextScans += 1;
      return get(sql, params);
    };
    try {
      const issued = await host.tokens.issue(
        db,
        sourceSeal,
        { device: "laptop", session: "s1", ttlMs: 3_600_000 },
        Date.now(),
      );
      const logs: string[] = [];
      const log = spyOn(console, "log").mockImplementation(
        (...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        },
      );
      let reply: Awaited<ReturnType<typeof deviceCommand>>;
      try {
        reply = await deviceCommand(
          host,
          db,
          issued.token,
          {
            requestId: "serve-reseal-write",
            op: "issue.create",
            input: { title: "Serve reseal" },
            context: { actor: { kind: "agent", id: "agent-1" } },
          },
          sourceSeal,
        );
      } finally {
        log.mockRestore();
      }
      expect(reply.status).toBe(200);
      const maintenance = logs.find((entry) =>
        entry.includes('"event":"forge.v3.maintenance"'),
      );
      expect(maintenance).toBeDefined();
      expect(
        (JSON.parse(maintenance!) as { duties: { reseal?: unknown } }).duties
          .reseal,
      ).toEqual({ ran: false });
      expect(plaintextScans).toBe(0);
      const rows = db.all("SELECT typeof(body) AS type FROM cloud_v3_commits");
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.type === "text")).toBe(true);
    } finally {
      await host.close();
      db.close();
    }
  },
  timeout,
);

test(
  "forge serve exports forge-portable/6 and restores it on another serve project with its own seal",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    const target = makeDatabase();
    try {
      await populatedSource(host, source);
      const archive = await exported(
        host,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      expect(archive.manifest.format).toBe("forge-portable/6");
      expect(archive.pin).toBe(archive.manifest.envelopeDigest);
      expect(host.sync.info(target, targetSeal)).toBeUndefined();
      const last = await restore(host, target, archive);
      expect(last).toMatchObject({
        status: 200,
        body: { ok: true, value: { verified: true } },
      });
      expect(host.sync.info(target, targetSeal)?.epoch).not.toBe(
        host.sync.info(source, sourceSeal)?.epoch,
      );
      const verify = await host.handler(
        admin(target, targetSeal, "restore/verify", "GET"),
      );
      expect(verify.status).toBe(200);
      expect((verify.body as { value: unknown }).value).toMatchObject({
        envelopeDigest: archive.pin,
        publicDigest: archive.manifest.publicDigest,
        coveredHead: archive.manifest.head,
        pages: archive.manifest.pages,
      });
    } finally {
      await host.close();
      source.close();
      target.close();
    }
  },
  timeout,
);

test(
  "restore verify reports empty and partly staged serve targets without creating a root",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    const target = makeDatabase();
    try {
      const empty = await host.handler(
        admin(target, targetSeal, "restore/verify", "GET"),
      );
      expect(empty.status).toBe(200);
      expect((empty.body as { value: unknown }).value).toEqual({
        activated: false,
        pin: null,
      });
      expect(host.sync.info(target, targetSeal)).toBeUndefined();

      await populatedSource(host, source);
      const archive = await exported(
        host,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      const first = archive.pages[0]!;
      const staged = await host.handler(
        admin(
          target,
          targetSeal,
          "restore",
          "POST",
          JSON.stringify({ page: 0, ...first, manifest: archive.manifest }),
          archive.pin,
        ),
      );
      expect(staged.status).toBe(200);
      const verify = await host.handler(
        admin(target, targetSeal, "restore/verify", "GET"),
      );
      expect(verify.status).toBe(200);
      expect((verify.body as { value: unknown }).value).toEqual({
        activated: false,
        pin: archive.pin,
      });
      expect(host.sync.info(target, targetSeal)).toBeUndefined();
    } finally {
      await host.close();
      source.close();
      target.close();
    }
  },
  timeout,
);

test(
  "restore verify reads an activated serve restore and refuses it after promotion",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    const target = makeDatabase();
    try {
      await populatedSource(host, source);
      const archive = await exported(
        host,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      expect((await restore(host, target, archive)).status).toBe(200);
      const verify = await host.handler(
        admin(target, targetSeal, "restore/verify", "GET"),
      );
      expect(verify.status).toBe(200);
      const value = (verify.body as { value: Record<string, unknown> }).value;
      expect(value).toMatchObject({
        envelopeDigest: archive.pin,
        publicDigest: archive.manifest.publicDigest,
      });
      const activationDigest = String(value.activationDigest);
      const promoted = await lifecycle(
        host,
        target,
        "restore/promote",
        activationDigest,
      );
      expect(promoted.status).toBe(200);
      const refusedVerify = await host
        .handler(admin(target, targetSeal, "restore/verify", "GET"))
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(refusedVerify).toMatchObject({
        error: { code: "INPUT_CONFLICT" },
      });
    } finally {
      await host.close();
      source.close();
      target.close();
    }
  },
  timeout,
);

test(
  "an admin promotes and resumes a serve restore by activation digest with replay and restart persistence",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    const dir = mkdtempSync(join(tmpdir(), "forge-serve-promote-"));
    const targetPath = join(dir, "target.sqlite");
    const target = makeDatabase(targetPath);
    let targetOpen = true;
    try {
      await populatedSource(host, source);
      const archive = await exported(
        host,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      expect((await restore(host, target, archive)).status).toBe(200);
      const verify = await host.handler(
        admin(target, targetSeal, "restore/verify", "GET"),
      );
      expect(verify.status).toBe(200);
      const activationDigest = String(
        (verify.body as { value: { activationDigest: unknown } }).value
          .activationDigest,
      );
      const inactive = committedState(target);
      for (const [route, digest] of [
        ["restore/promote", `sha256:${"0".repeat(64)}`],
        ["restore/promote", `sha256:${"1".repeat(64)}`],
        ["restore/resume", activationDigest],
      ] as const) {
        const refusal = await lifecycleFailure(host, target, route, digest);
        expect(refusal).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
        expect(committedState(target)).toBe(inactive);
      }
      for (const body of [
        "{}",
        JSON.stringify({ activationDigest, extra: 1 }),
      ]) {
        const refusal = await host
          .handler(admin(target, targetSeal, "restore/promote", "POST", body))
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(refusal).toMatchObject({ error: { code: "INPUT_INVALID" } });
        expect(committedState(target)).toBe(inactive);
      }

      const promoted = await lifecycle(
        host,
        target,
        "restore/promote",
        activationDigest,
      );
      expect(promoted.status).toBe(200);
      expect((promoted.body as { value: unknown }).value).toMatchObject({
        state: "promoted",
        stopped: true,
      });
      const replayedPromote = await lifecycle(
        host,
        target,
        "restore/promote",
        activationDigest,
      );
      expect(replayedPromote.body).toEqual(promoted.body);
      const secondPromote = await lifecycleFailure(
        host,
        target,
        "restore/promote",
        `sha256:${"2".repeat(64)}`,
      );
      expect(secondPromote).toMatchObject({
        error: { code: "INPUT_CONFLICT" },
      });

      const frames = target
        .all("SELECT body FROM cloud_v3_commits ORDER BY sequence")
        .map(({ body }) => JSON.parse(String(body)) as Record<string, unknown>);
      const promoteFrame = frames.find(
        (frame) => frame.operation === "restore.promote",
      )!;
      expect(promoteFrame.approval).toMatchObject({
        approver: SERVE_ADMIN_APPROVER,
        operationDigest: digestValue(["restore.promote", activationDigest]),
      });

      await checkpointed(host, target, targetSeal);

      const resumed = await lifecycle(
        host,
        target,
        "restore/resume",
        activationDigest,
      );
      expect(resumed.status).toBe(200);
      expect((resumed.body as { value: unknown }).value).toMatchObject({
        state: "resumed",
        stopped: false,
      });
      const replayedResume = await lifecycle(
        host,
        target,
        "restore/resume",
        activationDigest,
      );
      expect(replayedResume.body).toEqual(resumed.body);
      const wrongResume = await lifecycleFailure(
        host,
        target,
        "restore/resume",
        `sha256:${"3".repeat(64)}`,
      );
      expect(wrongResume).toMatchObject({ error: { code: "INPUT_CONFLICT" } });

      const resumeFrame = target
        .all("SELECT body FROM cloud_v3_commits ORDER BY sequence")
        .map(({ body }) => JSON.parse(String(body)) as Record<string, unknown>)
        .find((frame) => frame.operation === "lane.resume")!;
      expect((resumeFrame.approval as { approver: unknown }).approver).toBe(
        SERVE_ADMIN_APPROVER,
      );
      expect((resumeFrame.approval as { id: string }).id).not.toBe(
        (promoteFrame.approval as { id: string }).id,
      );

      const device = await host.tokens.issue(
        target,
        targetSeal,
        { device: "laptop", session: "s1", ttlMs: 3_600_000 },
        Date.now(),
      );
      const created = await deviceCommand(host, target, device.token, {
        requestId: "restored-create",
        op: "issue.create",
        input: { title: "After resume" },
        context: { actor: { kind: "agent", id: "agent-1" } },
      });
      expect(created.status).toBe(200);
      const createdId = (created.body as { result: { id: string } }).result.id;
      target.close();
      targetOpen = false;

      const reopened = makeDatabase(targetPath);
      try {
        const shown = await deviceCommand(host, reopened, device.token, {
          requestId: "restored-show",
          op: "issue.show",
          input: { id: createdId },
          context: { actor: { kind: "agent", id: "agent-1" } },
        });
        expect(shown.status).toBe(200);
        expect((shown.body as { result: { title: string } }).result.title).toBe(
          "After resume",
        );
      } finally {
        reopened.close();
      }
    } finally {
      await host.close();
      source.close();
      if (targetOpen) target.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout,
);

test(
  "a re-restored serve project promotes and resumes with its own lifecycle identity",
  async () => {
    const firstHost = createV3Host();
    const secondHost = createV3Host();
    const source = makeDatabase();
    const first = makeDatabase();
    const dir = mkdtempSync(join(tmpdir(), "forge-serve-repromote-"));
    const secondPath = join(dir, "second.sqlite");
    const second = makeDatabase(secondPath);
    let secondOpen = true;
    try {
      await populatedSource(firstHost, source);
      const initial = await exported(
        firstHost,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      expect((await restore(firstHost, first, initial)).status).toBe(200);
      const firstActivation = await verifiedActivation(
        firstHost,
        first,
        targetSeal,
      );
      const firstPromoted = await lifecycle(
        firstHost,
        first,
        "restore/promote",
        firstActivation,
      );
      expect(firstPromoted.status).toBe(200);
      const firstResumed = await lifecycle(
        firstHost,
        first,
        "restore/resume",
        firstActivation,
      );
      expect(firstResumed.status).toBe(200);
      await checkpointed(firstHost, first, targetSeal);
      const reexported = await exported(
        firstHost,
        first,
        JSON.stringify({ projectIdentity: identity }),
        targetSeal,
      );

      expect(
        (await restore(secondHost, second, reexported, secondSeal)).status,
      ).toBe(200);
      const secondActivation = await verifiedActivation(
        secondHost,
        second,
        secondSeal,
      );
      expect(secondActivation).not.toBe(firstActivation);
      const secondPromoted = await lifecycle(
        secondHost,
        second,
        "restore/promote",
        secondActivation,
        secondSeal,
      );
      expect(secondPromoted.status).toBe(200);
      expect(
        (secondPromoted.body as { value: { state: unknown } }).value.state,
      ).toBe("promoted");
      const secondResumed = await lifecycle(
        secondHost,
        second,
        "restore/resume",
        secondActivation,
        secondSeal,
      );
      expect(secondResumed.status).toBe(200);
      expect(
        (secondResumed.body as { value: { state: unknown } }).value.state,
      ).toBe("resumed");

      const device = await secondHost.tokens.issue(
        second,
        secondSeal,
        { device: "laptop", session: "s2", ttlMs: 3_600_000 },
        Date.now(),
      );
      const created = await deviceCommand(
        secondHost,
        second,
        device.token,
        {
          requestId: "re-restored-create",
          op: "issue.create",
          input: { title: "After re-restore resume" },
          context: { actor: { kind: "agent", id: "agent-1" } },
        },
        secondSeal,
      );
      expect(created.status).toBe(200);
      const createdId = (created.body as { result: { id: string } }).result.id;
      second.close();
      secondOpen = false;

      const reopened = makeDatabase(secondPath);
      const coldHost = createV3Host();
      try {
        const shown = await deviceCommand(
          coldHost,
          reopened,
          device.token,
          {
            requestId: "re-restored-show",
            op: "issue.show",
            input: { id: createdId },
            context: { actor: { kind: "agent", id: "agent-1" } },
          },
          secondSeal,
        );
        expect(shown.status).toBe(200);
        expect((shown.body as { result: { title: string } }).result.title).toBe(
          "After re-restore resume",
        );
      } finally {
        await coldHost.close();
        reopened.close();
      }
    } finally {
      await firstHost.close();
      await secondHost.close();
      source.close();
      first.close();
      if (secondOpen) second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout,
);

test(
  "forge serve export without an identity stays forge-cloud-portable/5 and refuses an empty object or unknown fields",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    try {
      await populatedSource(host, source);
      const legacy = await exported(host, source, "");
      expect(legacy.manifest.format as string).toBe("forge-cloud-portable/5");
      for (const body of ["{}", '{"source":"other"}']) {
        const refused = await host
          .handler(admin(source, sourceSeal, "export", "POST", body))
          .catch((error: unknown) => error);
        expect(refused).toMatchObject({ error: { code: "INPUT_INVALID" } });
      }
    } finally {
      await host.close();
      source.close();
    }
  },
  timeout,
);

test(
  "forge serve restore refuses a provisioned target and a missing manifest digest",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    const target = makeDatabase();
    const occupied = makeDatabase();
    try {
      await populatedSource(host, source);
      const archive = await exported(
        host,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      const unpinned = await restore(host, target, { ...archive, pin: "" })
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(unpinned).toMatchObject({
        error: { code: "RESTORE_INVALID_ROW" },
      });
      expect(
        (
          await host.handler(
            admin(occupied, targetSeal, "test-v3", "POST", "{}"),
          )
        ).status,
      ).toBe(200);
      const notEmpty = await restore(host, occupied, archive)
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(notEmpty).toMatchObject({
        error: { code: "RESTORE_TARGET_NOT_EMPTY" },
      });
    } finally {
      await host.close();
      source.close();
      target.close();
      occupied.close();
    }
  },
  timeout,
);

test(
  "forge serve provision binds the identity and export refuses a different one",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    try {
      const body = JSON.stringify({ projectIdentity: identity });
      expect(
        (
          await host.handler(
            admin(source, sourceSeal, "provision", "POST", body),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await host.handler(
            admin(source, sourceSeal, "provision", "POST", body),
          )
        ).status,
      ).toBe(200);
      const reprovisioned = await refused(
        host,
        source,
        sourceSeal,
        "provision",
        JSON.stringify({ projectIdentity: otherIdentity }),
      );
      expect(reprovisioned).toMatchObject({
        error: { code: "INPUT_CONFLICT" },
      });
      await populatedSource(host, source);
      const archive = await exported(host, source, body);
      expect(archive.manifest.format).toBe("forge-portable/6");
      const refusedExport = await refused(
        host,
        source,
        sourceSeal,
        "export",
        JSON.stringify({ projectIdentity: otherIdentity }),
      );
      expect(refusedExport).toMatchObject({
        error: { code: "INPUT_CONFLICT" },
      });
      expect(
        (refusedExport as { error: { message: string } }).error.message,
      ).not.toContain(otherIdentity);
      expect(boundIdentity(source)).toBe(identity);
    } finally {
      await host.close();
      source.close();
    }
  },
  timeout,
);

test(
  "forge serve binds on the first export and a new host keeps refusing a different identity",
  async () => {
    const host = createV3Host();
    const reopened = createV3Host();
    const source = makeDatabase();
    try {
      await populatedSource(host, source);
      await exported(
        host,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      const refusedExport = await refused(
        reopened,
        source,
        sourceSeal,
        "export",
        JSON.stringify({ projectIdentity: otherIdentity }),
      );
      expect(refusedExport).toMatchObject({
        error: { code: "INPUT_CONFLICT" },
      });
      expect(
        (
          await reopened.handler(
            admin(
              source,
              sourceSeal,
              "export",
              "POST",
              JSON.stringify({ projectIdentity: identity }),
            ),
          )
        ).status,
      ).toBe(200);
      expect(boundIdentity(source)).toBe(identity);
    } finally {
      await host.close();
      await reopened.close();
      source.close();
    }
  },
  timeout,
);

test(
  "forge serve restore binds the archive identity on the target",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    const target = makeDatabase();
    try {
      await populatedSource(host, source);
      const archive = await exported(
        host,
        source,
        JSON.stringify({ projectIdentity: identity }),
      );
      const last = await restore(host, target, archive);
      expect(last).toMatchObject({
        status: 200,
        body: { ok: true, value: { verified: true } },
      });
      expect(boundIdentity(target)).toBe(identity);
      const seal = sealOf(
        { V3_SEAL_KEY: targetSeal },
        {
          toString: () =>
            createHash("sha256").update(targetSeal, "utf8").digest("hex"),
        },
      );
      expect(() =>
        bindProjectIdentity(target, seal, "proj", identity),
      ).not.toThrow();
      let conflict: unknown;
      try {
        bindProjectIdentity(target, seal, "proj", otherIdentity);
      } catch (error) {
        conflict = error;
      }
      expect(conflict).toMatchObject({
        error: { code: "INPUT_CONFLICT" },
      });
      expect(
        (conflict as { error: { message: string } }).error.message,
      ).not.toContain(identity);
      expect(
        (conflict as { error: { message: string } }).error.message,
      ).not.toContain(otherIdentity);
    } finally {
      await host.close();
      source.close();
      target.close();
    }
  },
  timeout,
);

test(
  "two concurrent forge serve first exports bind exactly one identity",
  async () => {
    const host = createV3Host();
    const source = makeDatabase();
    try {
      await populatedSource(host, source);
      const attempt = (projectIdentity: string) =>
        host
          .handler(
            admin(
              source,
              sourceSeal,
              "export",
              "POST",
              JSON.stringify({ projectIdentity }),
            ),
          )
          .then(
            (reply) => ({ identity: projectIdentity, status: reply.status }),
            (error: unknown) => ({
              identity: projectIdentity,
              error: (error as { error: { code: string } }).error.code,
            }),
          );
      const outcomes = await Promise.all([
        attempt(identity),
        attempt(otherIdentity),
      ]);
      const winners = outcomes.filter((outcome) => "status" in outcome);
      const losers = outcomes.filter((outcome) => "error" in outcome);
      expect(winners).toHaveLength(1);
      expect(losers).toMatchObject([{ error: "INPUT_CONFLICT" }]);
      const winner = winners[0]!.identity;
      expect(boundIdentity(source)).toBe(winner);
      const loser = winner === identity ? otherIdentity : identity;
      expect(
        await refused(
          host,
          source,
          sourceSeal,
          "export",
          JSON.stringify({ projectIdentity: loser }),
        ),
      ).toMatchObject({ error: { code: "INPUT_CONFLICT" } });
      expect(
        (
          await host.handler(
            admin(
              source,
              sourceSeal,
              "export",
              "POST",
              JSON.stringify({ projectIdentity: winner }),
            ),
          )
        ).status,
      ).toBe(200);
    } finally {
      await host.close();
      source.close();
    }
  },
  timeout,
);
