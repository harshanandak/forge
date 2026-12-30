import { operationResult } from "../../src/assembly/check-result.ts";
import { exitCode } from "../../src/surface/result.ts";
import { expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createCloudLogin,
  type CloudLoginDeps,
} from "../../src/assembly/cloud-login.ts";
import {
  credentialStore,
  openCloudFiles,
  readBinding,
  resolveTarget,
} from "../../src/assembly/cloud-profile.ts";
import { createCloudLeaseClient } from "../../src/assembly/cloud-state-client.ts";
import { REMOTE_TUNNEL_ENV } from "../../src/assembly/remote-connect.ts";
import { ForgeFailure } from "../../src/contract/failure.ts";
import type { ProcessPort } from "../../src/ports/process.ts";
import type { ForgeHandleStore } from "../../src/ports/secret-provider.ts";
import {
  approved,
  bindingFor,
  clock,
  credentialJson,
  json,
  network,
  ORIGIN,
  OTHER_PROJECT_ID,
  PROJECT,
  PROJECT_ID,
  readEmptyProject,
  sandbox,
  startBody,
  tokenFor,
} from "./cloud-fixture.ts";

setDefaultTimeout(30_000);

const SHARED_FILE = "remote-tunnel.json";
const SSH_URL = "ssh://user@serve.example.test";
const FIRST_PORT = 18_787;
const FIRST_PID = 5_001;

const originOf = (port: number): string => `http://127.0.0.1:${port}`;

const fakeSsh: ProcessPort = {
  capability: "forge.process/v1",
  resolve: (name) => ({ kind: "resolved", path: `/fake/bin/${name}` }),
  run: () => Promise.reject(new Error("no command runs in these tests")),
};

