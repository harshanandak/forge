import { drainCommands } from "../../src/assembly/command-drain.ts";
import { openCommandOutbox } from "../../src/assembly/command-outbox.ts";
import { selectCloud } from "../../src/assembly/cloud-authority.ts";
import { createCloudLogin } from "../../src/assembly/cloud-login.ts";
import { createRemote } from "../../src/assembly/remote-connect.ts";
import { meshIdentity } from "../../src/assembly/mesh-identity.ts";

import { expect, test, setDefaultTimeout } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  credentialStore,
  openCloudFiles,
  CREDENTIAL_FILE,
  type CredentialEntry,
} from "../../src/assembly/cloud-profile.ts";
import {
  resolveCredential,
  resolveProjectCredential,
} from "../../src/assembly/cloud-credential.ts";
import { createCloudLeaseClient } from "../../src/assembly/cloud-state-client.ts";
import { createCloudHttp } from "../../src/adapters/http/index.ts";
import type { CloudFetch } from "../../src/ports/cloud-http.ts";
import {
  bindingFor,
  entry,
  sandbox,
  DAY,
  OTHER_PROJECT_ID,
  PROJECT_ID,
  tokenFor,
} from "./cloud-fixture.ts";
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
  const store = (mayWrite = true, backend = secrets) =>
    credentialStore(files, {
      ...(backend
        ? {
            handles: {
              backend: "memory" as const,
              get: (name: string) => Promise.resolve(backend.get(name)),
              set: (name: string, value: string) => {
                backend.set(name, value);
                return Promise.resolve(true as const);
              },
              delete: (name: string) => {
                backend.delete(name);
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
    root: s.root,
    home: s.home,
    deviceRoot: s.deviceRoot,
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

for (const mode of ["file", "handles"]) {
  test(
    "lost renewal answer through A recovers through B and then A in " + mode,
    async () => {
      const secrets =
        mode === "handles" ? new Map<string, string>() : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
        const otherProject = {
          ...second,
          project: "other",
          identity: OTHER_PROJECT_ID,
        };
        const otherDevice = {
          ...f.initial,
          origin: "http://127.0.0.1:4203",
          id: "bbbbbbbbbbbbbbbb",
          token: f.initial.token.replace(f.initial.id, "bbbbbbbbbbbbbbbb"),
          device: "dev-2",
          localDevice: "dev-2",
        };
        await f.store().save(second);
        await f.store().save(otherProject);
        await f.store().save(otherDevice);
        const origins: string[] = [];
        f.state.extra = (url, init) => {
          origins.push(new URL(url).origin);
          const token = init.headers.authorization!.slice(7);
          if (hash(token) !== f.state.live) return Promise.resolve(denied());
          if (url.endsWith("/command")) return Promise.resolve(success());
          f.state.bodies.push(init.body!);
          const { newHash } = JSON.parse(init.body!) as { newHash: string };
          f.state.live = newHash;
          return Promise.reject(Error("lost"));
        };
        const untouched = () =>
          Object.entries(
            (
              JSON.parse(f.files.read(CREDENTIAL_FILE)!) as {
                entries: Record<string, CredentialEntry>;
              }
            ).entries,
          ).filter(([, e]) => e.project === "other" || e.id === otherDevice.id);
        const beforeUntouched = JSON.stringify(untouched());
        const write = f.files.write.bind(f.files);
        let renewalWrites = 0;
        f.files.write = (name, text) => {
          if (name === "renewals.json") renewalWrites++;
          write(name, text);
        };
        await f.resolve();
        expect(renewalWrites).toBe(1);
        const pendingEntries = (
          JSON.parse(f.files.read("renewals.json")!) as {
            entries: Record<string, CredentialEntry["renewal"]>;
          }
        ).entries;
        const pendingA =
          pendingEntries[
            [f.initial.origin, f.initial.identity, f.initial.project].join("|")
          ]?.pending;
        const pendingB =
          pendingEntries[
            [second.origin, second.identity, second.project].join("|")
          ]?.pending;
        expect(pendingA).toBeDefined();
        expect(pendingB).toBeDefined();
        if (secrets) expect(pendingB).not.toBe(pendingA);
        const fromB = await resolveCredential(f.store(), second, half);
        expect(hash(fromB.token)).toBe(f.state.live);
        const fromA = await f.resolve();
        expect(fromA.token).toBe(fromB.token);
        expect(origins).toEqual([f.initial.origin, second.origin]);
        expect(f.state.requests).toEqual(["renew", "probe"]);
        if (secrets) {
          expect(secrets.size).toBe(4);
          expect(f.store().lookup(second, half)?.token).not.toBe(
            f.store().lookup(f.initial, half)?.token,
          );
        }
        expect(
          f.store().lookup(f.initial, half)?.renewal?.pending,
        ).toBeUndefined();
        expect(
          f.store().lookup(second, half)?.renewal?.pending,
        ).toBeUndefined();
        expect(JSON.stringify(untouched())).toBe(beforeUntouched);
      } finally {
        f.close();
      }
    },
  );
}

for (const mode of ["file", "handles"]) {
  test(
    "a crash after staging renewals.json and before the request recovers through B in " +
      mode,
    async () => {
      const secrets =
        mode === "handles" ? new Map<string, string>() : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
        await f.store().save(second);
        const write = f.files.write.bind(f.files);
        f.files.write = (name, text) => {
          write(name, text);
          if (name === "renewals.json") throw Error("crash");
        };
        await f.resolve();
        f.files.write = write;
        expect(f.state.requests).toEqual([]);
        const pendingA = f.store().lookup(f.initial, half)?.renewal?.pending;
        const pendingB = f.store().lookup(second, half)?.renewal?.pending;
        expect(pendingA).toBeDefined();
        expect(pendingB).toBeDefined();
        if (secrets) expect(pendingB).not.toBe(pendingA);
        const origins: string[] = [];
        f.state.extra = (url, init) => {
          origins.push(new URL(url).origin);
          const token = init.headers.authorization!.slice(7);
          if (hash(token) !== f.state.live) return Promise.resolve(denied());
          if (url.endsWith("/command")) return Promise.resolve(success());
          const { newHash } = JSON.parse(init.body!) as { newHash: string };
          f.state.live = newHash;
          return Promise.resolve(
            Response.json({
              ok: true,
              value: { id: f.initial.id, expiresAt: half + 7 * DAY },
            }),
          );
        };
        const fromB = await resolveCredential(f.store(), second, half);
        expect(hash(fromB.token)).toBe(f.state.live);
        expect((await f.resolve()).token).toBe(fromB.token);
        expect(origins).toEqual([second.origin, second.origin]);
        expect(f.state.requests).toEqual(["probe", "renew"]);
        expect(
          f.store().lookup(f.initial, half)?.renewal?.pending,
        ).toBeUndefined();
        expect(
          f.store().lookup(second, half)?.renewal?.pending,
        ).toBeUndefined();
        if (secrets) expect(secrets.size).toBe(2);
      } finally {
        f.close();
      }
    },
  );
}

test("staging the second sibling handle fails with nothing sent and nothing left behind", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
    await f.store().save(second);
    const beforeHandles = [...secrets.keys()].sort();
    const beforeRenewals = f.files.read("renewals.json");
    let sets = 0;
    const store = credentialStore(f.files, {
      handles: {
        backend: "memory",
        get: (name: string) => Promise.resolve(secrets.get(name)),
        set: (name: string, value: string) => {
          if (++sets === 2)
            return Promise.resolve({
              kind: "unavailable" as const,
              reason: "full",
              remedy: "retry",
            });
          secrets.set(name, value);
          return Promise.resolve(true as const);
        },
        delete: (name: string) => {
          secrets.delete(name);
          return Promise.resolve(true as const);
        },
      },
      renewal: {
        root: f.initial.origin,
        mayWrite: true,
        key: () => pair.privateKey,
        fetch: f.fetch,
        warn: (message) => f.warnings.push(message),
      },
    });
    const result = await resolveCredential(store, f.initial, half);
    expect(result.token).toBe(f.initial.token);
    expect(f.state.requests).toEqual([]);
    expect(f.files.read("renewals.json")).toBe(beforeRenewals);
    expect([...secrets.keys()].sort()).toEqual(beforeHandles);
  } finally {
    f.close();
  }
});

test("a 404 refusal clears pending state and drops staged handles for all siblings", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
    await f.store().save(second);
    const beforeHandles = [...secrets.keys()].sort();
    f.state.fault = "404";
    expect((await f.resolve()).token).toBe(f.initial.token);
    expect(f.store().lookup(f.initial, half)?.renewal?.pending).toBeUndefined();
    expect(f.store().lookup(second, half)?.renewal?.pending).toBeUndefined();
    expect(f.store().lookup(f.initial, half)?.renewal?.retry).toBe(half + DAY);
    expect(f.store().lookup(second, half)?.renewal?.retry).toBe(half + DAY);
    expect([...secrets.keys()].sort()).toEqual(beforeHandles);
  } finally {
    f.close();
  }
});

