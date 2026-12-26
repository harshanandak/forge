import { canonicalBinding } from "../../src/contract/scope-binding.ts";
import { setSystemTime } from "bun:test";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import { createCloudLeaseClient } from "../../src/assembly/cloud-state-client.ts";
import { rememberEnrollment } from "../../src/assembly/device-proof.ts";
import { framesSettled } from "../../cloud/src/binding-socket.ts";
import { clerkMcpRoute } from "../../cloud/src/clerk-mcp.ts";
import { test, expect, setDefaultTimeout } from "bun:test";
import { fixture, probe } from "./v3-project.fixture.ts";
setDefaultTimeout(5000);

test("protected project requests refuse before project data or lease activity", async () => {
  const f = fixture(undefined, {
    FORGE_CLOUD_PROJECT: "a",
    FORGE_CLOUD_ID_PREFIX: "forge",
    FORGE_BINDING_PROJECTS: "a",
  });
  try {
    expect((await f.send(probe, {})).status).toBe(200);
    for (const route of [
      "claim",
      "renew",
      "release",
      "holder",
      "status",
      "command",
      "state/read",
      "state/commit",
      "sync",
      "mcp",
    ]) {
      const before = f.snapshot();
      const reply = await f.send(
        route,
        ["holder", "status", "sync"].includes(route) ? undefined : {},
      );
      expect(reply).toEqual({
        status: 403,
        body: { error: "Sign in again with forge auth login." },
      });
      expect(f.snapshot()).toEqual(before);
    }
  } finally {
    f.db.close();
  }
});

