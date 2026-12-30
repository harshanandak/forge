import { createDeviceLogin } from "../../cloud/src/auth/device-login.ts";
import { approverOf, TOKEN_MIGRATION } from "../../cloud/src/tokens.ts";
import { verifyStartGrant } from "../../src/contract/home-start.ts";
import { possessionBytes, verifyBinding } from "../../cloud/src/v3-binding.ts";
import { tokenFor } from "../assembly/cloud-fixture.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Directory } from "../../cloud/src/adapters/workers-oauth/directory.ts";
import {
  bindOrgProject,
  createOrg,
  DIRECTORY_SCHEMA,
} from "../../cloud/src/auth/directory.ts";
import { deviceRoute } from "../../cloud/src/auth/device-browser.ts";
import {
  enrollment,
  loginStore,
  importLoginKey,
  mintAssertion,
  loginRoute,
  initializeLoginTables,
} from "../../cloud/src/auth/project-login.ts";
import { writableStore } from "../../cloud/src/store.ts";
import {
  verifyBindingSignature,
  type BindingV1,
} from "../../src/contract/scope-binding.ts";
import { browserStorage } from "./browser-storage.fixture.ts";
import { testIdentityVerifier } from "../contract/lib/identity-verifier.ts";

setDefaultTimeout(5_000);

if (!("timingSafeEqual" in crypto.subtle))
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: timingSafeEqual,
  });

