import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { windowsPrivateFiles } from "../../src/adapters/process/windows-acl.ts";
import { privateFileGuard } from "../../src/adapters/store-sqlite/private-files.ts";
import {
  DAEMON_REPLY_DEADLINE_MS,
  readDaemonKey,
  requestDaemon,
  type DaemonOutcome,
} from "../../src/assembly/daemon-client.ts";
import {
  clearDaemonLaunchMarker,
  DAEMON_LAUNCH_WINDOW_MS,
  daemonLaunchMarkerPath,
} from "../../src/assembly/daemon-files.ts";
import { launchDaemon } from "../../src/assembly/daemon-launch.ts";
import {
  createFrameReader,
  daemonEndpoint,
  daemonProof,
  encodeFrame,
  parseChallenge,
  parseReply,
  type DaemonReply,
} from "../../src/assembly/daemon-protocol.ts";
import {
  publishDaemonKey,
  startDaemonServer,
  type DaemonServer,
} from "../../src/assembly/daemon-server.ts";
import type { EngineCall } from "../../src/assembly/engine.ts";
import {
  recordedPathsUnchanged,
  SetupFileRecorder,
  type RecordedSetup,
} from "../../src/assembly/setup-cache.ts";
import { openPrivateDeviceRoot } from "../../src/assembly/state.ts";
import type { ProcessHandoffPort } from "../../src/ports/process-handoff.ts";

type Outcome =
  | { kind: "done"; stdout: string; exitCode: number }
  | { kind: "decline"; reason: string }
  | { kind: "absent" }
  | { kind: "failed" };

type Act =
  | { op: "start" }
  | { op: "stop" }
  | { op: "call"; key: "live" | "stale" | "wrong" }
  | { op: "rawCall"; key: "live" | "wrong" }
  | { op: "cliCall" }
  | { op: "publish" }
  | { op: "shareKey" }
  | { op: "deliver"; which: "oldest" | "newest" }
  | { op: "rotate" }
  | { op: "launch"; fail: boolean }
  | { op: "ageMarker" }
  | { op: "futureMarker" }
  | { op: "clearMarker" }
  | { op: "cfgWrite"; version: 1 | 2 }
  | { op: "cfgAge" }
  | { op: "cfgCapture" }
  | { op: "cfgCheck" };

type Reply =
  | { kind: "started"; started: boolean; liveCount: number; code: string }
  | { kind: "stopping" }
  | { kind: "none" }
  | {
      kind: "callNow";
      marker: string;
      authenticated: boolean;
      liveAtCall: boolean;
      ran: boolean;
      keyState: string;
      outcome: Outcome;
    }
  | {
      kind: "pending";
      marker: string;
      authenticated: boolean;
      liveAtCall: boolean;
      keyState: string;
      gatesHeld: number;
      idleFiresWhileHeld: number;
    }
  | {
      kind: "delivered";
      marker: string;
      authenticated: boolean;
      liveAtCall: boolean;
      ran: boolean;
      keyState: string;
      outcome: Outcome;
      releasedBeforeDeadline: boolean;
      finalGateReleased: boolean;
      idlePendingAfterRelease: number;
      idleFiresAfterRelease: number;
      serverLiveAfterRelease: boolean;
    }
  | { kind: "rotated" }
  | { kind: "published" }
  | { kind: "shared"; ok: boolean }
  | {
      kind: "launch";
      launched: boolean;
      attempts: number;
      handoffOk: boolean;
      markerState: string;
    }
  | { kind: "marker"; markerState: string }
  | { kind: "cfgWritten"; version: number }
  | { kind: "cfgAged"; aged: boolean }
  | { kind: "captured"; ok: boolean }
  | {
      kind: "setupCheck";
      unchanged: boolean;
      writtenSinceCapture: boolean;
      agedCapture: boolean;
      hasRecorded: boolean;
    };

interface EngineGate {
  marker: string;
  release: () => void;
}

