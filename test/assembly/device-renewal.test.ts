import { createRemote } from "../../src/assembly/remote-connect.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";

import { expect, test, setDefaultTimeout } from "bun:test";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  credentialStore,
  openCloudFiles,
  CREDENTIAL_FILE,
  type CredentialEntry,
} from "../../src/assembly/cloud-profile.ts";
import { resolveCredential } from "../../src/assembly/cloud-credential.ts";
import { createCloudLeaseClient } from "../../src/assembly/cloud-state-client.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import type { CloudFetch } from "../../src/ports/cloud-http.ts";
import { entry, sandbox, DAY, OTHER_PROJECT_ID } from "./cloud-fixture.ts";
import { createV3Host } from "../../cloud/src/serve-bridge.ts";
import { makeDatabase } from "../serve/support.ts";

setDefaultTimeout(30000);
const start = 1800000000000;
const half = start + 2 * DAY;
const pair = generateKeyPairSync("ed25519");
const hash = (token: string) =>
  createHash("sha256").update(token.split(".")[1]!).digest("hex");
const denied = () =>
  Response.json(
    {
      ok: false,
      error: {
        code: "AUTH_INVALID",
        message: "Token is not valid",
        retry: "never",
      },
    },
    { status: 401 },
  );
const busy = () =>
  Response.json(
    {
      ok: false,
      error: { code: "UNAVAILABLE", message: "Busy", retry: "safe" },
    },
    { status: 503 },
  );
const success = () =>
  Response.json({
    ok: true,
    op: "issue.list",
    status: "OK",
    result: { items: [] },
    warnings: [],
  });
