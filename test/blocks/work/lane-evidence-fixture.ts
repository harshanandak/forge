import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { projectTemp } from "../../support/project-temp.ts";
import { join } from "node:path";
import manifest from "../../../src/blocks/work/forge.block.json" with { type: "json" };
import { createSqliteStore } from "../../../src/adapters/store-sqlite/index.ts";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import { workFamilyPolicy } from "../../../src/blocks/work/state-families.ts";
import type { HandlerCall } from "../../../src/contract/author.ts";
import { bindContext } from "../../../src/contract/context.ts";
import { StateOwner } from "../../../src/core/state/index.ts";
import { refuse } from "../../../src/core/trust/index.ts";
import type {
  BlockManifest,
  StateRecord,
} from "../../../src/generated/types.ts";

type Data = Record<string, unknown>;
const id = "work-1",
  branch = "feat/lane",
  workspace = "/lane";
export const evidenceInput = {
  id,
  branch,
  workspace,
  head: "a".repeat(40),
  digest: "sha256:" + "a".repeat(64),
  pr: "https://github.com/example/project/pull/7",
  kind: "gate",
  expectRevision: 0,
  transition: "reserve",
};
const actor = { kind: "agent", id: "builder" } as const;
const session = { id: "session", device: "device" };
const holder = { actor, session };
export const reserved = { phase: "reserved", actions: 1, reservation: 1 };
type Handler = (call: HandlerCall<Data>) => StateRecord;
const ops = require("../../../src/blocks/work/entry.cts") as Record<
  string,
  Handler
>;
const declaration = (manifest as BlockManifest).operations["lane.evidence"]!;
const globals = globalThis as Data;
const ns = "forge/work";
export const subject = "issue:work-1",
  key = "lane-evidence:work-1";
export const global = "autopilot:global",
  at = "2026-01-01T00:00:00.000Z";
const {
  expectRevision: _revision,
  transition: _transition,
  ...binding
} = evidenceInput;
export const evidenceRecord = {
  ...binding,
  ...reserved,
  generation: 1,
  holder,
  startedAt: at,
  reviewRounds: 1,
  ciFixRounds: 0,
};
const brief = "/brief.md";
export const lane = { issue: id, branch, worktree: workspace, brief };
export const issue = {
  id: lane.issue,
  title: "Evidence",
  status: "open",
  labels: [],
  dependsOn: [],
  createdAt: at,
};
export async function openEvidenceStore(
  root: string,
  file: string,
  readOnly = false,
  now = Date.now,
) {
  const path = join(root, file);
  const result = await createSqliteStore(root).open({ path, readOnly });
  if (!result.ok) throw new Error(result.unavailable.reason);
  const families = [workFamilyPolicy];
  const owner = new StateOwner(result.handle.value, { now }, families);
  const snapshot = () => {
    const { image: _image, ...data } = owner.export();
    return data;
  };
  return { owner, snapshot, close: () => result.handle.close() };
}
type Store = Omit<ReturnType<StateOwner["export"]>, "image">;
export function errorCode(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return (error as { error?: { code?: string } }).error?.code;
  }
}
export function expectUnrelated(after: Store, before: Store) {
  const keep = (row: { key: string }) => row.key !== key;
  expect(after.records.filter(keep)).toEqual(before.records.filter(keep));
  expect(after.events.filter(keep)).toEqual(before.events.filter(keep));
  expect(after.leases).toEqual(before.leases);
  expect(after.requests).toEqual(before.requests);
}
export async function evidenceFixture() {
  const root = mkdtempSync(join(projectTemp(), "forge-evidence-owner-"));
  let time = Date.parse(at);
  const now = () => time;
  const open = () => openEvidenceStore(root, "state.sqlite", false, now);
  let db = await open();
  db.owner.initialize();
  const seed = (key: string, value: unknown) => {
    const { owner } = db;
    const expectRevision = owner.get(ns, key)?.revision ?? 0;
    return owner.put(ns, key, value, actor, { expectRevision });
  };
  seed(subject, issue);
  const acquire = (id: string) =>
    db.owner.acquire(ns, subject, holder, 86_400_000, id);
  let lease = acquire("first"),
    lanes = [lane],
    locked = false;
  const unlock = () => {
    locked = false;
  };
  const files = {
    read() {
      expect(locked).toBe(true);
      return JSON.stringify(lanes);
    },
    lock(paths: string[]) {
      expect(paths).toEqual(["forge-lanes-registry.lock"]);
      expect(locked).toBe(false);
      locked = true;
      return { release: unlock };
    },
  };
  function client(requestId: string, leaseGeneration = lease.generation) {
    const ambient = { ...holder, project: { id: "fixture" }, leaseGeneration };
    const bound = bindContext(declaration, ambient);
    if (!bound.ok) throw new Error(bound.error.message);
    const { context } = bound,
      { owner } = db;
    const options = { owner, namespace: ns, write: true, requestId, context };
    return { ...createStateClient(options), now };
  }
  function call(
    changes: Data = {},
    state = client("call"),
    config?: Data,
    services: Data = { state, files },
  ) {
    const signal = new AbortController().signal;
    const input = {
      ...evidenceInput,
      generation: lease.generation,
      ...changes,
    };
    const deadline = Number.MAX_SAFE_INTEGER;
    const call = { input, services, config, signal, deadline };
    const saved = globals.fail;
    globals.fail = refuse;
    try {
      return ops["lane.evidence"]!(call);
    } finally {
      if (saved === undefined) delete globals.fail;
      else globals.fail = saved;
    }
  }
  return {
    call,
    client,
    seed,
    read: () => db.owner.get(ns, key),
    registry: (next: typeof lanes) => (lanes = next),
    registryLocked: () => locked,
    release: () => db.owner.release(ns, lease),
    reacquire: () => (lease = acquire("second")),
    advance: (ms: number) => (time += ms),
    snapshot: () => db.snapshot(),
    async reopen() {
      await db.close();
      db = await open();
    },
    async dispose() {
      await db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