const origin = "https://forge.example";
const address = "192.0.2.1";
const deviceKeyId = "a".repeat(64);
async function flow(
  org: string,
  move = "",
  signed = true,
  fingerprint = deviceKeyId,
) {
  const database = new Database(":memory:");
  try {
    const { storage } = browserStorage(database);
    const db = writableStore(storage);
    initializeLoginTables(db);
    for (const sql of DIRECTORY_SCHEMA) db.run(sql);
    const directory = new Directory({ storage });
    const zoneId = createOrg(db, org, 1).orgId;
    const assign = (id: string) => bindOrgProject(db, id, "alpha", 2);
    assign(zoneId);
    const relocate = () => assign(createOrg(db, "other", 3).orgId);
    const keys = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const env = {
      FORGE_CLOUD_PROJECT: "alpha",
      FORGE_V3_PROJECTS: "alpha",
      CLERK_ISSUER: "https://clerk.example",
      CLERK_CLIENT_ID: "client",
      FORGE_OWNER_SUBJECT: "user_Owner1",
      CLERK_REDIRECT_URI: origin + "/callback",
      DEVICE_LOGIN_HMAC_KEY: "A".repeat(43),
      DIRECTORY: { idFromName: (name: string) => name, get: () => directory },
      ...(signed
        ? {
            FORGE_BINDING_SIGNING_KEY: btoa(
              String.fromCharCode(
                ...new Uint8Array(
                  await crypto.subtle.exportKey("pkcs8", keys.privateKey),
                ),
              ),
            ),
            FORGE_BINDING_KID: "key",
          }
        : {}),
    };
    const replaceKey = async () => {
      const next = (await crypto.subtle.generateKey("Ed25519", true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
      const pkcs8 = await crypto.subtle.exportKey("pkcs8", next.privateKey);
      env.FORGE_BINDING_SIGNING_KEY = btoa(
        String.fromCharCode(...new Uint8Array(pkcs8)),
      );
    };
    let revoked = false;
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    const login = async (
      route: "loginstart" | "loginpoll",
      input: Record<string, unknown>,
    ) => {
      const response = await loginRoute(
        db,
        env,
        route,
        input,
        address,
        "alpha",
        () => {
          if (move === "mint") relocate();
          return Promise.resolve({
            device: "laptop",
            id: "0123456789abcdef",
            token: tokenFor(),
            expiresAt,
            revoke: () => {
              revoked = true;
            },
          });
        },
        null,
        "root",
      );
      return (await response.json()) as Record<string, unknown>;
    };
    if (org === "team" && move.startsWith("home-")) {
      const homeStart = {
        kind: "serve.up" as const,
        project: "workshop",
        deviceKeyId,
        nonce: "b".repeat(64),
        argsHash: "c".repeat(64),
        folderLabel: "repo",
        address: "::1",
        port: 1234,
        background: false,
      };
      const request = { device: "laptop", homeStart };
      if (!signed) {
        await expect(login("loginstart", request)).rejects.toMatchObject({
          error: {
            code: "AUTH_CONFIG_UNAVAILABLE",
            message: "Signed sign-in is not configured.",
          },
        });
        return;
      }
      if (move === "home-invalid") {
        for (const patch of [
          { session: "one" },
          { fanout: true },
          { homeStart: { ...homeStart, extra: true } },
          { homeStart: null },
          { homeStart: { ...homeStart, project: "" } },
          { deviceKeyId: homeStart.nonce },
        ]) {
          await expect(
            login("loginstart", { ...request, deviceKeyId, ...patch }),
          ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
        }
        return;
      }
      for (const sql of TOKEN_MIGRATION.statements) db.run(sql);
      const snapshot = () =>
        database
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('domain_cloud_login','domain_cloud_browser_attempts') ORDER BY name",
          )
          .all()
          .map(({ name }) => [
            name,
            database.query('SELECT * FROM "' + name + '"').all(),
          ]);
      const before = snapshot();
      const clock = spyOn(Date, "now").mockReturnValue(
        new Date().getTime() - 1000,
      );
      const start = await login("loginstart", request).finally(() =>
        clock.mockRestore(),
      );
      expect(start.purpose).toBe("forge/home-start/1");
      const scope = await enrollment(db, env, "alpha", "root");
      const engine = createDeviceLogin({
        store: loginStore(db, scope!.challengeScope.assignmentGeneration),
        project: "alpha",
        incarnation: scope!.fence,
        userCodeKey: await importLoginKey(env.DEVICE_LOGIN_HMAC_KEY),
        now: () => Date.now(),
        random: (n) => crypto.getRandomValues(new Uint8Array(n)),
        homeStart: scope!.homeStart,
        issue: () => Promise.reject(new Error("unexpected login")),
      });
      const now = Date.now();
      const claims = {
        issuer: env.CLERK_ISSUER,
        subject:
          move === "home-member" ? "user_Member" : env.FORGE_OWNER_SUBJECT,
        audience: env.CLERK_CLIENT_ID,
        authenticatedAt: now,
        expiresAt: now + 600000,
      };
      const verified = await testIdentityVerifier(
        new Map([["proof", claims]]),
      ).verify("proof", claims.audience, now + 1);
      if (!verified.ok) throw new Error("fixture");
      const approval = await engine.approve(
        String(start.user_code),
        verified.identity,
      );
      if (move === "home-member") {
        expect(approval).toMatchObject({ ok: false, error: "access_denied" });
        return;
      }
      expect(approval.ok).toBe(true);
      if (move === "home-move") relocate();
      if (move === "home-owner") env.FORGE_OWNER_SUBJECT = "user_Other";
      const poll = () => login("loginpoll", { device_code: start.device_code });
      const result = await poll();
      if (move === "home-start") {
        expect(result).toEqual({
          ok: true,
          format: "forge/home-start-grant/1",
          grant: expect.any(String),
        });
        expect(
          await verifyStartGrant(
            String(result.grant),
            keys.publicKey,
            {
              ...homeStart,
              serviceProject: "alpha",
              origin,
              ownerPrincipalId: await approverOf(claims),
            },
            Date.now(),
          ),
        ).toBe(true);
      } else {
        expect(result.ok).toBe(false);
        if (move === "home-owner")
          expect(result.message).toContain("serve up --approve");
      }
      if (move !== "home-move")
        expect(await poll()).toMatchObject({
          ok: false,
          error: "invalid_grant",
        });
      if (move !== "home-move") expect(snapshot()).toEqual(before);
      return;
    }
    if (move === "mint-route") {
      const issuer = env.CLERK_ISSUER,
        subject = env.FORGE_OWNER_SUBJECT;
      const assertion = await mintAssertion(
        await importLoginKey(env.DEVICE_LOGIN_HMAC_KEY),
        ["mint", "alpha", "laptop", null, issuer, subject, ""],
        Date.now() + 10000,
      );
      await expect(
        loginRoute(
          db,
          env,
          "loginmint",
          { device: "laptop", session: null, issuer, subject },
          address,
          "alpha",
          () => Promise.reject(new Error("unexpected mint")),
          assertion,
        ),
      ).rejects.toMatchObject({ error: { code: "AUTH_FORBIDDEN" } });
      return;
    }
    if (move === "bad-key") {
      for (const invalid of ["invalid!", "A".repeat(43)]) {
        env.FORGE_BINDING_SIGNING_KEY = invalid;
        const failure = await login("loginstart", {
          device: "laptop",
          deviceKeyId,
        }).catch((error: unknown) => error);
        expect(failure).toMatchObject({
          error: { code: "AUTH_CONFIG_UNAVAILABLE" },
        });
        expect(String(failure)).not.toContain(invalid);
      }
      return;
    }
    if (move === "signed-restore") {
      const project = new Database(":memory:");
      try {
        const local = writableStore(browserStorage(project).storage);
        const sign = async () => {
          const scope = await enrollment(local, env, "alpha", "root");
          return scope!.sign(
            {
              device: "laptop",
              id: "0123456789abcdef",
              token: tokenFor(),
              expiresAt,
              revoke: () => {},
            },
            "user_Owner1",
            deviceKeyId,
          );
        };
        const device = (await crypto.subtle.generateKey("Ed25519", false, [
          "sign",
          "verify",
        ])) as CryptoKeyPair;
        const spent: string[] = [];
        const verify = async (
          value: Awaited<ReturnType<typeof sign>>,
          nonce: string,
        ) => {
          const { binding } = value;
          const scope = await enrollment(local, env, "alpha", "root");
          return verifyBinding(
            { binding, signature: new Uint8Array(value.signature) },
            {
              projectStore: loginStore(local),
              pins: new Map([[origin, new Map([["key", keys.publicKey]])]]),
              audience: { origin, project: "alpha", projectId: "root" },
              zone: scope!.challengeScope,
              nowSeconds: binding.iat,
              enrolled: {
                deviceId: "laptop",
                deviceKeyId,
                key: device.publicKey,
              },
              proof: {
                nonce,
                signature: new Uint8Array(
                  await crypto.subtle.sign(
                    "Ed25519",
                    device.privateKey,
                    possessionBytes(binding, nonce),
                  ),
                ),
              },
              nonces: {
                consumeOnce: (n) => {
                  spent.push(n);
                  return Promise.resolve(true);
                },
              },
            },
          );
        };
        relocate();
        const older = await sign();
        const backup = database.serialize();
        assign(zoneId);
        const current = await sign();
        const restored = Database.deserialize(backup);
        try {
          env.DIRECTORY.get = () => new Directory(browserStorage(restored));
          await expect(sign()).rejects.toMatchObject({
            error: { code: "AUTH_CONFIG_UNAVAILABLE" },
          });
          expect(await verify(older, "old")).toEqual({
            ok: false,
            code: "BINDING_ZONE",
          });
          expect(spent).toEqual([]);
        } finally {
          env.DIRECTORY.get = () => directory;
          restored.close();
        }
        expect((await verify(current, "current")).ok).toBe(true);
        expect(spent).toEqual(["current"]);
      } finally {
        project.close();
      }
      return;
    }
    if (move === "restore") {
      const project = new Database(":memory:");
      try {
        const startLogin = () =>
          loginRoute(
            writableStore(browserStorage(project).storage),
            env,
            "loginstart",
            { device: "laptop", deviceKeyId },
            address,
            "alpha",
            undefined,
            null,
            "root",
          );
        await startLogin();
        const backup = database.serialize();
        relocate();
        await startLogin();
        await startLogin();
        const restored = Database.deserialize(backup);
        try {
          env.DIRECTORY.get = () => new Directory(browserStorage(restored));
          await expect(startLogin()).rejects.toMatchObject({
            error: {
              code: "AUTH_CONFIG_UNAVAILABLE",
            },
          });
        } finally {
          restored.close();
        }
      } finally {
        project.close();
      }
      return;
    }
    const home = move.startsWith("home-");
    const deny = move === "home-deny";
    const created = Date.now() - (move === "home-expired" ? 850000 : 10000);
    const start: Record<string, unknown> = home
      ? {
          ...(await createDeviceLogin({
            project: "alpha",
            incarnation: (await enrollment(db, env, "alpha", "root"))!.fence,
            store: loginStore(db, 1),
            userCodeKey: await importLoginKey(env.DEVICE_LOGIN_HMAC_KEY),
            now: () => created,
            random: (n) => crypto.getRandomValues(new Uint8Array(n)),
            issue: () => Promise.reject(new Error("Unexpected issuance")),
            homeStart: {
              isOwner: () => true,
              grant: () => Promise.reject(new Error("Unexpected issuance")),
            },
          }).start(
            { label: "laptop" },
            {
              kind: "serve.up",
              project: "alpha",
              folderLabel: '<img onerror="bad">&',
              address: "127.0.0.1",
              port: 3210,
              background: true,
              deviceKeyId: "0123456789abcdef" + "a".repeat(48),
              argsHash: deviceKeyId,
              nonce: deviceKeyId,
            },
          )),
        }
      : await login("loginstart", {
          device: "laptop",
          session: "session",
          ...(signed ? { deviceKeyId: fingerprint } : {}),
        });
    if (!home) {
      expect(start).not.toHaveProperty("purpose");
      expect(start.ok).toBe(true);
    }
    const browser = (
      path: string,
      cookie = "",
      form?: Record<string, string>,
    ) =>
      deviceRoute(
        db,
        env,
        new Request(
          origin +
            (move === "home-stale" && path.startsWith("/device")
              ? "/p/alpha"
              : "") +
            path,
          {
            method: form ? "POST" : "GET",
            headers: { cookie, origin, "CF-Connecting-IP": address },
          },
        ),
        "alpha",
        {
          upstream: {
            begin: (state, _, fresh) => {
              expect(!!fresh).toBe(home);
              return Promise.resolve(
                origin + "/callback?code=proof&state=" + state,
              );
            },
            verify: async (_, now) =>
              testIdentityVerifier(
                new Map([
                  [
                    "proof",
                    {
                      issuer: env.CLERK_ISSUER,
                      subject:
                        move === "home-member" || deny
                          ? "user_Member1"
                          : env.FORGE_OWNER_SUBJECT,
                      ...(move === "home-agent"
                        ? {
                            agent: {
                              id: "agt_grant_test",
                              taskId: "task_grant_test",
                            },
                          }
                        : {}),
                      audience: "client",
                      expiresAt: now + 60000,
                      authenticatedAt:
                        deny || move === "home-stale" ? created : now,
                    },
                  ],
                ]),
              ).verify("proof", "client", now),
          },
          redemption: { claimOnce: () => Promise.resolve(true) },
        },
        new URLSearchParams(form).toString(),
        "root",
      );
    const cookieOf = (response: Response) =>
      response.headers.get("set-cookie")!.split(";")[0]!;
    const cookie = cookieOf(await browser("/device"));
    const csrf = cookie.split("=")[1]!;
    if (move === "home-no-key") {
      delete env.FORGE_BINDING_SIGNING_KEY;
      delete env.FORGE_BINDING_KID;
      await expect(
        browser("/device", cookie, { csrf, code: String(start.user_code) }),
      ).rejects.toMatchObject({
        error: {
          code: "AUTH_CONFIG_UNAVAILABLE",
          message: "Device approval configuration unavailable: signing key",
        },
      });
      return;
    }
    const page = await (
      await browser("/device", cookie, { csrf, code: String(start.user_code) })
    ).text();
    if (signed) {
      if (home) {
        for (const fact of [
          "Start a Forge Home once?",
          "Approve once",
          "&lt;img",
          "&amp;",
          "0123 4567 89ab cdef",
          "127.0.0.1",
          "3210",
          "background",
          start.user_code,
        ])
          expect(page).toContain(String(fact));
        expect(page).not.toContain("<img onerror");
        expect(page).not.toContain("Approve this device?");
      } else {
        expect(page).toContain(zoneId);
        expect(page).not.toContain("Start a Forge Home once?");
      }
      const raw = await crypto.subtle.exportKey("raw", keys.publicKey);
      expect(page).toContain(
        createHash("sha256").update(new Uint8Array(raw)).digest("hex"),
      );
    }
    const ticket = [...page.matchAll(/name="ticket" value="([^"]+)"/g)][
      deny ? 1 : 0
    ]![1]!;
    const challenge = /name="challenge" value="([^"]+)"/.exec(page)![1]!;
    const choose = () =>
      browser(deny ? "/device/deny" : "/device/approve", cookie, {
        ticket,
        challenge,
        csrf,
        confirm: "yes",
      });
    const chosen = await choose();
    if (home) expect((await choose()).status).toBe(400);
    expect(chosen.status).toBe(302);
    if (move === "approval" || move === "return") relocate();
    if (move === "return") assign(zoneId);
    if (move === "rekey-approval") await replaceKey();
    const clock =
      move === "home-expired"
        ? spyOn(Date, "now").mockReturnValue(created + 900000)
        : undefined;
    const callback = await browser(
      chosen.headers.get("location")!.slice(origin.length),
      cookieOf(chosen),
    ).finally(() => clock?.mockRestore());
    if (home) {
      const body = await callback.text();
      expect(body).not.toMatch(/forge auth login|30-day/);
      if (move === "home-expired") {
        expect(callback.status).toBe(400);
        expect(body).toContain("Home approval expired");
        return;
      }
      if (move === "home-stale")
        expect(body).toContain('href="/p/alpha/device"');
      const expected =
        move === "home-agent"
          ? "Sign in as a person"
          : move === "home-member"
            ? "Only the owner"
            : move === "home-stale"
              ? "Sign in again on this page"
              : deny
                ? "Denied. Nothing was started."
                : "Approved. You can close this page.";
      expect(body).toContain(expected);
      if (move === "home-owner") {
        const poll = () =>
          login("loginpoll", { device_code: start.device_code });
        const results = await Promise.all([poll(), poll()]);
        expect(results.filter((r) => r.ok)).toHaveLength(1);
        expect(results.find((r) => r.ok)?.format).toBe(
          "forge/home-start-grant/1",
        );
        expect(typeof results.find((r) => r.ok)?.grant).toBe("string");
        expect(results.find((r) => !r.ok)?.error).toBe("invalid_grant");
      }
      if (deny) {
        const result = await login("loginpoll", {
          device_code: start.device_code,
        });
        expect(result.error).toBe("access_denied");
        expect(result.message).toContain("serve up --approve");
      }
      expect(callback.status).toBe(deny || move === "home-owner" ? 200 : 403);
      return;
    }
    if (move === "poll") relocate();
    if (move === "rekey-poll") await replaceKey();
    const result = await login("loginpoll", { device_code: start.device_code });
    if (move) {
      expect(result.credential).toBeUndefined();
      expect(revoked).toBe(move === "mint");
      return;
    }
    expect(callback.status).toBe(200);
    const credential = JSON.parse(String(result.credential)) as {
      binding?: {
        signingPublicKey: string;
        binding: BindingV1;
        signature: number[];
      };
    };
    if (!signed) {
      expect(credential.binding).toBeUndefined();
      return;
    }
    const value = credential.binding!;
    const startScope = start.scope as { signingPublicKey?: string };
    expect(startScope.signingPublicKey).toBe(value.signingPublicKey);
    expect(value.signingPublicKey).toBe(
      (await crypto.subtle.exportKey("jwk", keys.publicKey)).x!,
    );
    const verified = await verifyBindingSignature(
      { binding: value.binding, signature: Uint8Array.from(value.signature) },
      new Map([[origin, new Map([["key", keys.publicKey]])]]),
    );
    expect(verified).toMatchObject({
      project: "alpha",
      projectId: "root",
      zoneId,
      assignmentGeneration: 1,
      deviceId: "laptop",
      credentialId: "0123456789abcdef",
      deviceKeyId: fingerprint,
      exp: Math.floor(Date.parse(expiresAt) / 1000),
    });
    return { start, result };
  } finally {
    database.close();
  }
}
for (const org of ["personal", "work"]) {
  test("signed device approval for " + org, () => flow(org), 10000);
  for (const step of ["approval", "return", "poll", "mint"])
    test(org + " assignment changes at " + step, () => flow(org, step), 10000);
}
for (const step of ["approval", "poll"])
  test(
    "a signing key replaced under the same key id is refused at " + step,
    () => flow("personal", "rekey-" + step),
    10000,
  );