import { createHash, timingSafeEqual } from "node:crypto";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  addOrgMember,
  revokeOrgMember,
  createOrg,
  bindOrgProject,
  DIRECTORY_SCHEMA,
} from "../../cloud/src/auth/directory.ts";
import { enrollment } from "../../cloud/src/auth/project-login.ts";
import { approverOf } from "../../cloud/src/tokens.ts";
import { issueV3Token } from "../../cloud/src/v3-tokens.ts";
import { readV3Root } from "../../cloud/src/v3-store.ts";
import { writableStore } from "../../cloud/src/store.ts";
import { possessionBytes } from "../../cloud/src/v3-binding.ts";

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });
const pair = async () =>
  (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
for (const org of ["personal", "work", "removed", "disabled"])
  test(`only a fresh proof reaches the holder in ${org}`, async () => {
    const issuer = await pair(),
      device = await pair();
    const identity = {
      issuer: "https://clerk.example",
      subject: "user_Owner1",
    };
    const f = fixture(undefined, {
      FORGE_CLOUD_PROJECT: "a",
      FORGE_CLOUD_ID_PREFIX: "forge",
      ...(org === "disabled" ? {} : { FORGE_BINDING_PROJECTS: "a" }),
      CLERK_ISSUER: identity.issuer,
      FORGE_OWNER_SUBJECT: org === "removed" ? "user_Other1" : identity.subject,
      CLERK_REDIRECT_URI: "https://fixture.example/callback",
      FORGE_BINDING_KID: "key",
      FORGE_BINDING_SIGNING_KEY: Buffer.from(
        await crypto.subtle.exportKey("pkcs8", issuer.privateKey),
      ).toString("base64"),
    });
    try {
      expect((await f.send(probe, {})).status).toBe(200);
      const db = writableStore(f.storage);
      for (const sql of DIRECTORY_SCHEMA) db.run(sql);
      const directory = new Directory({ storage: f.storage });
      f.env.DIRECTORY = {
        idFromName: (name: string) => name,
        get: () => directory,
      };
      const zone = createOrg(db, org, 1).orgId;
      bindOrgProject(db, zone, "a", 2);
      if (org === "removed")
        await addOrgMember(db, zone, identity, "member", 3);
      const principal = await approverOf(identity);
      const token = await issueV3Token(
        db,
        f.seal(),
        {
          device: "laptop",
          session: "session",
          agent: null,
          harness: null,
          ttlMs: 3600000,
        },
        Date.now(),
        principal,
      );
      const scope = await enrollment(
        db,
        f.env,
        "a",
        String(readV3Root(db, f.seal()).incarnation),
      );
      const pub = Buffer.from(
        await crypto.subtle.exportKey("raw", device.publicKey),
      );
      const signed = await scope!.sign(
        {
          id: String(token.id),
          device: "laptop",
          token: String(token.token),
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          revoke: () => undefined,
        },
        principal,
        createHash("sha256").update(pub).digest("hex"),
      );
      const headers = (extra: object) => ({
        Authorization: "Bearer " + String(token.token),
        "X-Forge-Binding": Buffer.from(
          JSON.stringify({
            ...signed,
            publicKey: pub.toString("base64url"),
            ...extra,
          }),
        ).toString("base64url"),
      });
      const challenge = async () => {
        const reply = await f.send("bindingchallenge", {}, headers({}));
        expect(reply.status).toBe(200);
        return (reply.body as { nonce: string }).nonce;
      };
      const proof = async (nonce: string) =>
        headers({
          nonce,
          proof: Array.from(
            new Uint8Array(
              await crypto.subtle.sign(
                "Ed25519",
                device.privateKey,
                possessionBytes(signed.binding, nonce),
              ),
            ),
          ),
        });
      const holder = (h: Record<string, string>) =>
        f.send("holder?subject=state", undefined, h);
      const denied = async (h: Record<string, string>) => {
        const before = f.snapshot();
        for (const response of [
          await holder(h),
          await f.send("command", { op: "work.orient" }, h),
          await f.send("state/read", {}, h),
          await f.send("claim", { subject: "state" }, h),
        ])
          expect(response).toEqual({
            status: 403,
            body: { error: "Sign in again with forge auth login." },
          });
        expect(f.snapshot()).toEqual(before);
      };

      const credential = rememberEnrollment(
        {
          id: String(token.id),
          token: String(token.token),
          device: "laptop",
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        },
        {
          ...signed,
          signingPublicKey: signed.signingPublicKey!,
          privateKey: Buffer.from(
            await crypto.subtle.exportKey("pkcs8", device.privateKey),
          ).toString("base64"),
        },
      );
      const origin = "https://fixture.example";
      const requests: string[] = [];
      const clientFor = (bound: boolean) =>
        createCloudLeaseClient({
          key: { origin, project: "a", identity: "root" },
          credentials: {
            lookup: () => (bound ? credential : { ...credential }),
          },
          now: Date.now,
          http: createCloudHttp({
            origin,
            project: "a",
            fetch: (url, init) => {
              requests.push(new URL(url).pathname);
              return f.fetch(new Request(url, init));
            },
          }),
        });
      if (org === "disabled") {
        for (const bound of [true, false]) {
          expect(await clientFor(bound).holder("state")).toBeNull();
          const upgrade = await f.fetch(
            f.request("sync", undefined, {
              Authorization: headers({}).Authorization,
              upgrade: "websocket",
              ...(bound ? headers({}) : {}),
            }),
          );
          expect(upgrade.status).toBe(101);
        }
        expect(requests).toEqual(["/p/a/holder", "/p/a/holder"]);
        return;
      }
      await denied({ Authorization: headers({}).Authorization });
      await denied(await proof(crypto.randomUUID()));
      const issued = await challenge();
      try {
        setSystemTime(Date.now() + 30001);
        await denied(await proof(issued));
      } finally {
        setSystemTime();
      }
      const now = Math.floor(Date.now() / 1000);
      for (const binding of [
        { ...signed.binding, project: "b" },
        { ...signed.binding, iat: now - 3600, exp: now - 1 },
      ]) {
        const signature = Array.from(
          new Uint8Array(
            await crypto.subtle.sign(
              "Ed25519",
              issuer.privateKey,
              canonicalBinding(binding),
            ),
          ),
        );
        const h = headers({ binding, signature });
        expect(await f.send("bindingchallenge", {}, h)).toEqual({
          status: 403,
          body: { error: "Sign in again with forge auth login." },
        });
        await denied(h);
      }
      const tampered = headers({
        binding: { ...signed.binding, deviceId: "other" },
      });
      expect((await f.send("bindingchallenge", {}, tampered)).status).toBe(403);
      await denied(tampered);
      expect(await clientFor(true).holder("state")).toBeNull();
      const valid = await proof(await challenge());
      expect((await holder(valid)).status).toBe(200);
      await denied(valid);
      const env = {
        ...f.env,
        CLERK_PUBLISHABLE_KEY:
          "pk_test_" + btoa("clerk.example$").replaceAll("=", ""),
        CLERK_SECRET_KEY: "fixture",
        PROJECTS: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: f.fetch }),
        },
      };
      const afterRemoval: (() => Promise<void>)[] = [];
      for (const path of ["/p/a/mcp", "/mcp"]) {
        const call = (extra: Record<string, string>) =>
          clerkMcpRoute(
            new Request("https://fixture.example" + path, {
              method: "POST",
              headers: { Authorization: "Bearer fixture", ...extra },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/list",
              }),
            }),
            env,
            {
              verify: () =>
                Promise.resolve({
                  kind: "verified",
                  subject: identity.subject,
                }),
            },
          );
        const checked = await proof(await challenge());
        const h = {
          "X-Forge-Device": String(token.token),
          "X-Forge-Binding": checked["X-Forge-Binding"],
          "X-Forge-Project": "a",
        };
        if (org === "removed") {
          const fresh = await proof(await challenge());
          afterRemoval.push(async () => {
            const reply = await call({
              ...h,
              "X-Forge-Binding": fresh["X-Forge-Binding"],
            });
            expect(reply?.status).toBe(403);
            expect(await reply?.json()).toEqual({
              error: "Sign in again with forge auth login.",
            });
          });
        }
        const before = f.snapshot();
        for (const invalid of [{}, h]) {
          const reply = await call(invalid);
          if (invalid === h) {
            expect(reply?.status).toBe(200);
            expect((await call(h))?.status).toBe(403);
            break;
          }
          expect(reply?.status).toBe(403);
          expect(await reply?.json()).toEqual({
            error: "Sign in again with forge auth login.",
          });
          expect(f.snapshot()).toEqual(before);
          expect(invalid).toEqual({});
        }
      }
      const stale = await proof(await challenge());
      const upgrade = await f.fetch(
        f.request("sync", undefined, {
          ...(await proof(await challenge())),
          upgrade: "websocket",
        }),
      );
      expect(upgrade.status).toBe(101);
      const socket = f.socketHub.open()[0]!;
      f.project().webSocketMessage(socket, "ping");
      await framesSettled(socket);
      expect(socket.sent).toEqual(["pong"]);
      if (org === "removed") {
        const claim = await proof(await challenge());
        expect(
          revokeOrgMember(db, zone, identity.issuer, identity.subject, 4),
        ).toEqual({ approver: principal });
        const before = f.snapshot();
        await denied(stale);
        expect(await f.send("claim", { subject: "state" }, claim)).toEqual({
          status: 403,
          body: { error: "Sign in again with forge auth login." },
        });
        for (const check of afterRemoval) await check();
        f.project().webSocketMessage(socket, "ping");
        await framesSettled(socket);
        expect(socket.sent).toEqual(["pong"]);
        expect(socket.readyState).toBe(3);
        expect(f.snapshot()).toEqual(before);
        return;
      }
      bindOrgProject(
        db,
        createOrg(db, org === "work" ? "personal" : "work", 3).orgId,
        "a",
        4,
      );
      await denied(stale);
      bindOrgProject(db, zone, "a", 5);
      f.project().webSocketMessage(socket, "ping");
      await framesSettled(socket);
      expect(socket.sent).toEqual(["pong"]);
      expect(socket.readyState).toBe(3);
      await denied(stale);
    } finally {
      f.db.close();
    }
  });