for (const mode of ["file", "handles"]) {
  for (const kind of ["connect", "reconnect"]) {
    test(
      "sibling " +
        kind +
        " after A fails to apply keeps every sibling on the same token in " +
        mode,
      async () => {
        const secrets =
          mode === "handles" ? new Map<string, string>() : undefined;
        const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
        try {
          const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
          if (kind === "reconnect") await f.store().save(second);
          f.state.fault = "busy before";
          expect((await f.resolve()).token).toBe(f.initial.token);
          const pendingA = f.store().lookup(f.initial, half)?.renewal?.pending;
          expect(pendingA).toBeDefined();
          if (kind === "connect") {
            const { renewal: _r, ...withoutRenewal } = second;
            await f.store().save(withoutRenewal);
          } else {
            await f.store().save({ ...second, renewal: { since: start } });
          }
          expect(
            f.store().lookup(second, half)?.renewal?.pending,
          ).toBeUndefined();
          f.state.fault = "lost";
          const bAttempt = await resolveCredential(f.store(), second, half);
          expect(bAttempt.token).toBe(f.initial.token);
          const renewalsAfterStage = (
            JSON.parse(f.files.read("renewals.json")!) as {
              entries: Record<string, CredentialEntry["renewal"]>;
            }
          ).entries;
          const stagedA =
            renewalsAfterStage[
              [f.initial.origin, f.initial.identity, f.initial.project].join(
                "|",
              )
            ]?.pending;
          const stagedB =
            renewalsAfterStage[
              [second.origin, second.identity, second.project].join("|")
            ]?.pending;
          expect(stagedA).toBeDefined();
          expect(stagedB).toBeDefined();
          const readPending = (ref: string) =>
            secrets ? secrets.get(ref.slice("forge-handle/1/".length)) : ref;
          expect(readPending(stagedA!)).toBe(readPending(pendingA!));
          expect(readPending(stagedB!)).toBe(readPending(pendingA!));
          f.state.fault = "";
          const fromA = await f.resolve();
          const fromB = await resolveCredential(f.store(), second, half);
          expect(fromA.token).toBe(fromB.token);
          expect(hash(fromA.token)).toBe(f.state.live);
          expect(
            f.store().lookup(f.initial, half)?.renewal?.pending,
          ).toBeUndefined();
          expect(
            f.store().lookup(second, half)?.renewal?.pending,
          ).toBeUndefined();
          if (secrets) {
            expect(secrets.size).toBe(2);
            expect(f.store().lookup(second, half)?.token).not.toBe(
              f.store().lookup(f.initial, half)?.token,
            );
          }
        } finally {
          f.close();
        }
      },
    );
  }
}

test("plain pending token promotes into a handle after another login migrates the entry", async () => {
  const f = await fixture({ origin: "http://127.0.0.1:4201" });
  try {
    f.state.fault = "lost";
    await f.resolve();
    const pendingPlain = f.saved().renewal!.pending!;
    expect(pendingPlain).toStartWith("fct_");
    const secrets = new Map<string, string>();
    const withHandles = (mayWrite = true) =>
      credentialStore(f.files, {
        handles: {
          backend: "memory",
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
        renewal: {
          root: f.initial.origin,
          mayWrite,
          key: () => pair.privateKey,
          fetch: f.fetch,
          warn: (message) => f.warnings.push(message),
        },
      });
    const other = entry(start, {
      origin: "http://127.0.0.1:4209",
      identity: OTHER_PROJECT_ID,
      project: "other",
      id: "cccccccccccccccc",
      token: f.initial.token.replace(f.initial.id, "cccccccccccccccc"),
    });
    await withHandles().save(other);
    expect(withHandles().lookup(f.initial, half)?.token).toStartWith(
      "forge-handle/1/",
    );
    expect(withHandles().lookup(f.initial, half)?.renewal?.pending).toBe(
      pendingPlain,
    );
    f.state.fault = "";
    const recovered = await resolveCredential(withHandles(), f.initial, half);
    expect(recovered.token).toBe(pendingPlain);
    expect(hash(recovered.token)).toBe(f.state.live);
    const stored = withHandles().lookup(f.initial, half)!;
    expect(stored.token).toStartWith("forge-handle/1/");
    expect(stored.renewal?.pending).toBeUndefined();
    expect(secrets.get(stored.token.slice("forge-handle/1/".length))).toBe(
      pendingPlain,
    );
    expect(secrets.size).toBe(2);
  } finally {
    f.close();
  }
});

test("replacing a sibling pending handle with a different token drops the old handle only after saving", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
    await f.store().save(second);
    const keyA = [f.initial.origin, f.initial.identity, f.initial.project].join(
      "|",
    );
    const keyB = [second.origin, second.identity, second.project].join("|");
    const staleHandle = `cloud-token/${f.initial.id}/0123456789abcdef`;
    const staleToken = `fct_${f.initial.id}.${"Z".repeat(43)}`;
    secrets.set(staleHandle, staleToken);
    f.files.write(
      "renewals.json",
      JSON.stringify({
        schema: 1,
        entries: {
          [keyA]: { id: f.initial.id, since: start },
          [keyB]: {
            id: f.initial.id,
            since: start,
            pending: `forge-handle/1/${staleHandle}`,
            sent: half - 1000,
          },
        },
      }),
    );
    const third = { ...f.initial, origin: "http://127.0.0.1:4203" };
    await f.store().save(third);
    const keyC = [third.origin, third.identity, third.project].join("|");
    const otherHandle = `cloud-token/${f.initial.id}/fedcba9876543210`;
    const otherToken = `fct_${f.initial.id}.${"Y".repeat(43)}`;
    secrets.set(otherHandle, otherToken);
    const current = JSON.parse(f.files.read("renewals.json")!) as {
      entries: Record<string, CredentialEntry["renewal"] & { id: string }>;
    };
    current.entries[keyC] = {
      id: f.initial.id,
      since: start,
      pending: `forge-handle/1/${otherHandle}`,
      sent: half - 1000,
    };
    f.files.write("renewals.json", JSON.stringify(current));
    const write = f.files.write.bind(f.files);
    f.files.write = (name, text) => {
      if (name === "renewals.json") throw Error("crash before save");
      write(name, text);
    };
    f.state.fault = "busy before";
    await f.resolve();
    f.files.write = write;
    expect(secrets.has(otherHandle)).toBe(true);
    f.state.fault = "";
    const recovered = await f.resolve();
    expect(recovered.token).toBe(staleToken);
    expect(secrets.has(otherHandle)).toBe(false);
    expect(secrets.has(staleHandle)).toBe(true);
    expect(
      secrets.get(
        f.store().lookup(third, half)!.token.slice("forge-handle/1/".length),
      ),
    ).toBe(staleToken);
  } finally {
    f.close();
  }
});