test(
  "unconfigured issuer preserves legacy approval",
  () => flow("personal", "", false),
  10000,
);
test("signing server refuses missing deviceKeyId and fanout logins", async () => {
  const database = new Database(":memory:");
  try {
    const { storage } = browserStorage(database);
    const db = writableStore(storage);
    initializeLoginTables(db);
    for (const sql of DIRECTORY_SCHEMA) db.run(sql);
    const directory = new Directory({ storage });
    bindOrgProject(db, createOrg(db, "personal", 1).orgId, "alpha", 2);
    const keys = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const env = {
      FORGE_CLOUD_PROJECT: "alpha",
      FORGE_V3_PROJECTS: "alpha",
      CLERK_ISSUER: "https://clerk.example",
      CLERK_CLIENT_ID: "client",
      FORGE_OWNER_SUBJECT: "user_Owner1",
      CLERK_REDIRECT_URI: origin + "/callback",
      DEVICE_LOGIN_HMAC_KEY: "A".repeat(43),
      DIRECTORY: { idFromName: (name: string) => name, get: () => directory },
      FORGE_BINDING_SIGNING_KEY: btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", keys.privateKey),
          ),
        ),
      ),
      FORGE_BINDING_KID: "key",
    };
    await expect(
      loginRoute(
        db,
        env,
        "loginstart",
        { device: "laptop", session: "session" },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      ),
    ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
    await expect(
      loginRoute(
        db,
        env,
        "loginstart",
        { device: "laptop", fanout: true, deviceKeyId },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      ),
    ).rejects.toMatchObject({ error: { code: "INPUT_INVALID" } });
  } finally {
    database.close();
  }
}, 10000);