async function fixture(
  change: Partial<CredentialEntry> = {},
  secrets?: Map<string, string>,
) {
  const s = sandbox();
  const files = openCloudFiles(s.home);
  const initial = entry(start, {
    expiresAt: new Date(start + 4 * DAY).toISOString(),
    renewal: { since: start },
    ...change,
  });
  const warnings: string[] = [];
  const state = {
    time: half,
    live: hash(initial.token),
    requests: [] as string[],
    bodies: [] as string[],
    fault: "",
    extra: undefined as CloudFetch | undefined,
  };
  const legacy = () =>
    Object.values(
      (
        JSON.parse(files.read(CREDENTIAL_FILE)!) as {
          entries: Record<string, CredentialEntry>;
        }
      ).entries,
    )[0]!;
  const saved = () => ({
    ...legacy(),
    renewal: Object.values(
      (
        JSON.parse(files.read("renewals.json")!) as {
          entries: Record<string, CredentialEntry["renewal"]>;
        }
      ).entries,
    )[0],
  });
  const fetch: CloudFetch = async (url, init) => {
    const token = init.headers.authorization!.slice(7);
    state.requests.push(url.endsWith("/command") ? "probe" : "renew");
    if (state.extra) return state.extra(url, init);
    if (state.fault === "busy probe" && url.endsWith("/command")) return busy();
    if (hash(token) !== state.live) return denied();
    if (url.endsWith("/command")) return success();
    state.bodies.push(init.body!);
    const { newHash } = JSON.parse(init.body!) as { newHash: string };
    if (state.fault === "404") return new Response(null, { status: 404 });
    if (state.fault === "unknown")
      return Response.json(
        { ok: false, error: { code: "UNKNOWN_COMMAND" } },
        { status: 400 },
      );
    if (state.fault === "clock") return denied();
    if (state.fault === "before send") throw Error(token);
    if (state.fault === "busy before") return busy();
    if (state.fault === "timeout")
      throw new DOMException(init.body, "TimeoutError");
    state.live = newHash;
    if (state.fault === "busy after") return busy();
    if (state.fault === "lost") throw Error(init.body);
    return Response.json({
      ok: true,
      value: { id: initial.id, expiresAt: state.time + 7 * DAY },
    });
  };
  const store = (mayWrite = true) =>
    credentialStore(files, {
      ...(secrets
        ? {
            handles: {
              backend: "memory" as const,
              get: (name: string) => Promise.resolve(secrets.get(name)),
              set: (name: string, value: string) => {
                secrets.set(name, value);
                return Promise.resolve(true as const);
              },
              delete: (name: string) => {
                secrets.delete(name);
                return Promise.resolve(true as const);
              },
            },
          }
        : {}),
      renewal: {
        root: s.deviceRoot,
        mayWrite,
        key: () => pair.privateKey,
        fetch,
        warn: (message) => warnings.push(message),
      },
    });
  await store().save(initial);
  const resolve = () => resolveCredential(store(), initial, state.time);
  return {
    state,
    initial,
    saved,
    legacy,
    resolve,
    store,
    files,
    fetch,
    warnings,
    close: () => s.close(),
  };
}
test("the profile stages a secret at half life and sends only a signed digest", async () => {
  const f = await fixture();
  try {
    const before = f.saved();
    await resolveCredential(f.store(false), f.initial, f.state.time);
    expect(f.warnings[0]).toContain("forge issue create");
    expect(f.saved()).toEqual(before);
    f.state.time--;
    expect((await f.resolve()).token).toBe(f.initial.token);
    expect(f.state.requests).toEqual([]);
    f.state.time++;
    const next = await f.resolve();
    expect(hash(next.token)).toBe(f.state.live);
    expect(next.token).not.toBe(f.initial.token);
    expect(f.saved().token).toBe(next.token);
    expect(f.saved().renewal?.pending).toBeUndefined();
    expect(f.state.bodies.join()).not.toContain(next.token.split(".")[1]!);
    expect(
      Object.keys(JSON.parse(f.state.bodies[0]!) as object).sort(),
    ).toEqual(["newHash", "signature", "time"]);
    await f.resolve();
    expect(f.state.requests).toEqual(["renew"]);
  } finally {
    f.close();
  }
});
test("repeated 503s preserve both credentials until the home recovers", async () => {
  const f = await fixture();
  try {
    f.state.fault = "busy before";
    expect((await f.resolve()).token).toBe(f.initial.token);
    const pending = f.saved().renewal!.pending!;
    expect(pending).toBeTruthy();
    for (const fault of [
      "busy probe",
      "busy before",
      "busy after",
      "busy probe",
    ]) {
      f.state.fault = fault;
      expect((await f.resolve()).token).toBe(f.initial.token);
      expect(f.saved().token).toBe(f.initial.token);
      expect(f.saved().renewal?.pending).toBe(pending);
    }
    f.state.fault = "";
    expect((await f.resolve()).token).toBe(pending);
    expect(f.saved().renewal?.pending).toBeUndefined();
    expect(f.state.bodies).toHaveLength(3);
    expect(f.warnings).toHaveLength(5);
  } finally {
    f.close();
  }
});
for (const fault of [
  "before send",
  "lost",
  "after answer",
  "busy before",
  "busy after",
  "timeout",
]) {
  test("reopens a staged renewal after " + fault, async () => {
    const f = await fixture();
    try {
      f.state.fault = fault;
      const write = f.files.write.bind(f.files);
      let writes = 0;
      f.files.write = (name, text) => {
        if (fault === "after answer" && ++writes === 2)
          throw Error("interrupted");
        write(name, text);
      };
      const current = await f.resolve();
      if (fault !== "after answer") expect(current.token).toBe(f.initial.token);
      const pending = f.saved().renewal!.pending!;
      expect(pending).toBeTruthy();
      expect(f.saved().token).toBe(f.initial.token);
      f.state.fault = "";
      const recovered = await f.resolve();
      expect(recovered.token).toBe(pending);
      expect(hash(recovered.token)).toBe(f.state.live);
      expect(f.state.requests).toEqual(
        ["before send", "busy before", "timeout"].includes(fault)
          ? ["renew", "probe", "renew"]
          : ["renew", "probe"],
      );
      const output = f.warnings.join();
      expect(output).toContain("Release claims");
      const { signature, newHash } = JSON.parse(f.state.bodies[0]!) as {
        signature: string;
        newHash: string;
      };
      for (const secret of [
        signature,
        hash(f.initial.token),
        newHash,
        pending,
        f.initial.token,
        pair.publicKey.export({ format: "jwk" }).x!,
      ])
        expect(output).not.toContain(secret);
    } finally {
      f.close();
    }
  });
}
for (const fault of ["404", "unknown"]) {
  test("older homes are asked at most daily on " + fault, async () => {
    const f = await fixture();
    try {
      f.state.fault = fault;
      await f.resolve();
      f.state.time += DAY - 1;
      expect((await f.resolve()).token).toBe(f.initial.token);
      expect(f.state.requests).toHaveLength(1);
      f.state.time++;
      await f.resolve();
      expect(f.state.requests).toHaveLength(2);
    } finally {
      f.close();
    }
  });
}
test("a bad clock warns while access works and expiry explains recovery", async () => {
  const f = await fixture();
  try {
    f.state.fault = "clock";
    expect((await f.resolve()).token).toBe(f.initial.token);
    expect(f.warnings[0]).toContain("clock");
    f.state.time += 3 * DAY;
    await expect(f.resolve()).rejects.toMatchObject({
      error: {
        code: "AUTH_EXPIRED",
        message:
          "Device access expired. Release claims first, mint a new keyed token and reconnect with forge remote connect.",
      },
    });
  } finally {
    f.close();
  }
});
test("a second process continues with the old token during one rotation", async () => {
  const f = await fixture();
  try {
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    f.state.extra = async () => {
      started.resolve();
      await finish.promise;
      return Response.json({
        ok: true,
        value: { id: f.initial.id, expiresAt: half + 7 * DAY },
      });
    };
    const first = f.resolve();
    await started.promise;
    try {
      expect((await f.resolve()).token).toBe(f.initial.token);
    } finally {
      finish.resolve();
    }
    expect((await first).token).not.toBe(f.initial.token);
    expect(f.state.requests).toEqual(["renew"]);
  } finally {
    f.close();
  }
});
for (const op of ["issue.list", "issue.create"]) {
  test(
    "after AUTH_INVALID only a read retries with a changed token for " + op,
    async () => {
      const f = await fixture();
      try {
        let calls = 0;
        const http = createCloudHttp({
          ...f.initial,
          fetch: async () => {
            calls++;
            if (calls === 1) {
              await f.resolve();
              return denied();
            }
            return success();
          },
        });
        const client = createCloudLeaseClient({
          credentials: f.store(),
          key: f.initial,
          now: () => half - 1,
          http,
        });
        const result = client.command(
          {
            op,
            input: {},
            requestId: randomUUID(),
            context: {
              actor: { kind: "human", id: "test" },
              device: { id: f.initial.device },
            },
          },
          () => true,
        );
        if (op === "issue.list")
          await expect(result).resolves.toEqual({ items: [] });
        else
          await expect(result).rejects.toMatchObject({
            error: { code: "AUTH_INVALID" },
          });
        expect(calls).toBe(op === "issue.list" ? 2 : 1);
      } finally {
        f.close();
      }
    },
  );
}
test("the real home accepts the device proof and the saved replacement", async () => {
  const host = createV3Host(),
    db = makeDatabase(),
    seal = "G".repeat(43);
  try {
    const device = await host.tokens.issue(
      db,
      seal,
      {
        device: "phone",
        session: "one",
        ttlMs: 4 * DAY,
        publicKey: pair.publicKey.export({ format: "jwk" }).x!,
      },
      start,
    );
    const f = await fixture({
      id: device.id,
      token: device.token,
      device: device.device,
      project: "proj",
    });
    try {
      f.state.extra = async (_url, init) => {
        const reply = await host.handler({
          project: "proj",
          route: "token/renew",
          state: false,
          body: init.body!,
          db,
          seal,
          auth: {
            kind: "device",
            tokenId: device.id,
            device: device.device,
            expiresAt: device.expiresAt,
            session: device.session,
          },
          now: half,
          method: "POST",
          search: "",
          presented: init.headers.authorization!.slice(7),
        });
        return Response.json(reply.body, { status: reply.status });
      };
      const next = await f.resolve();
      expect(next.token).not.toBe(device.token);
      expect(
        await host.tokens.authorize(db, seal, next.token, half),
      ).toMatchObject({ tokenId: device.id, expiresAt: half + 7 * DAY });
    } finally {
      f.close();
    }
  } finally {
    await host.close();
    db.close();
  }
});
test("connect with an expiry requires a mesh key", async () => {
  const s = sandbox();
  try {
    const remote = createRemote({
      ...s,
      env: {},
      signal: new AbortController().signal,
    });
    await expect(
      remote.connect({
        url: "https://forge.example.test",
        expiresAt: "2099-01-01T00:00:00Z",
      }),
    ).rejects.toMatchObject({
      error: {
        code: "INPUT_INVALID",
        message: "Run forge mesh key --name <device> first.",
      },
    });
    expect(meshIdentity(s.deviceRoot).read()).toBeUndefined();
  } finally {
    s.close();
  }
});

