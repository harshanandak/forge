import { expect, test } from "bun:test";
import { createV3Host, type V3Call } from "../../cloud/src/serve-bridge.ts";
import type { Portable6 } from "../../cloud/src/v3-portable.ts";
import { makeDatabase, type TestDatabase } from "./support.ts";

const timeout = 30_000;
const identity = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
const sourceSeal = "A".repeat(43);
const targetSeal = "B".repeat(43);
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
  for (let i = 0; i < 8; i++) {
    const checkpoint = await host.handler(
      admin(db, sourceSeal, "test-v3/checkpoint", "POST", "{}"),
    );
    expect(checkpoint.status).toBe(200);
    if (!(checkpoint.body as { value: { more: boolean } }).value.more) break;
  }
}

async function exported(host: Host, db: TestDatabase, body: string) {
  const reply = await host.handler(
    admin(db, sourceSeal, "export", "POST", body),
  );
  expect(reply.status).toBe(200);
  return (reply.body as { value: Exported }).value;
}

async function restore(host: Host, db: TestDatabase, archive: Exported) {
  let last: Awaited<ReturnType<Host["handler"]>> | undefined;
  for (const [page, member] of archive.pages.entries()) {
    last = await host.handler(
      admin(
        db,
        targetSeal,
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