test("signing server refuses missing binding settings and non-https callback", async () => {
  const database = new Database(":memory:");
  try {
    const { storage } = browserStorage(database);
    const db = writableStore(storage);
    initializeLoginTables(db);
    for (const sql of DIRECTORY_SCHEMA) db.run(sql);
    const directory = new Directory({ storage });
    bindOrgProject(db, createOrg(db, "personal", 1).orgId, "alpha", 2);
    const keys = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const base = {
      FORGE_CLOUD_PROJECT: "alpha",
      FORGE_V3_PROJECTS: "alpha",
      CLERK_ISSUER: "https://clerk.example",
      CLERK_CLIENT_ID: "client",
      FORGE_OWNER_SUBJECT: "user_Owner1",
      CLERK_REDIRECT_URI: origin + "/callback",
      DEVICE_LOGIN_HMAC_KEY: "A".repeat(43),
      DIRECTORY: { idFromName: (name: string) => name, get: () => directory },
      FORGE_BINDING_SIGNING_KEY: btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", keys.privateKey),
          ),
        ),
      ),
    };
    await expect(
      loginRoute(
        db,
        base,
        "loginstart",
        { device: "laptop", deviceKeyId },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      ),
    ).rejects.toMatchObject({ error: { code: "AUTH_CONFIG_UNAVAILABLE" } });
    await expect(
      loginRoute(
        db,
        {
          ...base,
          FORGE_BINDING_KID: "key",
          CLERK_REDIRECT_URI: "http://forge.example/callback",
        },
        "loginstart",
        { device: "laptop", deviceKeyId },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      ),
    ).rejects.toMatchObject({ error: { code: "AUTH_CONFIG_UNAVAILABLE" } });
  } finally {
    database.close();
  }
}, 10000);