test("d2e2406bf reads the old bearer before and during renewal and the new bearer after it", async () => {
  const f = await fixture();
  const read = () => {
    const fields = f.legacy();
    expect(Object.keys(fields).sort()).toEqual(
      [
        "origin",
        "identity",
        "project",
        "localDevice",
        ...("enrollment" in fields ? ["enrollment"] : []),
        "device",
        "id",
        "token",
        "expiresAt",
        ...("session" in fields ? ["session"] : []),
      ].sort(),
    );
    return fields.token;
  };
  try {
    expect(read()).toBe(f.initial.token);
    f.state.fault = "lost";
    await f.resolve();
    expect(read()).toBe(f.initial.token);
    f.state.fault = "";
    await f.resolve();
    expect(hash(read())).toBe(f.state.live);
  } finally {
    f.close();
  }
});
for (const fault of ["missing", "broken", "unreadable"])
  test("valid bearer survives " + fault + " renewal state", async () => {
    const f = await fixture();
    try {
      if (fault === "missing") f.files.remove("renewals.json");
      if (fault === "broken") f.files.write("renewals.json", "{");
      if (fault === "unreadable") {
        const read = f.files.read.bind(f.files);
        f.files.read = (name) => {
          if (name === "renewals.json") throw Error();
          return read(name);
        };
      }
      let writes = 0;
      const write = f.files.write.bind(f.files);
      f.files.write = (...args) => {
        writes++;
        return write(...args);
      };
      expect((await f.resolve()).token).toBe(f.initial.token);
      expect(writes).toBe(0);
      expect(f.warnings).toHaveLength(fault === "missing" ? 0 : 1);
      expect(f.state.requests).toEqual([]);
    } finally {
      f.close();
    }
  });