test("resolveCredential re-reads a saved entry once when a concurrent renewal deletes the old handle", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    const base = f.store();
    const oldEntry = base.lookup(f.initial, half - 1)!;
    const oldHandle = oldEntry.token.slice("forge-handle/1/".length);
    const newHandle = `cloud-token/${f.initial.id}/fedcba0123456789`;
    const newRef = `forge-handle/1/${newHandle}`;
    const newToken = `fct_${f.initial.id}.${"N".repeat(43)}`;
    const asked: string[] = [];
    let lookups = 0;
    const store = {
      lookup(
        key: Parameters<typeof base.lookup>[0],
        nowMs: Parameters<typeof base.lookup>[1],
      ) {
        lookups++;
        return base.lookup(key, nowMs);
      },
      handles: {
        backend: "memory" as const,
        get(name: string) {
          asked.push(name);
          if (name === oldHandle) {
            secrets.set(newHandle, newToken);
            secrets.delete(oldHandle);
            const raw = JSON.parse(f.files.read(CREDENTIAL_FILE)!) as {
              schema: number;
              entries: Record<string, CredentialEntry>;
            };
            const key = [
              f.initial.origin,
              f.initial.identity,
              f.initial.project,
            ].join("|");
            raw.entries[key] = { ...raw.entries[key]!, token: newRef };
            f.files.write(CREDENTIAL_FILE, JSON.stringify(raw));
            return Promise.resolve(undefined);
          }
          return Promise.resolve(secrets.get(name));
        },
        set: (name: string, value: string) => {
          secrets.set(name, value);
          return Promise.resolve(true as const);
        },
        delete: (name: string) => {
          secrets.delete(name);
          return Promise.resolve(true as const);
        },
      },
      renew: (key: Parameters<typeof base.lookup>[0], now: number) =>
        base.renew!(key, now),
    };
    const resolved = await resolveCredential(store, f.initial, half - 1);
    expect(resolved.token).toBe(newToken);
    expect(asked).toEqual([oldHandle, newHandle]);
    expect(lookups).toBe(2);
  } finally {
    f.close();
  }
});

test("resolveCredential still fails with AUTH_REQUIRED after one re-read when a handle is gone", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    const base = f.store();
    const oldHandle = base
      .lookup(f.initial, half - 1)!
      .token.slice("forge-handle/1/".length);
    secrets.delete(oldHandle);
    const asked: string[] = [];
    let lookups = 0;
    const store = {
      lookup(
        key: Parameters<typeof base.lookup>[0],
        nowMs: Parameters<typeof base.lookup>[1],
      ) {
        lookups++;
        return base.lookup(key, nowMs);
      },
      handles: {
        backend: "memory" as const,
        get(name: string) {
          asked.push(name);
          return Promise.resolve(secrets.get(name));
        },
        set: (name: string, value: string) => {
          secrets.set(name, value);
          return Promise.resolve(true as const);
        },
        delete: (name: string) => {
          secrets.delete(name);
          return Promise.resolve(true as const);
        },
      },
    };
    await expect(
      resolveCredential(store, f.initial, half - 1),
    ).rejects.toMatchObject({
      error: { code: "AUTH_REQUIRED" },
    });
    expect(asked).toEqual([oldHandle]);
    expect(lookups).toBe(2);
  } finally {
    f.close();
  }
});

for (const mode of ["file", "handles"]) {
  for (const removed of [false, true]) {
    test(
      "sibling without expiry recovers after A loses its renewal answer" +
        (removed ? " and A is removed" : "") +
        " in " +
        mode,
      async () => {
        const secrets =
          mode === "handles" ? new Map<string, string>() : undefined;
        const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
        try {
          const {
            expiresAt: _e,
            renewal: _r,
            ...noExpiry
          } = { ...f.initial, origin: "http://127.0.0.1:4202" };
          await f.store().save(noExpiry);
          const oldHandleB = secrets
            ? f
                .store()
                .lookup(noExpiry, half - 1)!
                .token.slice("forge-handle/1/".length)
            : undefined;
          f.state.fault = "lost";
          await f.resolve();
          if (removed) {
            await f.store().remove(f.initial, {
              checkActive: () => {},
              checkBinding: () => {},
              removeBinding: () => {},
            });
          }
          f.state.fault = "";
          const fromB = await resolveCredential(f.store(), noExpiry, half);
          expect(hash(fromB.token)).toBe(f.state.live);
          expect(fromB.expiresAt).toBe(new Date(half + 7 * DAY).toISOString());
          expect(
            f.store().lookup(noExpiry, half)?.renewal?.pending,
          ).toBeUndefined();
          if (!removed) {
            const fromA = await f.resolve();
            expect(fromA.token).toBe(fromB.token);
            expect(f.state.requests).toEqual(["renew", "probe"]);
          } else {
            expect(f.state.requests).toEqual(["renew", "probe"]);
          }
          if (secrets) {
            expect(secrets.has(oldHandleB!)).toBe(false);
            expect(secrets.size).toBe(removed ? 1 : 2);
          }
        } finally {
          f.close();
        }
      },
    );
  }
}

test("an entry with no expiry and no pending token never starts a renewal", async () => {
  const f = await fixture();
  try {
    const { renewal: _r, expiresAt: _e, ...legacy } = f.initial;
    await f.store().save(legacy);
    let reads = 0;
    const read = f.files.read.bind(f.files);
    f.files.read = (name) => {
      if (name === "renewals.json") reads++;
      return read(name);
    };
    expect((await f.resolve()).token).toBe(legacy.token);
    expect(f.state.requests).toEqual([]);
    expect(reads).toBe(1);
  } finally {
    f.close();
  }
});

test("reconnect replaces a readable but unparseable renewals.json", async () => {
  const f = await fixture();
  try {
    f.files.write("renewals.json", "{");
    await f.store().save({ ...f.initial, renewal: { since: half } });
    expect(f.warnings).toEqual([]);
    const parsed = JSON.parse(f.files.read("renewals.json")!) as {
      schema: number;
      entries: Record<string, { id: string; since: number }>;
    };
    expect(parsed.schema).toBe(1);
    const key = [f.initial.origin, f.initial.identity, f.initial.project].join(
      "|",
    );
    expect(parsed.entries[key]).toEqual({ id: f.initial.id, since: half });
  } finally {
    f.close();
  }
});

test("reconnect refuses to overwrite renewals.json when reading it fails", async () => {
  const f = await fixture();
  try {
    f.files.write("renewals.json", "{");
    const read = f.files.read.bind(f.files);
    f.files.read = (name) => {
      if (name === "renewals.json") throw Error("unreadable");
      return read(name);
    };
    await f.store().save({ ...f.initial, renewal: { since: half } });
    expect(f.warnings).toEqual(["Could not save device renewal state."]);
    f.files.read = read;
    expect(f.files.read("renewals.json")).toBe("{");
  } finally {
    f.close();
  }
});

for (const mode of ["file", "handles"]) {
  test(
    "sibling without expiry stops at the sibling expiry after AUTH_INVALID in " +
      mode,
    async () => {
      const secrets =
        mode === "handles" ? new Map<string, string>() : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        const {
          expiresAt: _e,
          renewal: _r,
          ...noExpiry
        } = { ...f.initial, origin: "http://127.0.0.1:4202" };
        await f.store().save(noExpiry);
        f.state.fault = "busy before";
        await f.resolve();
        f.state.fault = "";
        f.state.requests.length = 0;
        const expired = start + 4 * DAY;
        const result = await resolveCredential(f.store(), noExpiry, expired);
        expect(result.token).toBe(f.initial.token);
        expect(f.state.requests).toEqual(["probe"]);
      } finally {
        f.close();
      }
    },
  );
}