function world() {
  const sb = sandbox();
  const clk = clock();
  const values = new Map<string, string>();
  const handles: ForgeHandleStore = {
    backend: "memory",
    get: (name) => Promise.resolve(values.get(name)),
    set: (name, value) => {
      values.set(name, value);
      return Promise.resolve(true);
    },
    delete: (name) => {
      values.delete(name);
      return Promise.resolve(true);
    },
  };
  const running = new Map<number, string>();
  const killed: number[] = [];
  const lines: string[] = [];
  const unhealthy = new Set<string>();
  let nextPid = FIRST_PID;
  let nextPort = FIRST_PORT;
  const cloud = join(sb.home, ".forge", "cloud");

  const record = (name: string, state: Record<string, unknown>): void =>
    openCloudFiles(sb.home).write(
      name,
      `${JSON.stringify({
        schema: 1,
        transport: "ssh",
        state: "ready",
        servePort: 8787,
        updatedAt: new Date(clk.now()).toISOString(),
        ...state,
      })}\n`,
    );

  const recordedPids = (): number[] =>
    (existsSync(cloud) ? readdirSync(cloud) : [])
      .filter((name) => name.startsWith("remote-tunnel"))
      .map(
        (name) =>
          (
            JSON.parse(readFileSync(join(cloud, name), "utf8")) as {
              pid: number;
            }
          ).pid,
      )
      .sort((a, b) => a - b);

  const checkout = (
    name: string,
    identity: string,
    more: Partial<CloudLoginDeps> = {},
  ) => {
    const root = join(sb.dir, name);
    mkdirSync(join(root, ".forge"), { recursive: true });
    writeFileSync(
      join(root, ".forge", "project.json"),
      `${JSON.stringify({ schema: 1, id: identity })}\n`,
    );
    const service = createCloudLogin({
      fetch: readEmptyProject,
      root,
      home: sb.home,
      deviceRoot: sb.deviceRoot,
      env: { FORGE_DEVICE_ID: "dev-1", FORGE_NO_BROWSER: "1" },
      signal: new AbortController().signal,
      now: clk.now,
      wait: (ms, signal) => clk.wait(ms, signal),
      progress: (line) => lines.push(line),
      handles,
      readStdin: () => Promise.resolve(tokenFor()),
      healthCheck: (origin) => Promise.resolve(!unhealthy.has(origin)),
      pickPort: () => Promise.resolve(nextPort++),
      processAlive: (pid) => running.has(pid),
      processIdentity: (pid) => {
        const startedAt = running.get(pid);
        return startedAt === undefined || startedAt === "" ? {} : { startedAt };
      },
      killProcess: (pid) => {
        killed.push(pid);
        running.delete(pid);
      },
      process: fakeSsh,
      handoff: {
        start: (_executable, _argv, options) => {
          const pid = nextPid++;
          const startedAt = `start-${pid}`;
          running.set(pid, startedAt);
          options.onStarted?.(pid);
          const config = JSON.parse(options.env[REMOTE_TUNNEL_ENV] ?? "{}") as {
            localPort: number;
            stateFile?: string;
          };
          record(config.stateFile ?? SHARED_FILE, {
            pid,
            startedAt,
            localPort: config.localPort,
            origin: originOf(config.localPort),
          });
          return Promise.resolve();
        },
      },
      ...more,
    });
    const bindingPath = join(root, ".forge", "local.json");
    return {
      service,
      connect: (input: Record<string, unknown> = {}) =>
        service.remoteConnect({
          url: SSH_URL,
          project: PROJECT,
          tokenStdin: true,
          ...input,
        }),
      bindingPath,
      root,
      readIssue: async (expected: string) => {
        const { origin } = readBinding(root)!;
        const client = createCloudLeaseClient({
          key: { origin, identity, project: PROJECT },
          credentials: credentialStore(openCloudFiles(sb.home), { handles }),
          now: clk.now,
          http: {
            origin,
            project: PROJECT,
            leaseHolder: () => Promise.reject(new Error("unused")),
            leaseWrite: () => Promise.reject(new Error("unused")),
            command: (token, call) => {
              if (token !== expected || call.op !== "issue.show")
                throw new Error("unexpected issue request");
              return Promise.resolve({ kind: "ok", result: { id: "forge-1" } });
            },
          },
        });
        return client.command(
          {
            requestId: "req-1",
            op: "issue.show",
            input: { id: "forge-1" },
            context: {},
          },
          (result) => JSON.stringify(result) === '{"id":"forge-1"}',
        );
      },
      readsAndWrites: async (token: string): Promise<boolean> => {
        const { origin } = JSON.parse(readFileSync(bindingPath, "utf8")) as {
          origin: string;
        };
        const sent: string[] = [];
        const holder = {
          actor: { kind: "agent" as const, id: "a1" },
          session: { id: "s1", device: "dev-1" },
        };
        const answer = (presented: string) => {
          sent.push(presented);
          return Promise.resolve({
            kind: "ok" as const,
            lease: {
              subject: "issue:forge-1",
              holder,
              generation: 1,
              expiresAt: "2026-11-11T12:00:00.000Z",
            },
          });
        };
        const client = createCloudLeaseClient({
          key: { origin, identity, project: PROJECT },
          credentials: credentialStore(openCloudFiles(sb.home), { handles }),
          now: clk.now,
          http: {
            origin,
            project: PROJECT,
            leaseHolder: answer,
            leaseWrite: answer,
            command: () => Promise.reject(new Error("unused")),
          },
        });
        await client.holder("issue:forge-1");
        await client.claim({
          subject: "issue:forge-1",
          holder,
          requestId: "req-1",
          ttlMs: 60_000,
        });
        return sent.length === 2 && sent.every((used) => used === token);
      },
      boundOrigin: (): string | undefined =>
        existsSync(bindingPath)
          ? (
              JSON.parse(readFileSync(bindingPath, "utf8")) as {
                origin: string;
              }
            ).origin
          : undefined,
    };
  };

  const savedOrigins = (): string[] => {
    const { entries } = JSON.parse(
      readFileSync(join(cloud, "credentials.json"), "utf8"),
    ) as { entries: Record<string, { origin: string }> };
    return Object.values(entries)
      .map(({ origin }) => origin)
      .sort();
  };

  return {
    sb,
    savedOrigins,
    handleCount: () => values.size,
    running,
    killed,
    lines,
    unhealthy,
    record,
    recordedPids,
    checkout,
  };
}

async function refusal(run: () => Promise<unknown>): Promise<ForgeFailure> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(ForgeFailure);
    return error as ForgeFailure;
  }
  throw new Error("expected a ForgeFailure");
}