test("signing server refuses relocation between preview and approval", async () => {
  const database = new Database(":memory:");
  try {
    const { storage } = browserStorage(database);
    const db = writableStore(storage);
    initializeLoginTables(db);
    for (const sql of DIRECTORY_SCHEMA) db.run(sql);
    const directory = new Directory({ storage });
    const zoneId = createOrg(db, "personal", 1).orgId;
    bindOrgProject(db, zoneId, "alpha", 2);
    const keys = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const env = {
      FORGE_CLOUD_PROJECT: "alpha",
      FORGE_V3_PROJECTS: "alpha",
      CLERK_ISSUER: "https://clerk.example",
      CLERK_CLIENT_ID: "client",
      FORGE_OWNER_SUBJECT: "user_Owner1",
      CLERK_REDIRECT_URI: origin + "/callback",
      DEVICE_LOGIN_HMAC_KEY: "A".repeat(43),
      DIRECTORY: { idFromName: (name: string) => name, get: () => directory },
      FORGE_BINDING_SIGNING_KEY: btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", keys.privateKey),
          ),
        ),
      ),
      FORGE_BINDING_KID: "key",
    };
    const start = (await (
      await loginRoute(
        db,
        env,
        "loginstart",
        { device: "laptop", session: "session", deviceKeyId },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      )
    ).json()) as Record<string, unknown>;
    const browser = (
      path: string,
      cookie = "",
      form?: Record<string, string>,
    ) =>
      deviceRoute(
        db,
        env,
        new Request(origin + path, {
          method: form ? "POST" : "GET",
          headers: { cookie, origin, "CF-Connecting-IP": address },
        }),
        "alpha",
        {
          upstream: {
            begin: (state) =>
              Promise.resolve(origin + "/callback?code=proof&state=" + state),
            verify: async (_, now) =>
              testIdentityVerifier(
                new Map([
                  [
                    "proof",
                    {
                      issuer: env.CLERK_ISSUER,
                      subject: env.FORGE_OWNER_SUBJECT,
                      audience: "client",
                      expiresAt: now + 60000,
                      authenticatedAt: now,
                    },
                  ],
                ]),
              ).verify("proof", "client", now),
          },
          redemption: { claimOnce: () => Promise.resolve(true) },
        },
        new URLSearchParams(form).toString(),
        "root",
      );
    const cookieOf = (response: Response) =>
      response.headers.get("set-cookie")!.split(";")[0]!;
    const cookie = cookieOf(await browser("/device"));
    const csrf = cookie.split("=")[1]!;
    const page = await (
      await browser("/device", cookie, { csrf, code: String(start.user_code) })
    ).text();
    const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
    const challenge = /name="challenge" value="([^"]+)"/.exec(page)![1]!;
    bindOrgProject(db, createOrg(db, "other", 3).orgId, "alpha", 4);
    const moved = await browser("/device/approve", cookie, {
      ticket,
      challenge,
      csrf,
      confirm: "yes",
    });
    expect(moved.status).toBe(400);
  } finally {
    database.close();
  }
}, 10000);