for (const mode of ["file", "handles"]) {
  test(
    "a read succeeds during an in-flight renewal using the pending token in " +
      mode,
    async () => {
      const secrets =
        mode === "handles" ? new Map<string, string>() : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        f.state.extra = async (_url, init) => {
          const { newHash } = JSON.parse(init.body!) as { newHash: string };
          f.state.live = newHash;
          started.resolve();
          await release.promise;
          return Response.json({
            ok: true,
            value: { id: f.initial.id, expiresAt: half + 7 * DAY },
          });
        };
        const renewing = f.resolve();
        await started.promise;
        let writes = 0;
        const write = f.files.write.bind(f.files);
        f.files.write = (name, text) => {
          writes++;
          write(name, text);
        };
        const sent: string[] = [];
        const http = createCloudHttp({
          ...f.initial,
          fetch: (_url, init) => {
            const token = init.headers.authorization!.slice(7);
            sent.push(token);
            return Promise.resolve(
              hash(token) === f.state.live ? success() : denied(),
            );
          },
        });
        const client = createCloudLeaseClient({
          credentials: f.store(false),
          key: f.initial,
          now: () => half - 1,
          http,
        });
        try {
          const result = await client.command(
            {
              op: "issue.list",
              input: {},
              requestId: randomUUID(),
              context: {
                actor: { kind: "human", id: "test" },
                device: { id: f.initial.device },
              },
            },
            () => true,
          );
          expect(result).toEqual({ items: [] });
          expect(sent).toHaveLength(2);
          expect(sent[0]).toBe(f.initial.token);
          expect(hash(sent[1]!)).toBe(f.state.live);
          expect(writes).toBe(0);
        } finally {
          release.resolve();
          await renewing;
        }
      } finally {
        f.close();
      }
    },
  );
}

for (const scenario of ["no pending", "unknown pending", "unreadable handle"]) {
  test(
    "a read refused with AUTH_INVALID and " + scenario + " stops cleanly",
    async () => {
      const secrets =
        scenario === "unreadable handle"
          ? new Map<string, string>()
          : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        if (scenario !== "no pending") {
          f.state.fault = "before send";
          await f.resolve();
          f.state.fault = "";
          if (scenario === "unreadable handle") {
            const pending = f
              .store()
              .lookup(f.initial, half)!
              .renewal!.pending!.slice("forge-handle/1/".length);
            secrets!.delete(pending);
          }
        }
        const sent: string[] = [];
        const http = createCloudHttp({
          ...f.initial,
          fetch: (_url, init) => {
            sent.push(init.headers.authorization!.slice(7));
            return Promise.resolve(denied());
          },
        });
        const client = createCloudLeaseClient({
          credentials: f.store(false),
          key: f.initial,
          now: () => half - 1,
          http,
        });
        await expect(
          client.command(
            {
              op: "issue.list",
              input: {},
              requestId: randomUUID(),
              context: {
                actor: { kind: "human", id: "test" },
                device: { id: f.initial.device },
              },
            },
            () => true,
          ),
        ).rejects.toMatchObject({ error: { code: "AUTH_INVALID" } });
        expect(sent).toHaveLength(scenario === "unknown pending" ? 2 : 1);
      } finally {
        f.close();
      }
    },
  );
}

for (const mode of ["file", "handles"]) {
  for (const accepted of [true, false]) {
    test(
      "read after old expiry uses pending token directly (" +
        (accepted ? "accepted" : "refused") +
        ") in " +
        mode,
      async () => {
        const secrets =
          mode === "handles" ? new Map<string, string>() : undefined;
        const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
        try {
          f.state.fault = accepted ? "lost" : "before send";
          await f.resolve();
          f.state.fault = "";
          const beforeCreds = f.files.read(CREDENTIAL_FILE);
          const beforeRenewals = f.files.read("renewals.json");
          let writes = 0;
          const write = f.files.write.bind(f.files);
          f.files.write = (name, text) => {
            writes++;
            write(name, text);
          };
          const sent: string[] = [];
          const http = createCloudHttp({
            ...f.initial,
            fetch: (_url, init) => {
              const token = init.headers.authorization!.slice(7);
              sent.push(token);
              return Promise.resolve(
                accepted && hash(token) === f.state.live ? success() : denied(),
              );
            },
          });
          const expired = start + 4 * DAY;
          const client = createCloudLeaseClient({
            credentials: f.store(false),
            key: f.initial,
            now: () => expired,
            http,
          });
          const call = client.command(
            {
              op: "issue.list",
              input: {},
              requestId: randomUUID(),
              context: {
                actor: { kind: "human", id: "test" },
                device: { id: f.initial.device },
              },
            },
            () => true,
          );
          if (accepted) {
            await expect(call).resolves.toEqual({ items: [] });
            expect(hash(sent[0]!)).toBe(f.state.live);
          } else {
            await expect(call).rejects.toMatchObject({
              error: {
                code: "AUTH_EXPIRED",
                message:
                  "Device access expired. Release claims first, mint a new keyed token and reconnect with forge remote connect.",
              },
            });
          }
          expect(sent).toHaveLength(1);
          expect(writes).toBe(0);
          expect(f.files.read(CREDENTIAL_FILE)).toBe(beforeCreds);
          expect(f.files.read("renewals.json")).toBe(beforeRenewals);
        } finally {
          f.close();
        }
      },
    );
  }
}

for (const mode of ["file", "handles"]) {
  for (const withExpiry of [false, true]) {
    test(
      "connect during a lost renewal answer keeps pending so the next call recovers in " +
        mode +
        (withExpiry ? " with expiry" : ""),
      async () => {
        const secrets =
          mode === "handles" ? new Map<string, string>() : undefined;
        const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
        try {
          const handles = secrets
            ? {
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
              }
            : {
                kind: "unavailable" as const,
                reason: "none",
                remedy: "none",
              };
          let loseOnProof = true;
          let pendingBefore: string | undefined;
          let sentBefore: number | undefined;
          const remote = createRemote({
            root: f.root,
            home: f.home,
            deviceRoot: f.deviceRoot,
            env: { FORGE_DEVICE_ID: f.initial.device },
            signal: new AbortController().signal,
            now: () => f.state.time,
            healthCheck: () => Promise.resolve(true),
            readStdin: () => Promise.resolve(`${f.initial.token}\n`),
            handles,
            fetch: async (url, init) => {
              if (loseOnProof) {
                loseOnProof = false;
                f.state.fault = "lost";
                await f.resolve();
                f.state.fault = "";
                pendingBefore = f.store().lookup(f.initial, half)
                  ?.renewal?.pending;
                sentBefore = f.store().lookup(f.initial, half)?.renewal?.sent;
                return success();
              }
              return f.fetch(url, init);
            },
          });
          if (withExpiry) {
            const before = await f.store().snapshot!(
              f.initial,
              f.initial.device,
              f.initial.id,
            );
            f.state.fault = "lost";
            await f.resolve();
            f.state.fault = "";
            pendingBefore = f.store().lookup(f.initial, half)?.renewal?.pending;
            sentBefore = f.store().lookup(f.initial, half)?.renewal?.sent;
            await f
              .store()
              .save(
                { ...f.initial, renewal: { since: f.state.time } },
                () => "unchanged",
                undefined,
                undefined,
                undefined,
                false,
                undefined,
                false,
                before,
              );
          } else {
            await remote.connect({
              url: f.initial.origin,
              project: f.initial.project,
              tokenStdin: true,
            });
          }
          expect(pendingBefore).toBeDefined();
          expect(sentBefore).toBe(f.state.time);
          const afterConnect = f.saved().renewal;
          expect(afterConnect?.pending).toBe(pendingBefore);
          expect(afterConnect?.sent).toBe(sentBefore);
          const recovered = await f.resolve();
          expect(hash(recovered.token)).toBe(f.state.live);
          expect(
            f.store().lookup(f.initial, f.state.time)?.renewal?.pending,
          ).toBeUndefined();
        } finally {
          f.close();
        }
      },
    );
  }
}