test("disconnecting one checkout leaves the tunnel of another checkout recorded and running", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const two = w.checkout("two", OTHER_PROJECT_ID);
    const first = await one.connect();
    const second = await two.connect();
    expect(w.killed).toEqual([]);
    expect(w.recordedPids()).toEqual([
      first.supervisorPid!,
      second.supervisorPid!,
    ]);

    const gone = await one.service.remoteDisconnect({});

    expect(gone).toMatchObject({ status: "disconnected", tunnelStopped: true });
    expect(w.killed).toEqual([first.supervisorPid!]);
    expect(w.recordedPids()).toEqual([second.supervisorPid!]);
    expect(await two.service.remoteStatus({})).toMatchObject({
      status: "configured",
      supervisorPid: second.supervisorPid!,
      tunnelState: "ready",
    });
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a failed reconnect leaves the earlier tunnel recorded, bound and running", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const first = await one.connect();
    w.unhealthy.add(originOf(FIRST_PORT + 1));

    const failed = await refusal(() => one.connect());

    expect(failed.error.code).toBe("UNAVAILABLE");
    expect(w.killed).toEqual([FIRST_PID + 1]);
    expect(w.running.has(first.supervisorPid!)).toBe(true);
    expect(w.recordedPids()).toEqual([first.supervisorPid!]);
    expect(one.boundOrigin()).toBe(originOf(FIRST_PORT));
    expect(await one.service.remoteStatus({})).toMatchObject({
      supervisorPid: first.supervisorPid!,
      tunnelState: "ready",
    });
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a reconnect stops the earlier tunnel only after the new connection is saved", async () => {
  const w = world();
  try {
    const boundAtKill: (string | undefined)[] = [];
    const one = w.checkout("one", PROJECT_ID, {
      killProcess: (pid) => {
        boundAtKill.push(one.boundOrigin());
        w.killed.push(pid);
        w.running.delete(pid);
      },
    });
    const first = await one.connect();
    const second = await one.connect();
    const third = await one.connect();
    expect(w.killed).toEqual([first.supervisorPid!, second.supervisorPid!]);
    expect(boundAtKill).toEqual([
      originOf(FIRST_PORT + 1),
      originOf(FIRST_PORT + 2),
    ]);
    expect(w.recordedPids()).toEqual([third.supervisorPid!]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a cancelled reconnect still stops its own tunnel within the cleanup limit and keeps the earlier one", async () => {
  const w = world();
  try {
    const controller = new AbortController();
    const first = await w.checkout("one", PROJECT_ID).connect();
    let polls = 0;
    const one = w.checkout("one", PROJECT_ID, {
      signal: controller.signal,
      healthCheck: () => {
        controller.abort();
        return Promise.resolve(false);
      },
      killProcess: (pid) => w.killed.push(pid),
      wait: (_ms, signal) => {
        if (signal.aborted) return Promise.reject(new Error("aborted"));
        polls += 1;
        if (polls === 3) w.running.delete(FIRST_PID + 1);
        return Promise.resolve();
      },
    });

    await refusal(() => one.connect());

    expect(w.killed).toEqual([FIRST_PID + 1]);
    expect(w.running.has(FIRST_PID + 1)).toBe(false);
    expect(w.recordedPids()).toEqual([first.supervisorPid!]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a pid reused by another process is not killed, and the user is told", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const { supervisorPid } = await one.connect();
    w.running.set(supervisorPid!, "start-of-another-process");

    const gone = await one.service.remoteDisconnect({});

    expect(gone).toMatchObject({
      status: "disconnected",
      tunnelStopped: false,
    });
    expect(w.killed).toEqual([]);
    expect(w.recordedPids()).toEqual([]);
    expect(w.lines.join("\n")).toContain(String(supervisorPid));
    expect(w.lines.join("\n")).toContain("not stopped");
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a tunnel whose start time cannot be read is kept on record and named in the disconnect failure", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const { supervisorPid } = await one.connect();
    w.running.set(supervisorPid!, "");

    const failed = await refusal(() => one.service.remoteDisconnect({}));

    expect(failed.error.message).toContain(String(supervisorPid));
    expect(failed.error.message).toContain("could not be verified");
    expect(JSON.stringify(failed.error)).not.toContain(w.sb.dir);
    expect(w.killed).toEqual([]);
    expect(w.recordedPids()).toEqual([supervisorPid!]);
    expect(one.boundOrigin()).toBeUndefined();

    w.running.delete(supervisorPid!);
    expect(await one.service.remoteDisconnect({})).toMatchObject({
      status: "not-connected",
    });
    expect(w.recordedPids()).toEqual([]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a tunnel process that is already gone when it is stopped counts as cleaned", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID, {
      killProcess: (pid) => {
        w.running.delete(pid);
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
    });
    await one.connect();
    expect(await one.service.remoteDisconnect({})).toMatchObject({
      tunnelStopped: true,
    });
    expect(w.recordedPids()).toEqual([]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("disconnect after an upgrade stops the tunnel recorded in the old shared file for this connection", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const direct = await one.connect({ url: originOf(FIRST_PORT) });
    w.running.set(900, "start-900");
    w.record(SHARED_FILE, {
      pid: 900,
      startedAt: "start-900",
      origin: direct.origin,
    });
    expect(await one.service.remoteStatus({})).toMatchObject({
      supervisorPid: 900,
    });
    expect(await one.service.remoteDisconnect({})).toMatchObject({
      tunnelStopped: true,
    });
    expect(w.killed).toEqual([900]);
    expect(w.recordedPids()).toEqual([]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("an old shared record of another connection is kept, not killed, and named with what to do", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    w.running.set(900, "start-900");
    w.record(SHARED_FILE, {
      pid: 900,
      startedAt: "start-900",
      origin: originOf(19_999),
    });
    const { supervisorPid } = await one.connect();
    await one.service.remoteDisconnect({});
    expect(w.killed).toEqual([supervisorPid!]);
    expect(w.recordedPids()).toEqual([900]);
    const told = w.lines.join("\n");
    expect(told).toContain("900");
    expect(told).toContain("forge remote disconnect");
    expect(told).not.toContain(w.sb.dir);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a reconnect on the local port of the running tunnel is refused before anything starts", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const first = await one.connect();
    const failed = await refusal(() => one.connect({ localPort: FIRST_PORT }));
    expect(failed.error.code).toBe("INPUT_CONFLICT");
    expect(w.killed).toEqual([]);
    expect(w.recordedPids()).toEqual([first.supervisorPid!]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a reconnect that cannot stop the earlier tunnel reports it, and the next one refuses to drop a record", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const first = await one.connect();
    w.running.set(first.supervisorPid!, "");
    const second = await one.connect();
    expect(second).toHaveProperty("tunnelsLeft", 1);
    const reply = operationResult("cloud.remote-connect", {
      op: "cloud.remote-connect",
      ok: true,
      status: "OK",
      result: second,
      warnings: [],
    });
    expect(reply).toMatchObject({
      ok: false,
      status: "INCOMPLETE",
      result: second,
    });
    expect(exitCode(reply)).toBe(2);
    expect(second.guidance).toContain(String(first.supervisorPid));
    expect(w.killed).toEqual([]);

    const failed = await refusal(() => one.connect());

    expect(failed.error.repair).toContain("forge remote disconnect");
    expect(w.recordedPids()).toEqual([
      first.supervisorPid!,
      second.supervisorPid!,
    ]);
  } finally {
    w.sb.close();
  }
}, 10_000);

const ONE_TOKEN = tokenFor("1111111111111111");
const TWO_TOKEN = tokenFor("2222222222222222");

const direct = { url: "https://serve.example.test" };

for (const action of ["disconnect", "reconnect"])
  test(`a direct clone still reads an issue after another clone performs ${action}`, async () => {
    const w = world();
    try {
      let current = ONE_TOKEN;
      const one = w.checkout("one", PROJECT_ID, {
        readStdin: () => Promise.resolve(current),
      });
      const two = w.checkout("two", PROJECT_ID, {
        readStdin: () => Promise.resolve(ONE_TOKEN),
      });
      await one.connect(direct);
      await two.connect(direct);
      if (action === "reconnect") {
        current = TWO_TOKEN;
        await one.connect(direct);
      }
      const gone = await one.service.remoteDisconnect({});
      expect(gone.tokenId).toBeUndefined();
      await one.service.remoteDisconnect({});
      expect(await two.readIssue(current)).toEqual({ id: "forge-1" });
      const last = await two.service.remoteDisconnect({});
      expect(last.tokenId).toBe(current.slice(4, 20));
      expect(w.savedOrigins()).toEqual([]);
      expect(w.handleCount()).toBe(0);
    } finally {
      w.sb.close();
    }
  }, 10_000);

const checkoutsFile = (w: ReturnType<typeof world>) =>
  join(w.sb.home, ".forge", "cloud", "connected-checkouts.json");

test("a deleted clone and a clone moved to another server do not keep a login alive", async () => {
  const w = world();
  try {
    const [one, two, three] = ["one", "two", "three"].map((name) =>
      w.checkout(name, PROJECT_ID, {
        readStdin: () => Promise.resolve(ONE_TOKEN),
      }),
    );
    for (const clone of [one, two, three]) await clone!.connect(direct);
    rmSync(two!.root, { recursive: true });
    writeFileSync(
      join(three!.root, ".forge", "cloud.json"),
      JSON.stringify(bindingFor({ origin: "https://moved.example.test" })),
    );
    await one!.service.remoteDisconnect({});
    expect(w.savedOrigins()).toEqual([]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a clone whose connection file cannot be read for a while keeps its login", async () => {
  const w = world();
  try {
    const [one, two] = ["one", "two"].map((name) =>
      w.checkout(name, PROJECT_ID, {
        readStdin: () => Promise.resolve(ONE_TOKEN),
      }),
    );
    await one!.connect(direct);
    await two!.connect(direct);
    const file = join(two!.root, ".forge", "cloud.json");
    const saved = readFileSync(file);
    rmSync(file);
    mkdirSync(file);
    await one!.service.remoteDisconnect({});
    await one!.connect(direct);
    await one!.service.remoteDisconnect({});
    rmSync(file, { recursive: true });
    writeFileSync(file, saved);
    expect(await two!.readIssue(ONE_TOKEN)).toEqual({ id: "forge-1" });
    await two!.service.remoteDisconnect({});
    expect(w.savedOrigins()).toEqual([]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a clone that logged in through the browser keeps its login when another clone disconnects", async () => {
  const w = world();
  try {
    const net = network(
      () => json(startBody()),
      () => approved(credentialJson(clock().now())),
    );
    const one = w.checkout("one", PROJECT_ID, { fetch: net.fetch });
    const two = w.checkout("two", PROJECT_ID);
    await one.service.login({ origin: ORIGIN, project: PROJECT });
    await two.connect({ url: ORIGIN });
    await two.service.remoteDisconnect({});
    expect(w.savedOrigins()).toEqual([ORIGIN]);
    await one.service.remoteDisconnect({});
    expect(w.savedOrigins()).toEqual([]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a clone of another project on the same server does not keep this project's login", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID);
    const two = w.checkout("two", OTHER_PROJECT_ID);
    await one.connect(direct);
    await two.connect(direct);
    const gone = await one.service.remoteDisconnect({});
    expect(gone.tokenId).toBeDefined();
    expect(w.savedOrigins()).toEqual([direct.url]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("an unreadable list of clones keeps the login, and the next connect repairs it", async () => {
  const w = world();
  try {
    const one = w.checkout("one", PROJECT_ID, {
      readStdin: () => Promise.resolve(ONE_TOKEN),
    });
    await one.connect(direct);
    writeFileSync(checkoutsFile(w), "{");
    await one.service.remoteDisconnect({});
    expect(w.savedOrigins()).toEqual([direct.url]);
    await one.connect(direct);
    await one.service.remoteDisconnect({});
    expect(w.savedOrigins()).toEqual([]);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("the saved logins file keeps the shape an older Forge reads, whatever the number of clones", async () => {
  const w = world();
  try {
    for (const name of ["one", "two"])
      await w
        .checkout(name, PROJECT_ID, {
          readStdin: () => Promise.resolve(ONE_TOKEN),
        })
        .connect(direct);
    const saved = JSON.parse(
      readFileSync(join(w.sb.home, ".forge/cloud/credentials.json"), "utf8"),
    ) as { schema: number; entries: Record<string, object> };
    expect(Object.keys(saved)).toEqual(["schema", "entries"]);
    expect(Object.keys(saved.entries)).toEqual([
      `${direct.url}|${PROJECT_ID}|${PROJECT}`,
    ]);
    expect(Object.keys(Object.values(saved.entries)[0]!).sort()).toEqual([
      "device",
      "expiresAt",
      "id",
      "identity",
      "localDevice",
      "origin",
      "project",
      "token",
    ]);
  } finally {
    w.sb.close();
  }
}, 10_000);

function twoCheckouts() {
  const w = world();
  const one = w.checkout("one", PROJECT_ID, {
    readStdin: () => Promise.resolve(ONE_TOKEN),
  });
  const two = w.checkout("two", PROJECT_ID, {
    readStdin: () => Promise.resolve(TWO_TOKEN),
  });
  return { w, one, two };
}

test("the first checkout still reads and writes after a second checkout of the same project connects", async () => {
  const { w, one, two } = twoCheckouts();
  try {
    const results = [await one.connect(), await two.connect()];
    expect(w.savedOrigins()).toEqual([
      originOf(FIRST_PORT),
      originOf(FIRST_PORT + 1),
    ]);
    expect(await one.readsAndWrites(ONE_TOKEN)).toBe(true);
    expect(await two.readsAndWrites(TWO_TOKEN)).toBe(true);
    results.push(await one.connect());
    const shown = JSON.stringify([
      results,
      await one.service.remoteStatus({}),
      w.lines,
    ]);
    expect(shown.includes("fct_")).toBe(false);
  } finally {
    w.sb.close();
  }
}, 10_000);

for (const leaving of ["one", "two"] as const)
  test(`disconnecting checkout ${leaving}, even twice, leaves the other checkout of the project working`, async () => {
    const { w, one, two } = twoCheckouts();
    try {
      await one.connect();
      await two.connect();
      const [gone, stays, token] =
        leaving === "one" ? [one, two, TWO_TOKEN] : [two, one, ONE_TOKEN];
      expect(await gone.service.remoteDisconnect({})).toMatchObject({
        status: "disconnected",
      });
      expect(await gone.service.remoteDisconnect({})).toMatchObject({
        status: "not-connected",
      });
      expect(w.savedOrigins()).toEqual([stays.boundOrigin()!]);
      expect(await stays.readsAndWrites(token)).toBe(true);
      await gone.connect();
      expect(await stays.readsAndWrites(token)).toBe(true);
    } finally {
      w.sb.close();
    }
  }, 10_000);

test("a checkout that reconnects on a new port replaces only its own credential, also after its tunnel has ended", async () => {
  const { w, one, two } = twoCheckouts();
  try {
    await one.connect();
    await two.connect();
    const { supervisorPid } = await one.connect();
    expect(w.savedOrigins()).toEqual([
      originOf(FIRST_PORT + 1),
      originOf(FIRST_PORT + 2),
    ]);
    w.running.delete(supervisorPid!);
    await one.connect();
    expect(w.savedOrigins()).toEqual([
      originOf(FIRST_PORT + 1),
      originOf(FIRST_PORT + 3),
    ]);
    expect(await one.readsAndWrites(ONE_TOKEN)).toBe(true);
    expect(await two.readsAndWrites(TWO_TOKEN)).toBe(true);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a second checkout that starts with a copy of the first one's binding does not remove its credential", async () => {
  const { w, one, two } = twoCheckouts();
  try {
    await one.connect();
    writeFileSync(two.bindingPath, readFileSync(one.bindingPath));
    await two.connect();
    expect(await one.readsAndWrites(ONE_TOKEN)).toBe(true);
    expect(await two.readsAndWrites(TWO_TOKEN)).toBe(true);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("a checkout whose old port now belongs to another checkout's tunnel does not remove that credential", async () => {
  const { w, one, two } = twoCheckouts();
  try {
    const { supervisorPid } = await one.connect();
    w.running.delete(supervisorPid!);
    await two.connect({ localPort: FIRST_PORT });
    await one.connect();
    expect(await two.readsAndWrites(TWO_TOKEN)).toBe(true);
    expect(await one.readsAndWrites(ONE_TOKEN)).toBe(true);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("only a sibling tunnel can disambiguate saved logins with --project", async () => {
  const w = world();
  try {
    await w.checkout("one", PROJECT_ID).connect();
    await w.checkout("two", PROJECT_ID).connect();
    const net = network(
      () => json(startBody()),
      () => approved(credentialJson(clock().now())),
    );
    const third = w.checkout("three", PROJECT_ID, { fetch: net.fetch });
    const ordinary = await refusal(() =>
      third.service.login({ origin: ORIGIN }),
    );
    expect(ordinary.message).toContain(
      "The saved cloud credentials and the binding name different servers or projects",
    );
    const origin = "https://third.trycloudflare.com";
    const tunnel = await refusal(() => third.service.login({ origin }));
    expect(tunnel.message).toContain("Specify --project with --origin.");
    await third.service.login({ origin, project: PROJECT });
    expect(w.savedOrigins()).toContain(origin);
  } finally {
    w.sb.close();
  }
}, 10_000);

for (const missing of [true, false])
  test(`unbound disconnect gives usable logout advice with project file missing=${missing}`, async () => {
    const w = world();
    try {
      await w.checkout("one", PROJECT_ID).connect();
      const other = w.checkout("other", PROJECT_ID);
      const path = join(other.root, ".forge", "project.json");
      const manifest = readFileSync(path);
      if (missing) rmSync(path);
      await other.service.remoteDisconnect({});
      expect(w.savedOrigins()).toHaveLength(1);
      const advice = w.lines.join(" ");
      expect(advice).toContain("forge auth logout");
      expect(advice.includes("restore .forge/project.json")).toBe(missing);
      if (missing) writeFileSync(path, manifest);
      await other.service.logout({});
      expect(w.savedOrigins()).toEqual([]);
    } finally {
      w.sb.close();
    }
  }, 10_000);

test("a login keeps its own tunnel target while another checkout has a credential for a different tunnel", () => {
  const key = (origin: string, project = PROJECT) => ({
    origin,
    identity: PROJECT_ID,
    project,
  });
  const own = key(originOf(FIRST_PORT));
  const other = key(originOf(FIRST_PORT + 1));
  const target = (...saved: (typeof own)[]) =>
    resolveTarget({}, PROJECT_ID, { schema: 1, ...own }, saved);
  expect(target(own, other)).toEqual({ origin: own.origin, project: PROJECT });
  expect(() => target(own, key(other.origin, "another"))).toThrow(ForgeFailure);
  expect(() => target(own, key("https://forge.example.test"))).toThrow(
    ForgeFailure,
  );
}, 10_000);

test("disconnecting a bound checkout with a copied binding keeps the shared tunnel credential and returns no tokenId", async () => {
  const { w, one, two } = twoCheckouts();
  try {
    await one.connect();
    writeFileSync(two.bindingPath, readFileSync(one.bindingPath));
    const gone = await two.service.remoteDisconnect({});
    expect(gone.status).toBe("disconnected");
    expect(gone.tokenId).toBeUndefined();
    expect(await one.readsAndWrites(ONE_TOKEN)).toBe(true);
  } finally {
    w.sb.close();
  }
}, 10_000);

test("disconnecting a bound checkout whose port is held by another tunnel keeps that credential and returns no tokenId", async () => {
  const { w, one, two } = twoCheckouts();
  try {
    const { supervisorPid } = await one.connect();
    w.running.delete(supervisorPid!);
    await two.connect({ localPort: FIRST_PORT });
    const gone = await one.service.remoteDisconnect({});
    expect(gone.status).toBe("disconnected");
    expect(gone.tokenId).toBeUndefined();
    expect(await two.readsAndWrites(TWO_TOKEN)).toBe(true);
  } finally {
    w.sb.close();
  }
}, 10_000);

for (const same of [true, false])
  test(`direct loopback clones on ${same ? "one server" : "different servers"} survive a repeated disconnect`, async () => {
    const w = world();
    try {
      const clone = (name: string) =>
        w.checkout(name, PROJECT_ID, {
          readStdin: () => Promise.resolve(ONE_TOKEN),
        });
      const one = clone("one");
      const two = clone("two");
      await one.connect({ url: originOf(FIRST_PORT) });
      await two.connect({ url: originOf(same ? FIRST_PORT : FIRST_PORT + 1) });
      await one.service.remoteDisconnect({});
      expect(await two.readIssue(ONE_TOKEN)).toEqual({ id: "forge-1" });
      rmSync(checkoutsFile(w));
      expect((await one.service.remoteDisconnect({})).status).toBe(
        "not-connected",
      );
      expect(await two.readIssue(ONE_TOKEN)).toEqual({ id: "forge-1" });
      expect(w.lines.join(" ")).toContain("forge auth logout");
      await two.service.remoteDisconnect({});
      expect(w.savedOrigins()).toEqual([]);
    } finally {
      w.sb.close();
    }
  }, 10_000);

test("an origin without a matching tunnel names the project option", () => {
  const saved = [FIRST_PORT, FIRST_PORT + 1].map((port) => ({
    origin: originOf(port),
    identity: PROJECT_ID,
    project: PROJECT,
  }));
  const origin = originOf(FIRST_PORT + 2);
  expect(() => resolveTarget({ origin }, PROJECT_ID, undefined, saved)).toThrow(
    "--project",
  );
  expect(
    resolveTarget({ origin, project: PROJECT }, PROJECT_ID, undefined, saved),
  ).toEqual({ origin, project: PROJECT });
});