interface ClientEntry {
  marker: string;
  authenticated: boolean;
  liveAtCall: boolean;
  keyState: string;
  startedAtMs: number;
  deadlineMs: number;
  promise: Promise<DaemonOutcome>;
}

interface App {
  dir: string;
  deviceRoot: string;
  address: string;
  keyPath: string;
  markerPath: string;
  sharedPath: string;
  cfgPath: string;
  env: Record<string, string>;
  server: DaemonServer | undefined;
  closePromise: Promise<void> | undefined;
  starting: boolean;
  live: boolean;
  closing: boolean;
  liveCount: number;
  maxLive: number;
  liveKey: Buffer | undefined;
  serverKey: Buffer;
  prevKey: Buffer;
  keySeq: number;
  seq: number;
  engineGates: EngineGate[];
  engineRuns: string[];
  clients: Map<string, ClientEntry>;
  engineWaiters: Map<string, () => void>;
  starts: number;
  recorded: RecordedSetup | undefined;
  cfgAged: boolean;
  ageSeq: number;
  cfgAgedCapture: boolean;
  cfgWrittenSinceCapture: boolean;
  idleFires: number;
  deviceRootHeld: ReturnType<typeof openPrivateDeviceRoot> | undefined;
}

const MODEL_IDLE_MS = 979_797;

interface CapturedIdleTimer {
  callback: () => void;
}

const pendingIdleTimers: CapturedIdleTimer[] = [];
let idleTimerCaptureInstalled = false;