for (const mode of ["file", "handles"]) {
  test(
    "connect to a new tunnel address carries pending and sent from the earlier sibling in " +
      mode,
    async () => {
      const secrets =
        mode === "handles" ? new Map<string, string>() : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        f.state.fault = "lost";
        await f.resolve();
        f.state.fault = "";
        const pendingBefore = f.store().lookup(f.initial, half)
          ?.renewal?.pending;
        const sentBefore = f.store().lookup(f.initial, half)?.renewal?.sent;
        expect(pendingBefore).toBeDefined();
        expect(sentBefore).toBe(f.state.time);
        const nextOrigin = "http://127.0.0.1:4202";
        const { renewal: _r, ...nextEntry } = {
          ...f.initial,
          origin: nextOrigin,
        };
        const snapshot = await f.store().snapshot!(
          nextEntry,
          nextEntry.device,
          nextEntry.id,
        );
        await f.store().save(
          nextEntry,
          () => "created",
          undefined,
          (old) => old === f.initial.origin,
          undefined,
          false,
          undefined,
          false,
          snapshot,
        );
        const after = f.store().lookup(nextEntry, -Infinity)?.renewal;
        expect(after?.pending).toBe(pendingBefore);
        expect(after?.sent).toBe(sentBefore);
        const recovered = await resolveCredential(
          f.store(),
          nextEntry,
          f.state.time,
        );
        expect(hash(recovered.token)).toBe(f.state.live);
        expect(
          f.store().lookup(nextEntry, f.state.time)?.renewal?.pending,
        ).toBeUndefined();
      } finally {
        f.close();
      }
    },
  );
}

for (const mode of ["file", "handles"]) {
  for (const withExpiry of [false, true]) {
    test(
      "connect with another token id drops the old waiting renewal and keeps another project's renewal in " +
        mode +
        (withExpiry ? " with expiry" : ""),
      async () => {
        const secrets =
          mode === "handles" ? new Map<string, string>() : undefined;
        const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
        try {
          const other = entry(start, {
            origin: "http://127.0.0.1:4202",
            identity: OTHER_PROJECT_ID,
            project: "other",
            id: "bbbbbbbbbbbbbbbb",
            token: tokenFor("bbbbbbbbbbbbbbbb", "B".repeat(43)),
            renewal: { since: start },
          });
          await f.store().save(other);
          f.state.fault = "lost";
          await f.resolve();
          f.state.fault = "";
          const pendingBefore = f.store().lookup(f.initial, half)
            ?.renewal?.pending;
          expect(pendingBefore).toBeDefined();
          const replacementId = "cccccccccccccccc";
          const replacement = tokenFor(replacementId, "C".repeat(43));
          const handles = secrets
            ? {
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
              }
            : {
                kind: "unavailable" as const,
                reason: "none",
                remedy: "none",
              };
          if (withExpiry) {
            const before = await f.store().snapshot!(
              f.initial,
              f.initial.device,
              replacementId,
            );
            await f.store().save(
              {
                ...f.initial,
                id: replacementId,
                token: replacement,
                renewal: { since: f.state.time },
              },
              () => "unchanged",
              undefined,
              undefined,
              undefined,
              false,
              undefined,
              false,
              before,
            );
          } else {
            const remote = createRemote({
              root: f.root,
              home: f.home,
              deviceRoot: f.deviceRoot,
              env: { FORGE_DEVICE_ID: f.initial.device },
              signal: new AbortController().signal,
              now: () => f.state.time,
              healthCheck: () => Promise.resolve(true),
              readStdin: () => Promise.resolve(`${replacement}\n`),
              handles,
              fetch: () => Promise.resolve(success()),
            });
            await remote.connect({
              url: f.initial.origin,
              project: f.initial.project,
              tokenStdin: true,
            });
          }
          const rawRenewals = JSON.parse(f.files.read("renewals.json")!) as {
            entries: Record<
              string,
              { id: string; since: number; pending?: string; sent?: number }
            >;
          };
          const replaced = Object.values(rawRenewals.entries).find(
            (r) => r.id === replacementId,
          );
          if (withExpiry) expect(replaced).toBeDefined();
          else expect(replaced).toBeUndefined();
          expect(replaced?.pending).toBeUndefined();
          expect(replaced?.sent).toBeUndefined();
          expect(f.store().lookup(f.initial, -Infinity)?.id).toBe(
            replacementId,
          );
          expect(
            f.store().lookup(f.initial, -Infinity)?.renewal?.pending,
          ).toBeUndefined();
          expect(f.store().lookup(other, -Infinity)?.renewal?.since).toBe(
            start,
          );
          expect(
            f.warnings.some((w) =>
              w.includes("Device renewal state unavailable"),
            ),
          ).toBe(false);
        } finally {
          f.close();
        }
      },
    );
  }
}

for (const mode of ["file", "handles"]) {
  test(
    "connect carries the newest waiting renewal among matching siblings in " +
      mode,
    async () => {
      const secrets =
        mode === "handles" ? new Map<string, string>() : undefined;
      const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
      try {
        const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
        const { renewal: _r2, ...secondPlain } = second;
        await f.store().save(secondPlain);
        const third = { ...f.initial, origin: "http://127.0.0.1:4203" };
        const { renewal: _r3, ...thirdPlain } = third;
        const rawCreds = JSON.parse(f.files.read(CREDENTIAL_FILE)!) as {
          entries: Record<string, CredentialEntry>;
        };
        const firstKey = Object.keys(rawCreds.entries).find(
          (k) => rawCreds.entries[k]!.origin === f.initial.origin,
        )!;
        const secondKey = Object.keys(rawCreds.entries).find(
          (k) => rawCreds.entries[k]!.origin === second.origin,
        )!;
        const olderPending = tokenFor(f.initial.id, "P".repeat(43));
        const newerPending = tokenFor(f.initial.id, "Q".repeat(43));
        const olderSent = half;
        const newerSent = half + 1000;
        f.files.write(
          "renewals.json",
          JSON.stringify({
            schema: 1,
            entries: {
              [firstKey]: {
                id: f.initial.id,
                since: start,
                pending: olderPending,
                sent: olderSent,
              },
              [secondKey]: {
                id: f.initial.id,
                since: start,
                pending: newerPending,
                sent: newerSent,
              },
            },
          }),
        );
        const snapshot = await f.store().snapshot!(
          thirdPlain,
          thirdPlain.device,
          thirdPlain.id,
        );
        await f.store().save(
          thirdPlain,
          () => "created",
          undefined,
          () => false,
          undefined,
          false,
          undefined,
          false,
          snapshot,
        );
        const after = f.store().lookup(thirdPlain, -Infinity)?.renewal;
        expect(after?.pending).toBe(newerPending);
        expect(after?.sent).toBe(newerSent);
      } finally {
        f.close();
      }
    },
  );
}

test("disconnect in B keeps a shared promoted handle that A still uses", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    const handles = {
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
    };
    const rootB = join(dirname(f.root), "checkout-b");
    mkdirSync(join(rootB, ".forge"), { recursive: true });
    writeFileSync(
      join(rootB, ".forge", "project.json"),
      `${JSON.stringify({ schema: 1, id: PROJECT_ID })}\n`,
    );
    const remoteFor = (root: string) =>
      createRemote({
        root,
        home: f.home,
        deviceRoot: f.deviceRoot,
        env: { FORGE_DEVICE_ID: f.initial.device },
        signal: new AbortController().signal,
        now: () => f.state.time,
        healthCheck: () => Promise.resolve(true),
        readStdin: () => Promise.resolve(`${f.initial.token}\n`),
        handles,
        fetch: f.fetch,
      });
    f.state.fault = "before send";
    await f.resolve();
    f.state.fault = "";
    const second = { ...f.initial, origin: "http://127.0.0.1:4202" };
    await remoteFor(rootB).connect({
      url: second.origin,
      project: second.project,
      tokenStdin: true,
    });
    const renewed = await f.resolve();
    const tokenA = f.store().lookup(f.initial, half)!.token;
    const tokenB = f.store().lookup(second, half)!.token;
    expect(tokenA).toBe(tokenB);
    expect(tokenA.startsWith("forge-handle/1/")).toBe(true);
    const handleName = tokenA.slice("forge-handle/1/".length);
    await remoteFor(rootB).disconnect({});
    expect(secrets.has(handleName)).toBe(true);
    const fromA = await resolveCredential(f.store(), f.initial, half);
    expect(fromA.token).toBe(renewed.token);
    expect(hash(fromA.token)).toBe(f.state.live);
  } finally {
    f.close();
  }
});