test("a legacy profile with the unknown expiry sentinel makes no renewal request", async () => {
  const f = await fixture();
  try {
    const { renewal: _r, expiresAt: _e, ...legacy } = f.initial;
    await f.store().save(legacy);
    expect((await f.resolve()).token).toBe(legacy.token);
    expect(f.state.requests).toEqual([]);
  } finally {
    f.close();
  }
});

test("a crash after the credential write leaves an already promoted candidate", async () => {
  const f = await fixture();
  try {
    const write = f.files.write.bind(f.files);
    let writes = 0;
    f.files.write = (name, text) => {
      if (name === "renewals.json" && ++writes === 2)
        throw Error("interrupted");
      write(name, text);
    };
    const next = await f.resolve();
    expect(f.saved().renewal?.pending).toBe(next.token);
    expect(f.legacy().token).toBe(next.token);
    expect((await f.resolve()).token).toBe(next.token);
    expect(f.state.requests).toEqual(["renew"]);
  } finally {
    f.close();
  }
});
test("a reconnect by the old client invalidates a pending renewal and the next save prunes it", async () => {
  const f = await fixture();
  try {
    f.state.fault = "lost";
    await f.resolve();
    const old = f.legacy();
    const id = "bbbbbbbbbbbbbbbb";
    const replacement = { ...old, id, token: old.token.replace(old.id, id) };
    const name = [old.origin, old.identity, old.project].join("|");
    f.files.write(
      CREDENTIAL_FILE,
      JSON.stringify({ schema: 1, entries: { [name]: replacement } }),
    );
    expect((await f.resolve()).token).toBe(replacement.token);
    expect(f.state.requests).toEqual(["renew"]);
    await f.store().save(replacement);
    expect(f.saved().renewal).toBeUndefined();
  } finally {
    f.close();
  }
});

