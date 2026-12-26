import { createHash } from "node:crypto";
import { ForgeFailure } from "../../../src/contract/author.ts";
import type {
  Actor,
  StateEvent,
  StateRecord,
} from "../../../src/generated/types.ts";
import type { ExtendedStateClient } from "../../../src/ports/state.ts";
import type {
  ProjectStoreOptions,
  StoreLevels,
} from "../../../src/assembly/levels.ts";
import { loadEntry, memoryState } from "./lib.ts";

export const CHECKPOINT_REQUIRED =
  "CHECKPOINT_REQUIRED: load the checkpoint before requesting retired history";
export const PROJECT_ID = "0123456789abcdef";
export const day = (n: number) =>
  `2026-12-${String(n).padStart(2, "0")}T12:00:00.000Z`;

function makeStore(levels: Partial<StoreLevels> = {}) {
  let now = day(1);
  let actor: Actor = { kind: "agent", id: "agent-one" };
  let compacted = false;
  const events: StateEvent[] = [];
  const state: ExtendedStateClient &
    StoreLevels & {
      readonly counts: {
        put: number;
        putMany: number;
        history: number;
        events: number;
      };
    } = memoryState(undefined, levels);
  const stamp = (record: StateRecord) => {
    Object.assign(record, { updatedAt: now, updatedBy: actor });
    events.push({
      type: "forge/memory:record.updated@1",
      namespace: "forge/memory",
      key: record.key,
      revision: record.revision,
      at: now,
      actor,
      data: structuredClone(record.value),
    });
    return record;
  };
  const origPut = state.put.bind(state);
  const origPutMany = state.putMany.bind(state);
  state.put = (...args) => stamp(origPut(...args));
  state.putMany = (...args) => origPutMany(...args).map(stamp);
  const guard = () => {
    if (compacted)
      throw new ForgeFailure({
        code: "INPUT_INVALID",
        message: CHECKPOINT_REQUIRED,
        retry: "never",
      });
  };
  state.events = (key?: string) => {
    state.counts.events += 1;
    guard();
    return key === undefined
      ? [...events]
      : events.filter((event) => event.key === key);
  };
  state.history = (opts) => {
    state.counts.history += 1;
    guard();
    return events
      .filter(
        (event) =>
          event.key === opts.key && event.revision < (opts.before ?? Infinity),
      )
      .reverse()
      .slice(0, opts.limit);
  };
  return {
    state,
    setCompacted: (value: boolean) => {
      compacted = value;
    },
    setActor: (next: Actor) => {
      actor = next;
    },
    setTime: (iso: string) => {
      now = iso;
    },
  };
}

export function setupHistory(
  options: {
    readonly defaultScope?: string;
    readonly withProject?: boolean;
  } = {},
) {
  let clock = day(1);
  const scope = options.defaultScope ?? "alpha";
  const project = options.withProject
    ? makeStore({ defaultScope: scope, inProject: true })
    : undefined;
  const levels: Partial<StoreLevels> = options.withProject
    ? {
        inProject: true,
        defaultScope: scope,
        project: (_opts?: ProjectStoreOptions) =>
          Promise.resolve({
            identity: { id: PROJECT_ID, name: "alpha" },
            projectId: PROJECT_ID,
            state: project!.state,
          }),
      }
    : { inProject: false, defaultScope: scope };
  const device = makeStore(levels);
  const setTime = (iso: string) => {
    clock = iso;
    device.setTime(iso);
    project?.setTime(iso);
  };
  const setActor = (actor: Actor) => {
    device.setActor(actor);
    project?.setActor(actor);
  };
  const setCompacted = (value: boolean) => {
    device.setCompacted(value);
    project?.setCompacted(value);
  };
  const entry = loadEntry("memory", undefined, {
    Date: class extends Date {
      constructor() {
        super(clock);
      }
    },
  });
  const services = {
    crypto: {
      sha256: (text: string) => createHash("sha256").update(text).digest("hex"),
    },
    state: device.state,
    levels: device.state,
  };
  const call = async (op: string, input: unknown = {}, config = {}) =>
    (await entry[op]!({ input, config, services })) as Record<string, unknown>;
  const writes = () =>
    device.state.counts.put +
    device.state.counts.putMany +
    (project ? project.state.counts.put + project.state.counts.putMany : 0);
  return { device, project, call, setTime, setActor, setCompacted, writes };
}