test("disconnect from an unbound checkout keeps a shared handle used by a moved checkout", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    const handles = {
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
    };
    const rootUnbound = join(dirname(f.root), "checkout-unbound");
    mkdirSync(join(rootUnbound, ".forge"), { recursive: true });
    writeFileSync(
      join(rootUnbound, ".forge", "project.json"),
      `${JSON.stringify({ schema: 1, id: PROJECT_ID })}\n`,
    );
    const remoteFor = (root: string) =>
      createRemote({
        root,
        home: f.home,
        deviceRoot: f.deviceRoot,
        env: { FORGE_DEVICE_ID: f.initial.device },
        signal: new AbortController().signal,
        now: () => f.state.time,
        healthCheck: () => Promise.resolve(true),
        readStdin: () => Promise.resolve(`${f.initial.token}\n`),
        handles,
        fetch: f.fetch,
      });
    await remoteFor(f.root).connect({
      url: f.initial.origin,
      project: f.initial.project,
      tokenStdin: true,
    });
    await f.store().save(f.initial);
    f.state.fault = "before send";
    await f.resolve();
    f.state.fault = "";
    const moved = { ...f.initial, origin: "http://127.0.0.1:4202" };
    await remoteFor(f.root).connect({
      url: moved.origin,
      project: moved.project,
      tokenStdin: true,
    });
    const renewed = await resolveCredential(f.store(), moved, half);
    const tokenOld = f.store().lookup(f.initial, half)!.token;
    const tokenMoved = f.store().lookup(moved, half)!.token;
    expect(tokenOld).toBe(tokenMoved);
    expect(tokenMoved.startsWith("forge-handle/1/")).toBe(true);
    const handleName = tokenMoved.slice("forge-handle/1/".length);
    await remoteFor(rootUnbound).disconnect({});
    expect(f.store().lookup(f.initial, half)?.token).toBe(tokenOld);
    expect(f.store().lookup(moved, half)?.token).toBe(tokenMoved);
    expect(secrets.has(handleName)).toBe(true);
    const fromMoved = await resolveCredential(f.store(), moved, half);
    expect(fromMoved.token).toBe(renewed.token);
    expect(hash(fromMoved.token)).toBe(f.state.live);
    await createCloudLogin({
      root: rootUnbound,
      home: f.home,
      deviceRoot: f.deviceRoot,
      env: { FORGE_DEVICE_ID: f.initial.device },
      signal: new AbortController().signal,
      handles,
      fetch: f.fetch,
    }).logout({});
    expect(f.store().associations(PROJECT_ID)).toEqual([]);
    expect(f.store().lookup(f.initial, half)).toBeUndefined();
    expect(f.store().lookup(moved, half)).toBeUndefined();
    expect(secrets.has(handleName)).toBe(false);
  } finally {
    f.close();
  }
});

test("renewal keeps a shared pending handle when a sibling was saved inline while the handle store was locked", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    f.state.fault = "before send";
    await f.resolve();
    f.state.fault = "";
    const pendingBefore = f.store().lookup(f.initial, half)!.renewal!.pending!;
    const handleName = pendingBefore.slice("forge-handle/1/".length);
    const pendingToken = secrets.get(handleName)!;
    const lockedStore = credentialStore(f.files, {
      handles: {
        backend: "memory" as const,
        get: (name: string) => Promise.resolve(secrets.get(name)),
        set: () =>
          Promise.resolve({
            kind: "unavailable" as const,
            reason: "locked",
            remedy: "unlock",
          }),
        delete: (name: string) => {
          secrets.delete(name);
          return Promise.resolve(true as const);
        },
      },
      renewal: {
        root: f.deviceRoot,
        mayWrite: true,
        key: () => pair.privateKey,
        fetch: f.fetch,
        warn: (message) => f.warnings.push(message),
      },
    });
    const { renewal: _r, ...secondPlain } = {
      ...f.initial,
      origin: "http://127.0.0.1:4202",
    };
    const snapshot = await lockedStore.snapshot!(
      secondPlain,
      secondPlain.device,
      secondPlain.id,
    );
    await lockedStore.save(
      secondPlain,
      () => "created",
      undefined,
      () => false,
      undefined,
      false,
      undefined,
      false,
      snapshot,
    );
    expect(f.store().lookup(f.initial, half)!.token).toMatch(
      /^forge-handle\/1\//,
    );
    expect(f.store().lookup(secondPlain, half)!.token).toBe(f.initial.token);
    expect(f.store().lookup(secondPlain, half)!.renewal?.pending).toBe(
      pendingBefore,
    );
    f.state.fault = "lost";
    await f.resolve();
    f.state.fault = "";
    expect(secrets.get(handleName)).toBe(pendingToken);
    const recovered = await f.resolve();
    expect(recovered.token).toBe(pendingToken);
    expect(hash(recovered.token)).toBe(f.state.live);
  } finally {
    f.close();
  }
});

test("snapshot omits pending and sent renewal fields", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
  try {
    f.state.fault = "before send";
    await f.resolve();
    f.state.fault = "";
    expect(f.saved().renewal?.pending).toBeDefined();
    expect(f.saved().renewal?.sent).toBeDefined();
    const snap = await f.store().snapshot!(
      f.initial,
      f.initial.device,
      f.initial.id,
    );
    expect(snap).toHaveLength(1);
    expect("pending" in snap[0]!).toBe(false);
    expect("sent" in snap[0]!).toBe(false);
  } finally {
    f.close();
  }
});

for (const migrate of [false, true])
  test(
    "login recovery at the moved credential write boundary with migration " +
      migrate,
    async () => {
      const f = await fixture({ origin: "http://127.0.0.1:4201" });
      try {
        f.state.fault = "lost";
        await f.resolve();
        const next = { ...f.initial, origin: "http://127.0.0.1:4202" };
        const store = f.store();
        const snapshot = await store.snapshot!(next, next.device, next.id);
        let atCommit: string | undefined;
        const write = f.files.write.bind(f.files);
        f.files.write = (name, text) => {
          write(name, text);
          if (name === CREDENTIAL_FILE)
            atCommit = f.files.read("renewals.json");
        };
        await store.save(
          next,
          () => "created",
          undefined,
          () => true,
          undefined,
          false,
          undefined,
          false,
          snapshot,
        );
        f.files.write = write;
        write("renewals.json", atCommit!);
        const recovered = migrate
          ? f.store(true, new Map<string, string>())
          : f.store();
        if (migrate) {
          const { id, device, token, expiresAt } = f.initial;
          await recovered.saveProjects(next.origin, [
            { project: "beta", id, device, token, expiresAt },
          ]);
        }
        f.state.fault = "";
        expect(Boolean(recovered.pending!(next))).toBe(true);
        expect(
          hash((await resolveCredential(recovered, next, half)).token) ===
            f.state.live,
        ).toBe(true);
      } finally {
        f.close();
      }
    },
    10000,
  );

async function connectCheckout(
  f: Awaited<ReturnType<typeof fixture>>,
  identity: string,
) {
  const root = join(dirname(f.root), "checkout-b");
  mkdirSync(join(root, ".forge"), { recursive: true });
  writeFileSync(
    join(root, ".forge", "project.json"),
    JSON.stringify({ schema: 1, id: identity }),
  );
  await createRemote({
    root,
    home: f.home,
    deviceRoot: f.deviceRoot,
    env: { FORGE_DEVICE_ID: f.initial.device },
    signal: new AbortController().signal,
    now: () => f.state.time,
    healthCheck: () => Promise.resolve(true),
    readStdin: () => Promise.resolve(f.initial.token),
    handles: { kind: "unavailable", reason: "none", remedy: "none" },
    fetch: f.fetch,
  }).connect({
    url: f.initial.origin,
    project: f.initial.project,
    tokenStdin: true,
  });
}