function installIdleTimerCapture(): void {
  if (idleTimerCaptureInstalled) return;
  idleTimerCaptureInstalled = true;
  const underlyingSetTimeout = globalThis.setTimeout;
  const underlyingClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((
    callback: unknown,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === MODEL_IDLE_MS && typeof callback === "function") {
      const captured: CapturedIdleTimer = {
        callback: () => {
          (callback as (...values: unknown[]) => void)(...args);
        },
      };
      pendingIdleTimers.push(captured);
      return captured;
    }
    return (underlyingSetTimeout as (...values: unknown[]) => unknown)(
      callback,
      delay,
      ...args,
    );
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = (handle?: unknown) => {
    const index = pendingIdleTimers.indexOf(handle as CapturedIdleTimer);
    if (index >= 0) {
      pendingIdleTimers.splice(index, 1);
      return;
    }
    (underlyingClearTimeout as (...values: unknown[]) => void)(handle);
  };
}

function firePendingIdleTimers(app: App): number {
  const firesBefore = app.idleFires;
  const pending = pendingIdleTimers.splice(0);
  for (const timer of pending) timer.callback();
  return app.idleFires - firesBefore;
}

const outcomeOf = (outcome: DaemonOutcome): Outcome => {
  if (outcome.kind === "done")
    return {
      kind: "done",
      stdout: outcome.stdout,
      exitCode: outcome.exitCode,
    };
  if (outcome.kind === "decline")
    return { kind: "decline", reason: outcome.reason };
  return outcome;
};

function markerStateAt(app: App, nowMs: number): string {
  const held = lstatSync(app.markerPath, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (held === undefined) return "none";
  const ageMs = nowMs - Number(held.mtimeMs);
  return ageMs >= 0 && ageMs < DAEMON_LAUNCH_WINDOW_MS ? "fresh" : "stale";
}

function beginLaunchAtControlledNow(
  app: App,
  handoff: ProcessHandoffPort,
): { markerState: string; launched: Promise<boolean> } {
  const unpatchedNow = Date.now;
  const controlledNowMs = unpatchedNow();
  Date.now = () => controlledNowMs;
  try {
    return {
      markerState: markerStateAt(app, controlledNowMs),
      launched: launchDaemon({ ...app.env }, handoff),
    };
  } finally {
    Date.now = unpatchedNow;
  }
}

interface CallAuthentication {
  authenticated: boolean;
  keyState: string;
}

function authenticatedFor(app: App, proofKey: Buffer | undefined): boolean {
  return (
    app.liveKey !== undefined &&
    proofKey !== undefined &&
    proofKey.equals(app.liveKey)
  );
}

async function beginCall(
  app: App,
  marker: string,
  liveAtCall: boolean,
  deadlineMs: number,
  resolveAuthentication: (
    engineStarted: boolean,
  ) => Promise<CallAuthentication>,
  makeCall: () => Promise<DaemonOutcome>,
): Promise<Reply> {
  let signal = () => {};
  const started = new Promise<void>((done) => {
    signal = done;
  });
  app.engineWaiters.set(marker, signal);
  const entry: ClientEntry = {
    marker,
    authenticated: false,
    liveAtCall,
    keyState: "",
    startedAtMs: Date.now(),
    deadlineMs,
    promise: makeCall(),
  };
  app.clients.set(marker, entry);
  const raced = await Promise.race([
    entry.promise.then(() => "settled" as const),
    started.then(() => "started" as const),
  ]);
  app.engineWaiters.delete(marker);
  if (raced === "started") {
    const resolved = await resolveAuthentication(true);
    entry.authenticated = resolved.authenticated;
    entry.keyState = resolved.keyState;
    const gatesHeld = app.engineGates.length;
    const idleFiresWhileHeld = firePendingIdleTimers(app);
    return {
      kind: "pending",
      marker,
      authenticated: entry.authenticated,
      liveAtCall,
      keyState: resolved.keyState,
      gatesHeld,
      idleFiresWhileHeld,
    };
  }
  const outcome = await entry.promise;
  app.clients.delete(marker);
  const resolved = await resolveAuthentication(false);
  entry.authenticated = resolved.authenticated;
  entry.keyState = resolved.keyState;
  return {
    kind: "callNow",
    marker,
    authenticated: entry.authenticated,
    liveAtCall,
    ran: app.engineRuns.includes(marker),
    keyState: resolved.keyState,
    outcome: outcomeOf(outcome),
  };
}

function rawDaemonCall(
  address: string,
  proofKey: Buffer,
  marker: string,
  cwd: string,
  env: Record<string, string>,
): Promise<DaemonOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = connect(address);
    const read = createFrameReader();
    const finish = (outcome: DaemonOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ kind: "failed" }), 8_000).unref();
    socket.once("connect", () =>
      socket.write(
        encodeFrame({ v: 1, kind: "hello", nonce: `raw-${marker}` }),
      ),
    );
    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = read(chunk);
      } catch {
        finish({ kind: "failed" });
        return;
      }
      for (const frame of frames) {
        const challenge = parseChallenge(frame);
        if (challenge !== undefined) {
          socket.write(
            encodeFrame({
              v: 1,
              kind: "cli",
              argv: [marker],
              cwd,
              env,
              proof: daemonProof(proofKey, "client", challenge.nonce),
            }),
          );
          continue;
        }
        finish(parseReply(frame) ?? { kind: "failed" });
      }
    });
    socket.once("error", () => finish({ kind: "failed" }));
    socket.once("close", () => finish({ kind: "failed" }));
  });
}

const daemon = host<
  App,
  Act,
  Reply,
  {
    live: boolean;
    closing: boolean;
    pending: number;
    engineRuns: string[];
    maxLive: number;
    starts: number;
    hasRecorded: boolean;
  }