test("signing server refuses a tampered stored deviceKeyId", async () => {
  const database = new Database(":memory:");
  try {
    const { storage } = browserStorage(database);
    const db = writableStore(storage);
    initializeLoginTables(db);
    for (const sql of DIRECTORY_SCHEMA) db.run(sql);
    const directory = new Directory({ storage });
    bindOrgProject(db, createOrg(db, "personal", 1).orgId, "alpha", 2);
    const keys = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const env = {
      FORGE_CLOUD_PROJECT: "alpha",
      FORGE_V3_PROJECTS: "alpha",
      CLERK_ISSUER: "https://clerk.example",
      CLERK_CLIENT_ID: "client",
      FORGE_OWNER_SUBJECT: "user_Owner1",
      CLERK_REDIRECT_URI: origin + "/callback",
      DEVICE_LOGIN_HMAC_KEY: "A".repeat(43),
      DIRECTORY: { idFromName: (name: string) => name, get: () => directory },
      FORGE_BINDING_SIGNING_KEY: btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", keys.privateKey),
          ),
        ),
      ),
      FORGE_BINDING_KID: "key",
    };
    const start = (await (
      await loginRoute(
        db,
        env,
        "loginstart",
        { device: "laptop", session: "session", deviceKeyId },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      )
    ).json()) as Record<string, unknown>;
    const browser = (
      path: string,
      cookie = "",
      form?: Record<string, string>,
    ) =>
      deviceRoute(
        db,
        env,
        new Request(origin + path, {
          method: form ? "POST" : "GET",
          headers: { cookie, origin, "CF-Connecting-IP": address },
        }),
        "alpha",
        {
          upstream: {
            begin: (state) =>
              Promise.resolve(origin + "/callback?code=proof&state=" + state),
            verify: async (_, now) =>
              testIdentityVerifier(
                new Map([
                  [
                    "proof",
                    {
                      issuer: env.CLERK_ISSUER,
                      subject: env.FORGE_OWNER_SUBJECT,
                      audience: "client",
                      expiresAt: now + 60000,
                      authenticatedAt: now,
                    },
                  ],
                ]),
              ).verify("proof", "client", now),
          },
          redemption: { claimOnce: () => Promise.resolve(true) },
        },
        new URLSearchParams(form).toString(),
        "root",
      );
    const cookieOf = (response: Response) =>
      response.headers.get("set-cookie")!.split(";")[0]!;
    const cookie = cookieOf(await browser("/device"));
    const csrf = cookie.split("=")[1]!;
    const page = await (
      await browser("/device", cookie, { csrf, code: String(start.user_code) })
    ).text();
    const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
    const challenge = /name="challenge" value="([^"]+)"/.exec(page)![1]!;
    const chosen = await browser("/device/approve", cookie, {
      ticket,
      challenge,
      csrf,
      confirm: "yes",
    });
    expect(chosen.status).toBe(302);
    const row = database
      .query("SELECT state FROM domain_cloud_login WHERE id = 1")
      .get() as { state: string };
    const tampered = row.state.replaceAll(deviceKeyId, "b".repeat(64));
    expect(tampered).not.toBe(row.state);
    database
      .query("UPDATE domain_cloud_login SET state = ? WHERE id = 1")
      .run(tampered);
    const callback = await browser(
      chosen.headers.get("location")!.slice(origin.length),
      cookieOf(chosen),
    );
    expect(callback.status).toBeGreaterThanOrEqual(400);
    const polled = (await (
      await loginRoute(
        db,
        env,
        "loginpoll",
        { device_code: start.device_code },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      )
    ).json()) as Record<string, unknown>;
    expect(polled.credential).toBeUndefined();
  } finally {
    database.close();
  }
}, 10000);