test("two repositories connected to the same home share one renewal", async () => {
  const f = await fixture({ origin: "http://127.0.0.1:4201" });
  try {
    await connectCheckout(f, OTHER_PROJECT_ID);
    f.state.requests.length = 0;
    await f.resolve();
    for (const identity of [PROJECT_ID, OTHER_PROJECT_ID]) {
      const current = await resolveCredential(
        f.store(),
        { ...f.initial, identity },
        half,
      );
      expect(hash(current.token) === f.state.live).toBe(true);
    }
    expect(f.state.requests).toEqual(["renew"]);
  } finally {
    f.close();
  }
});

for (const [kind, text] of Object.entries({
  truncated: "{",
  empty: "",
  schema: '{"schema":2,"entries":{}}',
}))
  test(
    "connect without expiry accepts " + kind + " renewal state",
    async () => {
      const f = await fixture({ origin: "http://127.0.0.1:4201" });
      try {
        f.files.write("renewals.json", text);
        await connectCheckout(f, PROJECT_ID);
        expect(Boolean(f.store().lookup(f.initial, half))).toBe(true);
      } finally {
        f.close();
      }
    },
  );

test("a transition larger than the renewal file limit still allows sign-in", async () => {
  const f = await fixture({ origin: "http://127.0.0.1:4201" });
  try {
    const raw = f.files.read("renewals.json")!;
    const padded = raw.replace(
      '"since":',
      '"padding":"' + "x".repeat(65510 - Buffer.byteLength(raw)) + '","since":',
    );
    f.files.write("renewals.json", padded);
    await connectCheckout(f, PROJECT_ID);
    expect(Boolean(f.store().lookup(f.initial, half))).toBe(true);
  } finally {
    f.close();
  }
});
for (const mode of ["file", "handles"])
  for (const linked of [true, false])
    for (const from of [0, 1, 2])
      test(`all saved addresses recover at each renewal write in ${mode}, ${linked ? "linked" : "independent"}, via ${from}`, async () => {
        const secrets =
          mode === "handles" ? new Map<string, string>() : undefined;
        const f = await fixture({ origin: "http://127.0.0.1:4201" }, secrets);
        try {
          const second = {
            ...f.initial,
            origin: "http://127.0.0.1:4202",
            identity: linked ? PROJECT_ID : OTHER_PROJECT_ID,
          };
          const third = {
            ...f.initial,
            origin: linked ? second.origin : "http://127.0.0.1:4203",
            identity: linked ? OTHER_PROJECT_ID : randomUUID(),
          };
          const entries = [f.initial, second, third];
          await f.store().save(second);
          await f.store().save(third);
          const write = f.files.write.bind(f.files);
          const capture = () => ({
            credentials: f.files.read(CREDENTIAL_FILE)!,
            renewals: f.files.read("renewals.json")!,
            handles: new Map(secrets),
            live: f.state.live,
            requests: [...f.state.requests],
          });
          const snapshots: ReturnType<typeof capture>[] = [];
          f.files.write = (name, text) => {
            write(name, text);
            snapshots.push(capture());
          };
          await resolveCredential(f.store(), entries[from]!, half);
          f.files.write = write;
          expect(snapshots).toHaveLength(3);
          const verify = async () => {
            for (const offset of [1, 2, 0]) {
              const current = await resolveCredential(
                f.store(),
                entries[(from + offset) % 3]!,
                half,
              );
              expect(hash(current.token) === f.state.live).toBe(true);
            }
            expect(
              f.state.requests.filter((request) => request === "renew"),
            ).toHaveLength(1);
          };
          await verify();
          for (const snapshot of snapshots) {
            write(CREDENTIAL_FILE, snapshot.credentials);
            write("renewals.json", snapshot.renewals);
            secrets?.clear();
            for (const [key, value] of snapshot.handles)
              secrets?.set(key, value);
            f.state.live = snapshot.live;
            f.state.requests = snapshot.requests;
            await verify();
          }
        } finally {
          f.close();
        }
      });

test("one invalid renewal warns once and preserves the later login", async () => {
  const f = await fixture();
  try {
    const other = { ...f.initial, identity: OTHER_PROJECT_ID };
    await f.store().save(other);
    const file = JSON.parse(f.files.read("renewals.json")!) as {
      entries: Record<string, unknown>;
    };
    file.entries[Object.keys(file.entries)[0]!] = null;
    f.files.write("renewals.json", JSON.stringify(file));
    const store = f.store();
    for (let i = 0; i < 2; i++)
      expect(store.lookup(other, half)?.renewal?.since).toBe(start);
    expect(f.warnings).toEqual(["Skipped an invalid device renewal entry."]);
  } finally {
    f.close();
  }
}, 10000);

for (const action of ["disconnect", "remove identity", "sign in"])
  test(
    action + " retires the abandoned waiting handle",
    async () => {
      const secrets = new Map<string, string>();
      const f = await fixture({}, secrets);
      try {
        f.state.fault = "busy before";
        await f.resolve();
        expect(secrets.size).toBe(2);
        if (action === "sign in") await f.store().save(f.initial);
        else if (action === "disconnect")
          await f.store().remove(f.initial, {
            checkActive: () => {},
            checkBinding: () => {},
            removeBinding: () => {},
          });
        else await f.store().removeByIdentity(f.initial.identity);
        expect(secrets.size).toBe(action === "sign in" ? 1 : 0);
      } finally {
        f.close();
      }
    },
    10000,
  );

for (const shift of [-10, 10])
  test(
    "clock displacement of " + shift + " days restores daily retry",
    async () => {
      const f = await fixture({
        renewal: { since: start, retry: half + shift * DAY },
      });
      try {
        f.state.fault = "404";
        await f.resolve();
        await f.resolve();
        expect(f.state.requests).toEqual(["renew"]);
      } finally {
        f.close();
      }
    },
    10000,
  );

test("login recovery cleans a failed credential write", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({}, secrets);
  try {
    f.files.write("project-credentials.json", "{");
    const write = f.files.write.bind(f.files);
    f.files.write = (name, text) => {
      if (name === CREDENTIAL_FILE) throw Error();
      write(name, text);
    };
    expect(
      await f
        .store()
        .save(f.initial)
        .then(
          () => true,
          () => false,
        ),
    ).toBe(false);
    expect(secrets.size).toBe(1);
  } finally {
    f.close();
  }
});

test("login recovery removes the last login despite damaged renewal data", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({}, secrets);
  try {
    f.files.write("renewals.json", "{");
    await f.store().remove(f.initial, {
      checkActive: () => {},
      checkBinding: () => {},
      removeBinding: () => {},
    });
    expect(secrets.size).toBe(0);
  } finally {
    f.close();
  }
});

test("project reader retries after rollback removes the migrated entry", async () => {
  const f = await fixture();
  try {
    const { origin, project, id, device, token, expiresAt } = f.initial;
    const grants = [{ project, id, device, token, expiresAt }];
    await f.store().saveProjects(origin, grants);
    const secrets = new Map<string, string>();
    const store = f.store(true, secrets);
    const write = f.files.write.bind(f.files);
    const captured: ReturnType<typeof store.lookupProject>[] = [];
    f.files.write = (name, text) => {
      if (name === CREDENTIAL_FILE) {
        captured.push(store.lookupProject(f.initial, half));
        throw Error();
      }
      write(name, text);
    };
    expect(
      await store.saveProjects(origin, grants).then(
        () => false,
        () => true,
      ),
    ).toBe(true);
    expect(secrets.size).toBe(0);
    await store.saveProjects(origin, grants).catch(() => {});
    expect(captured).toHaveLength(2);
    let reads = 0;
    const reader = {
      ...store,
      lookupProject: () =>
        captured[reads++] ?? store.lookupProject(f.initial, half),
    };
    expect(
      await resolveProjectCredential(reader, f.initial, half).then(
        (value) => value.token === token,
        () => false,
      ),
    ).toBe(true);
    expect(reads).toBe(3);
  } finally {
    f.close();
  }
});