test("a pending handle survives unrelated credential cleanup and becomes the active handle", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({}, secrets);
  try {
    f.state.fault = "lost";
    await f.resolve();
    const pending = f.saved().renewal!.pending!;
    const name = pending.slice("forge-handle/1/".length);
    expect(name).toMatch(/^cloud-token\/[a-f0-9]{16}\/[a-f0-9]{16}$/);
    const candidate = secrets.get(name)!;
    expect(hash(candidate)).toBe(f.state.live);
    const other = entry(start, { identity: randomUUID(), project: "other" });
    await f.store().save(other);
    await f.store().save(other);
    expect(secrets.get(name)).toBe(candidate);
    expect(f.files.read("renewals.json")).not.toContain(candidate);
    f.state.fault = "";
    expect((await f.resolve()).token).toBe(candidate);
    expect(f.files.read(CREDENTIAL_FILE)).toContain(pending);
    expect(secrets.get(name)).toBe(candidate);
  } finally {
    f.close();
  }
});
for (const mode of ["file", "handles"]) {
  test(
    "shared loopback renewal survives a failed save in " + mode,
    async () => {
      const secrets =
        mode === "handles" ? new Map<string, string>() : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
        const other = {
          ...second,
          project: "other",
          identity: OTHER_PROJECT_ID,
        };
        await f.store().save(second);
        await f.store().save(other);
        const snapshot = () =>
          JSON.stringify(
            Object.values(
              (
                JSON.parse(f.files.read(CREDENTIAL_FILE)!) as {
                  entries: Record<string, CredentialEntry>;
                }
              ).entries,
            ).find((e) => e.project === "other"),
          );
        const before = snapshot();
        const write = f.files.write.bind(f.files);
        f.files.write = (name, text) => {
          if (name === CREDENTIAL_FILE) throw Error("crash");
          write(name, text);
        };
        await f.resolve();
        f.files.write = write;
        expect(f.saved().renewal?.pending).toBeDefined();
        const renewed = await f.resolve();
        expect(hash(renewed.token)).toBe(f.state.live);
        for (const writing of [false, true]) {
          const current = await resolveCredential(
            f.store(writing),
            second,
            half,
          );
          expect(current.token).toBe(renewed.token);
          expect(current.expiresAt).toBe(renewed.expiresAt);
        }
        expect(f.state.requests).toEqual(["renew", "probe"]);
        if (secrets) {
          expect(secrets.size).toBe(3);
          expect(f.store().lookup(second, half)?.token).not.toBe(
            f.store().lookup(f.initial, half)?.token,
          );
        }
        expect(snapshot()).toBe(before);
      } finally {
        f.close();
      }
    },
  );
}
test("a transient renewal read failure preserves another project's pending recovery", async () => {
  const f = await fixture();
  try {
    const other = {
      ...f.initial,
      project: "other",
      identity: OTHER_PROJECT_ID,
    };
    await f.store().save(other);
    f.state.fault = "before send";
    await resolveCredential(f.store(), other, half);
    expect(f.store().lookup(other, half)?.renewal?.pending).toBeDefined();
    const before = f.files.read("renewals.json");
    const read = f.files.read.bind(f.files);
    let reads = 0;
    f.files.read = (name) => {
      if (name === "renewals.json" && ++reads === 3) throw Error("transient");
      return read(name);
    };
    f.state.fault = "";
    await f.store().renew?.(f.initial, half);
    expect(f.files.read("renewals.json")).toBe(before);
    expect(f.legacy().token).toBe(f.initial.token);
  } finally {
    f.close();
  }
});