>({
  open() {
    installIdleTimerCapture();
    const shortRoot = process.platform === "win32" ? tmpdir() : "/tmp";
    const dir = mkdtempSync(join(shortRoot, "fd-"));
    try {
      const deviceRoot = join(dir, "d");
      mkdirSync(deviceRoot, { recursive: true, mode: 0o700 });
      if (process.platform === "win32")
        privateFileGuard(windowsPrivateFiles()).directory(deviceRoot);
      const { address, keyPath } = daemonEndpoint(deviceRoot);
      const app: App = {
        dir,
        deviceRoot,
        address,
        keyPath,
        markerPath: daemonLaunchMarkerPath(keyPath),
        sharedPath: `${keyPath}.shared`,
        cfgPath: join(dir, "config.yaml"),
        env: { FORGE_DEVICE_ROOT: deviceRoot },
        server: undefined,
        closePromise: undefined,
        starting: false,
        live: false,
        closing: false,
        liveCount: 0,
        maxLive: 0,
        liveKey: undefined,
        serverKey: Buffer.alloc(32, 1),
        prevKey: Buffer.alloc(32, 2),
        keySeq: 2,
        seq: 0,
        engineGates: [],
        engineRuns: [],
        clients: new Map(),
        engineWaiters: new Map(),
        starts: 0,
        recorded: undefined,
        cfgAged: false,
        ageSeq: 0,
        cfgAgedCapture: false,
        cfgWrittenSinceCapture: false,
        idleFires: 0,
        deviceRootHeld: undefined,
      };
      writeFileSync(app.cfgPath, "v1-content\n");
      if (process.platform === "win32")
        app.deviceRootHeld = openPrivateDeviceRoot(deviceRoot);
      return app;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  },
  async act(app, a) {
    switch (a.op) {
      case "start": {
        if (app.live || app.closing || app.starting)
          return {
            kind: "started",
            started: false,
            liveCount: app.liveCount,
            code: "",
          };
        app.starting = true;
        const keyAtStart = Buffer.from(app.serverKey);
        try {
          const server = await startDaemonServer({
            address: app.address,
            key: keyAtStart,
            idleMs: MODEL_IDLE_MS,
            onIdle: () => {
              app.idleFires += 1;
            },
            engine: {
              run(call: EngineCall): Promise<DaemonReply> {
                const marker = call.argv[0] ?? "";
                app.engineRuns.push(marker);
                app.engineWaiters.get(marker)?.();
                return new Promise<DaemonReply>((resolve) => {
                  app.engineGates.push({
                    marker,
                    release: () =>
                      resolve({
                        v: 1,
                        kind: "done",
                        exitCode: 0,
                        stdout: marker,
                      }),
                  });
                });
              },
            },
          });
          app.starting = false;
          app.server = server;
          app.live = true;
          app.liveKey = keyAtStart;
          app.liveCount += 1;
          app.maxLive = Math.max(app.maxLive, app.liveCount);
          clearDaemonLaunchMarker(app.keyPath);
          return {
            kind: "started",
            started: true,
            liveCount: app.liveCount,
            code: "",
          };
        } catch (error) {
          app.starting = false;
          throw error;
        }
      }
      case "stop": {
        if (!app.live || app.closing || app.server === undefined)
          return { kind: "none" };
        app.closing = true;
        const closing = app.server;
        app.closePromise = closing.close().then(() => {
          app.live = false;
          app.closing = false;
          app.liveCount -= 1;
          app.server = undefined;
          app.liveKey = undefined;
          app.closePromise = undefined;
        });
        return { kind: "stopping" };
      }
      case "call": {
        app.seq += 1;
        const marker = `m${app.seq}`;
        const chosen =
          a.key === "live"
            ? (app.liveKey ?? app.serverKey)
            : a.key === "stale"
              ? app.prevKey
              : Buffer.alloc(32, 99);
        return await beginCall(
          app,
          marker,
          app.live,
          8_000,
          () =>
            Promise.resolve({
              authenticated: authenticatedFor(app, chosen),
              keyState: "direct",
            }),
          () =>
            requestDaemon(
              app.address,
              chosen,
              {
                v: 1,
                kind: "cli",
                argv: [marker],
                cwd: app.deviceRoot,
                env: { ...app.env },
              },
              8_000,
            ),
        );
      }
      case "rawCall": {
        app.seq += 1;
        const marker = `m${app.seq}`;
        const proofKey =
          a.key === "live"
            ? (app.liveKey ?? app.serverKey)
            : Buffer.alloc(32, 99);
        return await beginCall(
          app,
          marker,
          app.live,
          8_000,
          () =>
            Promise.resolve({
              authenticated: authenticatedFor(app, proofKey),
              keyState: "raw",
            }),
          () =>
            rawDaemonCall(app.address, proofKey, marker, app.deviceRoot, {
              ...app.env,
            }),
        );
      }
      case "cliCall": {
        app.seq += 1;
        const marker = `m${app.seq}`;
        let observedKey: Buffer | undefined;
        let observedKeyState = "absent";
        return await beginCall(
          app,
          marker,
          app.live,
          DAEMON_REPLY_DEADLINE_MS,
          () =>
            Promise.resolve({
              authenticated: authenticatedFor(app, observedKey),
              keyState: observedKeyState,
            }),
          async () => {
            const key = await readDaemonKey(app.deviceRoot, app.keyPath);
            if (key === "absent") {
              observedKeyState = "absent";
              return { kind: "absent" };
            }
            if (key === "untrusted") {
              observedKeyState = "untrusted";
              return { kind: "failed" };
            }
            observedKey = Buffer.from(key);
            observedKeyState = "present";
            return await requestDaemon(
              app.address,
              key,
              {
                v: 1,
                kind: "cli",
                argv: [marker],
                cwd: app.deviceRoot,
                env: { ...app.env },
              },
              DAEMON_REPLY_DEADLINE_MS,
            );
          },
        );
      }
      case "publish":
        publishDaemonKey(app.keyPath, app.serverKey);
        return { kind: "published" };
      case "shareKey": {
        try {
          if (!existsSync(app.keyPath) || existsSync(app.sharedPath))
            return { kind: "shared", ok: false };
          linkSync(app.keyPath, app.sharedPath);
          return { kind: "shared", ok: true };
        } catch {
          return { kind: "shared", ok: false };
        }
      }
      case "deliver": {
        const gate =
          a.which === "oldest" ? app.engineGates[0] : app.engineGates.at(-1);
        if (gate === undefined) return { kind: "none" };
        app.engineGates.splice(app.engineGates.indexOf(gate), 1);
        const lastGate = app.engineGates.length === 0;
        const runsAtRelease = app.engineRuns.length;
        const entry = app.clients.get(gate.marker);
        const releasedBeforeDeadline =
          entry !== undefined &&
          Date.now() - entry.startedAtMs < entry.deadlineMs;
        gate.release();
        if (entry === undefined) return { kind: "none" };
        const outcome = await entry.promise;
        const finalGateReleased =
          lastGate && app.engineRuns.length === runsAtRelease;
        app.clients.delete(gate.marker);
        const idlePendingAfterRelease = pendingIdleTimers.length;
        const serverLiveAfterRelease = app.live && !app.closing;
        const idleFiresAfterRelease = finalGateReleased
          ? firePendingIdleTimers(app)
          : 0;
        return {
          kind: "delivered",
          marker: gate.marker,
          authenticated: entry.authenticated,
          liveAtCall: entry.liveAtCall,
          ran: app.engineRuns.includes(gate.marker),
          keyState: entry.keyState,
          outcome: outcomeOf(outcome),
          releasedBeforeDeadline,
          finalGateReleased,
          idlePendingAfterRelease,
          idleFiresAfterRelease,
          serverLiveAfterRelease,
        };
      }
      case "rotate":
        app.prevKey = app.serverKey;
        app.keySeq += 1;
        app.serverKey = Buffer.alloc(32, app.keySeq);
        return { kind: "rotated" };
      case "launch":
      case "ageMarker":
      case "futureMarker":
      case "clearMarker": {
        if (a.op === "ageMarker" || a.op === "futureMarker") {
          try {
            const when = new Date(
              Date.now() +
                (a.op === "ageMarker"
                  ? -DAEMON_LAUNCH_WINDOW_MS - 1_000
                  : 20_000),
            );
            utimesSync(app.markerPath, when, when);
          } catch {
            return {
              kind: "marker",
              markerState: markerStateAt(app, Date.now()),
            };
          }
          return {
            kind: "marker",
            markerState: markerStateAt(app, Date.now()),
          };
        }
        if (a.op === "clearMarker") {
          clearDaemonLaunchMarker(app.keyPath);
          return {
            kind: "marker",
            markerState: markerStateAt(app, Date.now()),
          };
        }
        const fail = a.fail;
        let attempts = 0;
        const handoff: ProcessHandoffPort = {
          start: () => {
            attempts += 1;
            app.starts += 1;
            return fail
              ? Promise.reject(new Error("handoff refused"))
              : Promise.resolve();
          },
        };
        const launchedAtControlledNow = beginLaunchAtControlledNow(
          app,
          handoff,
        );
        const launched = await launchedAtControlledNow.launched;
        return {
          kind: "launch",
          launched,
          attempts,
          handoffOk: !fail,
          markerState: launchedAtControlledNow.markerState,
        };
      }
      case "cfgWrite":
        writeFileSync(
          app.cfgPath,
          a.version === 1 ? "v1-content\n" : "v2-content-longer\n",
        );
        app.cfgAged = false;
        app.cfgWrittenSinceCapture = true;
        return { kind: "cfgWritten", version: a.version };
      case "cfgAge": {
        try {
          app.ageSeq += 1;
          const when = new Date(Date.now() - (10_000 + app.ageSeq * 1_000));
          utimesSync(app.cfgPath, when, when);
          app.cfgAged = true;
          if (app.recorded !== undefined) app.cfgWrittenSinceCapture = true;
          return { kind: "cfgAged", aged: true };
        } catch {
          return { kind: "cfgAged", aged: false };
        }
      }
      case "cfgCapture": {
        const recorder = new SetupFileRecorder();
        recorder.record(app.cfgPath);
        app.recorded = recorder.finish();
        app.cfgAgedCapture = app.cfgAged;
        app.cfgWrittenSinceCapture = false;
        return { kind: "captured", ok: app.recorded !== undefined };
      }
      case "cfgCheck": {
        if (app.recorded === undefined)
          return {
            kind: "setupCheck",
            unchanged: false,
            writtenSinceCapture: app.cfgWrittenSinceCapture,
            agedCapture: app.cfgAgedCapture,
            hasRecorded: false,
          };
        return {
          kind: "setupCheck",
          unchanged: recordedPathsUnchanged(
            app.recorded.paths,
            app.recorded.capturedAtNs,
          ),
          writtenSinceCapture: app.cfgWrittenSinceCapture,
          agedCapture: app.cfgAgedCapture,
          hasRecorded: true,
        };
      }
    }
  },
  observe(app) {
    return {
      live: app.live,
      closing: app.closing,
      pending: app.engineGates.length,
      engineRuns: [...app.engineRuns],
      maxLive: app.maxLive,
      starts: app.starts,
      hasRecorded: app.recorded !== undefined,
    };
  },
  async close(app) {
    for (const gate of app.engineGates.splice(0)) gate.release();
    await Promise.allSettled(
      [...app.clients.values()].map((entry) => entry.promise),
    );
    if (app.closePromise !== undefined) await app.closePromise;
    else if (app.server !== undefined) await app.server.close();
    app.deviceRootHeld?.close();
    rmSync(app.dir, { recursive: true, force: true });
  },
});

interface State {
  authenticatedMarkers: string[];
  sawCall: boolean;
  cliKeyPublished: boolean;
  successfulCliCalls: number;
}

export default test<Act, State, { daemon: typeof daemon }>({
  id: "daemon-ipc",
  maxSteps: 14,
  concurrency: 2,
  allowPending: true,
  hosts: { daemon },
  state: () => ({
    authenticatedMarkers: [],
    sawCall: false,
    cliKeyPublished: false,
    successfulCliCalls: 0,
  }),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.daemon;
    if (w.state.successfulCliCalls === 0) {
      if (!w.state.cliKeyPublished) return [choice<Act>({ op: "publish" }, 3)];
      if (!snap?.live && !snap?.closing)
        return [choice<Act>({ op: "start" }, 3)];
      if (snap !== undefined && snap.live && snap.pending > 0)
        return [choice<Act>({ op: "deliver", which: "oldest" }, 3)];
      if (snap?.live) return [choice<Act>({ op: "cliCall" }, 3)];
      return [choice<Act>({ op: "publish" }, 3)];
    }
    const out: Choice<Act>[] = [];
    if (snap !== undefined && !snap.live && !snap.closing)
      out.push(choice<Act>({ op: "start" }, 3));
    if (snap?.live && !snap.closing) out.push(choice<Act>({ op: "stop" }));
    if (snap?.closing !== true)
      out.push(
        choice<Act>({ op: "call", key: "live" }, 3),
        choice<Act>({ op: "call", key: "stale" }, 2),
        choice<Act>({ op: "call", key: "wrong" }, 2),
        choice<Act>({ op: "rawCall", key: "live" }, 2),
        choice<Act>({ op: "rawCall", key: "wrong" }, 3),
        choice<Act>({ op: "cliCall" }, 2),
      );
    out.push(
      choice<Act>({ op: "publish" }),
      choice<Act>({ op: "deliver", which: "oldest" }, 3),
      choice<Act>({ op: "deliver", which: "newest" }),
      choice<Act>({ op: "rotate" }),
      choice<Act>({ op: "launch", fail: false }, 2),
      choice<Act>({ op: "launch", fail: true }),
      choice<Act>({ op: "ageMarker" }),
      choice<Act>({ op: "futureMarker" }),
      choice<Act>({ op: "clearMarker" }),
      choice<Act>({ op: "cfgWrite", version: 1 }),
      choice<Act>({ op: "cfgWrite", version: 2 }),
      choice<Act>({ op: "cfgAge" }),
      choice<Act>({ op: "cfgCapture" }, 2),
      choice<Act>({ op: "cfgCheck" }, 2),
    );
    if (process.platform !== "win32") out.push(choice<Act>({ op: "shareKey" }));
    return out;
  },
  act(w, a) {
    w.hosts.daemon.send(a);
  },
  reply(w, sent, raw) {
    const r = raw as Reply;
    void sent;
    if (r.kind === "published") w.state.cliKeyPublished = true;
    if (r.kind === "started")
      assert(
        !r.started || r.liveCount <= 1,
        "start-leaves-one-live-server",
        `started a server leaving ${r.liveCount} live`,
      );
    if (
      r.kind === "callNow" ||
      r.kind === "pending" ||
      r.kind === "delivered"
    ) {
      w.state.sawCall = true;
      if (r.authenticated && !w.state.authenticatedMarkers.includes(r.marker))
        w.state.authenticatedMarkers.push(r.marker);
      if (r.kind !== "pending" && r.outcome.kind === "done") {
        assert(
          r.outcome.stdout === r.marker,
          "reply-belongs-to-its-request",
          `reply for ${r.marker} carried ${JSON.stringify(r.outcome.stdout)}`,
        );
        assert(
          r.outcome.exitCode === 0,
          "completed-reply-has-zero-exit",
          `reply for ${r.marker} completed with exit ${r.outcome.exitCode}`,
        );
      }
      if (!r.authenticated && r.liveAtCall && r.kind !== "pending") {
        assert(
          r.outcome.kind !== "done",
          "unauthenticated-peer-gets-no-result",
          `unauthenticated call ${r.marker} got ${r.outcome.kind}`,
        );
        assert(
          !r.ran,
          "unauthenticated-peer-runs-nothing",
          `unauthenticated call ${r.marker} reached the engine`,
        );
      }
      if (r.keyState === "untrusted" && r.kind !== "pending") {
        assert(
          r.outcome.kind !== "done" && !r.ran,
          "untrusted-key-file-sends-nothing",
          `untrusted key call ${r.marker} got ${r.outcome.kind} ran=${r.ran}`,
        );
      }
      if (r.kind === "delivered")
        assert(
          r.ran,
          "released-call-reached-engine",
          `delivered call ${r.marker} never reached the engine`,
        );
      if (
        r.kind === "delivered" &&
        r.authenticated &&
        r.liveAtCall &&
        r.releasedBeforeDeadline
      )
        assert(
          r.outcome.kind === "done" && r.ran,
          "released-authenticated-call-completes",
          `released call ${r.marker} got ${r.outcome.kind} ran=${r.ran}`,
        );
      if (r.kind === "pending" && r.gatesHeld > 0)
        assert(
          r.idleFiresWhileHeld === 0,
          "idle-timer-not-fired-while-engine-gate-held",
          `idle fired ${r.idleFiresWhileHeld} times while ${r.gatesHeld} gates held for ${r.marker}`,
        );
      if (
        r.kind === "delivered" &&
        r.finalGateReleased &&
        r.serverLiveAfterRelease
      )
        assert(
          r.idleFiresAfterRelease === 1,
          "idle-shutdown-fires-after-final-gate",
          `idle fired ${r.idleFiresAfterRelease} times (pending ${r.idlePendingAfterRelease}) after final gate ${r.marker} released`,
        );
      if (
        r.kind !== "pending" &&
        r.keyState === "present" &&
        r.authenticated &&
        r.ran &&
        r.outcome.kind === "done" &&
        r.outcome.stdout === r.marker &&
        r.outcome.exitCode === 0
      )
        w.state.successfulCliCalls += 1;
      if (
        r.kind === "delivered" &&
        r.keyState === "present" &&
        r.authenticated &&
        r.liveAtCall
      )
        assert(
          r.outcome.kind === "done" && r.ran,
          "cli-call-through-published-key-reaches-daemon",
          `cli call ${r.marker} got ${r.outcome.kind} ran=${r.ran}`,
        );
    }
    if (r.kind === "launch") {
      if (r.markerState === "fresh")
        assert(
          !r.launched,
          "launch-backoff-inside-window",
          `launched inside the window with attempts ${r.attempts}`,
        );
      if (r.markerState !== "fresh" && r.handoffOk)
        assert(
          r.launched,
          "launch-allowed-outside-window",
          `refused launch with marker ${r.markerState}`,
        );
      assert(
        r.attempts === (r.markerState === "fresh" ? 0 : 1),
        "launch-starts-agreed-processes",
        `launched=${r.launched} attempts ${r.attempts} marker=${r.markerState}`,
      );
    }
    if (r.kind === "setupCheck" && r.hasRecorded) {
      if (r.writtenSinceCapture)
        assert(
          !r.unchanged,
          "no-stale-setup-after-change",
          "setup cache still trusted after its input changed",
        );
      if (!r.writtenSinceCapture && r.agedCapture)
        assert(
          r.unchanged,
          "unchanged-aged-setup-trusted",
          "setup cache distrusted an aged unchanged input",
        );
    }
  },
  check(w) {
    assert(
      w.step < 8 || w.state.successfulCliCalls > 0,
      "cli-call-succeeded-in-guided-opening",
      `no successful cli call by step ${w.step}`,
    );
    const snap = w.snapshots.daemon;
    if (snap === undefined) return;
    assert(
      snap.maxLive <= 1,
      "at-most-one-live-server",
      `saw ${snap.maxLive} live servers for one endpoint`,
    );
    assert(
      new Set(snap.engineRuns).size === snap.engineRuns.length,
      "engine-run-once-per-request",
      `engine runs ${JSON.stringify(snap.engineRuns)}`,
    );
    for (const marker of snap.engineRuns)
      assert(
        w.state.authenticatedMarkers.includes(marker),
        "engine-runs-only-for-authenticated-calls",
        `engine ran unauthenticated marker ${marker}`,
      );
  },
});