test("same id rollback with damaged renewals leaves nothing after disconnect", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({}, secrets);
  try {
    f.files.write("renewals.json", "{");
    const write = f.files.write.bind(f.files);
    f.files.write = (name, text) => {
      if (name === CREDENTIAL_FILE) throw Error();
      write(name, text);
    };
    const { renewal: _renewal, ...login } = f.initial;
    expect(
      await f
        .store()
        .save(login)
        .then(
          () => false,
          () => true,
        ),
    ).toBe(true);
    f.files.write = write;

    await f.store().removeByIdentity(f.initial.identity);
    expect(secrets.size).toBe(0);
  } finally {
    f.close();
  }
});

test("snapshot follows a rolled back login reference", async () => {
  const secrets = new Map<string, string>();
  const f = await fixture({}, secrets);
  try {
    const stale = f.files.read(CREDENTIAL_FILE);
    secrets.clear();
    await f.store().save(f.initial);
    const current = f.legacy().token;
    const read = f.files.read.bind(f.files);
    let first = true;
    f.files.read = (name) => {
      if (name === CREDENTIAL_FILE && first) {
        first = false;
        return stale;
      }
      return read(name);
    };
    const { device, id, token } = f.initial;
    const [saved] = await f.store().snapshot!(f.initial, device, id);
    expect(saved?.resolved === token && saved.token === current).toBe(true);
  } finally {
    f.close();
  }
});

for (const operation of ["save", "saveProjects"] as const) {
  test(
    operation + " identifies unreadable renewals during migration",
    async () => {
      const f = await fixture();
      try {
        const store = f.store(true, new Map<string, string>());
        const read = f.files.read.bind(f.files);
        f.files.read = (name) => {
          if (name === "renewals.json") throw Error();
          return read(name);
        };
        const { project, id, device, token, expiresAt } = f.initial;
        const result =
          operation === "save"
            ? store.save(f.initial)
            : store.saveProjects(f.initial.origin, [
                { project, id, device, token, expiresAt },
              ]);
        await expect(result).rejects.toMatchObject({
          error: {
            code: "ACCOUNT_INTEGRITY",
            message: "Could not read renewals.json.",
            repair:
              "Restore read access to ~/.forge/cloud/renewals.json and retry.",
          },
        });
      } finally {
        f.close();
      }
    },
  );
}

for (const mode of ["single", "shared", "revoked", "unknown", "promoted"])
  test("lost renewal leaves saved comments recoverable: " + mode, async () => {
    const f = await fixture();
    const box = await openCommandOutbox(f.deviceRoot);
    try {
      f.state.fault = "lost";
      await f.resolve();
      expect(!!f.saved().renewal?.pending).toBe(true);
      const { origin, project, identity, device, id } = f.initial;
      const key = { origin, project, identity };
      const other = entry(start, {
        id: "bbbbbbbbbbbbbbbb",
        token: tokenFor("bbbbbbbbbbbbbbbb", "B".repeat(43)),
      });
      const epoch = "sha256:" + "a".repeat(64);
      const sent: string[] = [];
      const enqueue = (tokenId: string, requestId: string) =>
        box.enqueue(
          {
            ...key,
            epoch,
            tokenId,
            requestId,
            savedAt: half,
            actor: { kind: "agent", id: "agent-1" },
            session: { id: "s1", device },
            op: "issue.comment",
            input: { id: "issue-1", body: requestId },
          },
          () => true,
        );
      const first = enqueue(id, "request-1");
      if (mode !== "single") enqueue(other.id, "request-2");
      const http = createCloudHttp({ origin, project, fetch: f.fetch });
      const run = (second = false) =>
        drainCommands({
          key,
          box,
          now: () => half,
          saved: () => true,
          validate: () => true,
          credentials: second
            ? { lookup: () => other }
            : credentialStore(f.files),
          http: {
            ...http,
            capabilities(token) {
              if (token !== other.token) {
                if (
                  mode === "unknown" ||
                  (mode !== "promoted" && hash(token) !== f.state.live)
                )
                  return Promise.resolve({
                    kind: "refused",
                    code: "AUTH_INVALID",
                  } as const);
                if (mode === "revoked")
                  return Promise.resolve({
                    kind: "refused",
                    code: "AUTH_REVOKED",
                  } as const);
              }
              return Promise.resolve({
                kind: "supported",
                value: { epoch, now: half, expiresAt: half + DAY },
              } as const);
            },
            async command(token, body) {
              if (token !== other.token && hash(token) !== f.state.live) {
                if (mode === "promoted") {
                  f.state.fault = "";
                  await f.resolve();
                }
                return { kind: "refused", code: "AUTH_INVALID" } as const;
              }
              sent.push(body.requestId);
              return {
                kind: "ok",
                result: { commentId: body.requestId },
              } as const;
            },
          },
        });
      if (mode === "revoked" || mode === "unknown") {
        expect(await run()).toMatchObject({
          state: "sign_in_ended",
          blocked: 1,
        });
        expect(await run(true)).toMatchObject({ sent: 1 });
        expect(sent).toEqual(["request-2"]);
        return;
      }
      expect(await run()).toMatchObject({ state: "unavailable", blocked: 0 });
      expect(box.get(first)?.state).toBe(
        mode === "promoted" ? "attempting" : "waiting",
      );
      if (mode === "shared")
        expect(await run(true)).toMatchObject({
          state: "waiting_for_sign_in",
          sent: 0,
        });
      f.state.fault = "";
      await f.resolve();
      expect(await run()).toMatchObject({ sent: 1 });
      if (mode === "shared") expect(await run(true)).toMatchObject({ sent: 1 });
      expect(await run()).toMatchObject({ sent: 0 });
      expect(sent).toEqual(
        mode === "shared" ? ["request-1", "request-2"] : ["request-1"],
      );
    } finally {
      await box.close();
      f.close();
    }
  });
for (const mode of ["file", "handles", "refused"]) {
  test(
    "offline issue.show recovers " +
      (mode === "refused"
        ? "a refused token during renewal"
        : "after expiry in " + mode),
    async () => {
      const f = await fixture({}, mode === "handles" ? new Map() : undefined);
      try {
        f.state.fault = "lost";
        if (mode !== "refused") await f.resolve();
        f.files.write("settings.json", '{"offlineEdits":"on"}');
        writeFileSync(
          join(f.root, ".forge", "cloud.json"),
          JSON.stringify(bindingFor()),
        );
        const sent: string[] = [];
        const fetch: CloudFetch = async (_, init) => {
          const digest = hash(init.headers.authorization!.slice(7));
          sent.push(digest);
          if (mode === "refused" && sent.length === 1) await f.resolve();
          return digest === f.state.live
            ? Response.json({
                ok: true,
                op: "issue.show",
                status: "OK",
                result: { id: "forge-1" },
                warnings: [],
              })
            : denied();
        };
        const handles = f.store(false).handles;
        const request = {
          schemaVersion: "forge.invocation/1" as const,
          requestId: randomUUID(),
          op: "issue.show",
          input: { id: "forge-1" },
          caller: "agent" as const,
          context: {},
        };
        const result = await selectCloud(
          {
            root: f.root,
            deviceRoot: f.deviceRoot,
            scope: () => {},
            env: { HOME: f.home, FORGE_DEVICE_ID: f.initial.device },
            cloud: {
              fetch,
              now: () => (mode === "refused" ? half : start + 4 * DAY),
              ...(handles ? { handles } : {}),
            },
            refresher: false,
          },
          {
            deadline: () => ({ remaining: () => 5000 }),
            preflight: () => ({
              request,
              context: { variant: "project" },
              config: {},
              block: {
                manifest: { id: "forge/work" },
                shipped: true,
                validate: () => true,
              },
              operation: {
                declaredOp: request.op,
                declaration: {
                  output: "schemas/TrackerItem.json",
                  effects: [],
                },
              },
            }),
          } as never,
          request,
          undefined,
          undefined,
          { cacheReplies: true },
        );
        expect(result).toMatchObject({ ok: true, result: { id: "forge-1" } });
        expect(sent).toEqual(
          mode === "refused"
            ? [hash(f.initial.token), f.state.live]
            : [f.state.live],
        );
      } finally {
        f.close();
      }
    },
  );
}