test("project refuses restored directory generation", () =>
  flow("personal", "restore"));
test("signed login refuses loginmint", () => flow("personal", "mint-route"));
test("malformed signing key gives safe configuration failure", () =>
  flow("personal", "bad-key"));

test("sign refuses a binding when a newer assignment generation is accepted during its final check", async () => {
  const database = new Database(":memory:");
  try {
    const { storage } = browserStorage(database);
    const db = writableStore(storage);
    initializeLoginTables(db);
    for (const sql of DIRECTORY_SCHEMA) db.run(sql);
    const directory = new Directory({ storage });
    bindOrgProject(db, createOrg(db, "personal", 1).orgId, "alpha", 2);
    const keys = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const baseEnv = {
      FORGE_CLOUD_PROJECT: "alpha",
      FORGE_V3_PROJECTS: "alpha",
      CLERK_ISSUER: "https://clerk.example",
      CLERK_CLIENT_ID: "client",
      FORGE_OWNER_SUBJECT: "user_Owner1",
      CLERK_REDIRECT_URI: origin + "/callback",
      DEVICE_LOGIN_HMAC_KEY: "A".repeat(43),
      FORGE_BINDING_SIGNING_KEY: btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.exportKey("pkcs8", keys.privateKey),
          ),
        ),
      ),
      FORGE_BINDING_KID: "key",
    };
    const directEnv = {
      ...baseEnv,
      DIRECTORY: { idFromName: (name: string) => name, get: () => directory },
    };
    let minted = false;
    let injected = false;
    let revoked = false;
    const wrappedDirectory = {
      async fetch(request: Request) {
        const response = await directory.fetch(request);
        if (
          minted &&
          !injected &&
          new URL(request.url).pathname === "/project-zone"
        ) {
          injected = true;
          bindOrgProject(db, createOrg(db, "other", 3).orgId, "alpha", 4);
          const newerStart = await loginRoute(
            db,
            directEnv,
            "loginstart",
            { device: "other-laptop", deviceKeyId },
            address,
            "alpha",
            () => Promise.reject(new Error("unused")),
            null,
            "root",
          );
          expect(newerStart.status).toBe(200);
        }
        return response;
      },
    };
    const env = {
      ...baseEnv,
      DIRECTORY: {
        idFromName: (name: string) => name,
        get: () => wrappedDirectory,
      },
    };
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const start = (await (
      await loginRoute(
        db,
        env,
        "loginstart",
        { device: "laptop", session: "session", deviceKeyId },
        address,
        "alpha",
        () => Promise.reject(new Error("unused")),
        null,
        "root",
      )
    ).json()) as Record<string, unknown>;
    expect(start.ok).toBe(true);
    const browser = (
      path: string,
      cookie = "",
      form?: Record<string, string>,
    ) =>
      deviceRoute(
        db,
        env,
        new Request(origin + path, {
          method: form ? "POST" : "GET",
          headers: { cookie, origin, "CF-Connecting-IP": address },
        }),
        "alpha",
        {
          upstream: {
            begin: (state) =>
              Promise.resolve(origin + "/callback?code=proof&state=" + state),
            verify: async (_, now) =>
              testIdentityVerifier(
                new Map([
                  [
                    "proof",
                    {
                      issuer: env.CLERK_ISSUER,
                      subject: env.FORGE_OWNER_SUBJECT,
                      audience: "client",
                      expiresAt: now + 60_000,
                      authenticatedAt: now,
                    },
                  ],
                ]),
              ).verify("proof", "client", now),
          },
          redemption: { claimOnce: () => Promise.resolve(true) },
        },
        new URLSearchParams(form).toString(),
        "root",
      );
    const cookieOf = (response: Response) =>
      response.headers.get("set-cookie")!.split(";")[0]!;
    const cookie = cookieOf(await browser("/device"));
    const csrf = cookie.split("=")[1]!;
    const page = await (
      await browser("/device", cookie, { csrf, code: String(start.user_code) })
    ).text();
    const ticket = /name="ticket" value="([^"]+)"/.exec(page)![1]!;
    const challenge = /name="challenge" value="([^"]+)"/.exec(page)![1]!;
    const chosen = await browser("/device/approve", cookie, {
      ticket,
      challenge,
      csrf,
      confirm: "yes",
    });
    expect(chosen.status).toBe(302);
    const callback = await browser(
      chosen.headers.get("location")!.slice(origin.length),
      cookieOf(chosen),
    );
    expect(callback.status).toBe(200);
    const polledResponse = await loginRoute(
      db,
      env,
      "loginpoll",
      { device_code: start.device_code },
      address,
      "alpha",
      () => {
        minted = true;
        return Promise.resolve({
          device: "laptop",
          id: "0123456789abcdef",
          token: tokenFor(),
          expiresAt,
          revoke: () => {
            revoked = true;
          },
        });
      },
      null,
      "root",
    );
    expect(polledResponse.status).toBe(500);
    const polled = (await polledResponse.json()) as Record<string, unknown>;
    expect(injected).toBe(true);
    expect(polled).toMatchObject({ ok: false, error: "issuance_failed" });
    expect(polled.credential).toBeUndefined();
    expect(revoked).toBe(true);
  } finally {
    database.close();
  }
}, 10_000);

test(
  "a restored directory cannot authorize signing or acceptance below the signed project generation",
  () => flow("personal", "signed-restore"),
  5000,
);
test("disabled enrollment leaves the project untouched", async () => {
  const project = new Database(":memory:");
  try {
    const before = project.serialize();
    expect(
      await enrollment(
        writableStore(browserStorage(project).storage),
        {},
        "alpha",
        "root",
      ),
    ).toBeUndefined();
    expect(project.serialize()).toEqual(before);
  } finally {
    project.close();
  }
}, 5000);
for (const step of ["start", "member", "invalid", "move", "owner", "unsigned"])
  test(
    "Home start route " + step,
    () => flow("team", "home-" + step, step !== "unsigned"),
    5000,
  );

for (const kind of [
  "owner",
  "member",
  "agent",
  "stale",
  "deny",
  "expired",
  "no-key",
])
  test(
    "Home start decision for " + kind,
    async () => {
      await flow("org", "home-" + kind);
    },
    5000,
  );
