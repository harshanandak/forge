import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { projectTemp } from "../../support/project-temp.ts";
import { join } from "node:path";
import { createStateClient } from "../../../src/assembly/state-client.ts";
import { LocalState } from "../../../src/assembly/state.ts";
import { decisionItems, loadEntry, memoryState, ownerApproval } from "./lib.ts";

const timeout = 30_000;
const identity = { id: "fedcba9876543210", name: "alpha" };

async function fixture() {
  const root = mkdtempSync(join(projectTemp(), "move-writer-"));
  const stores: LocalState[] = [];
  async function open(name: string) {
    const store = new LocalState(join(root, name + ".sqlite"));
    stores.push(store);
    const client = createStateClient({
      owner: await store.open(true, undefined, false, 0),
      namespace: "forge/memory",
      context: {
        variant: "device",
        actor: { kind: "agent", id: "agent" },
        device: { id: "device" },
      },
      write: true,
      requestId: "move",
    });
    return { ...client };
  }
  const device = await open("device");
  const rival = await open("device");
  const project = await open("project");
  const reverse = await open("project");
  const levels = memoryState(undefined, {
    caller: "human",
    inProject: true,
    defaultScope: "alpha",
    project: () =>
      Promise.resolve({ identity, projectId: identity.id, state: project }),
  });
  const entry = loadEntry("memory");
  const call = async (op: string, input: object, state = device) =>
    await entry[op]!({ input, services: { state, levels } });
  const add = async (text: string, level = "device") =>
    (await call("memory.add", { text, scope: "alpha", level })) as {
      id: string;
    };
  return {
    device,
    rival,
    project,
    reverse,
    call,
    add,
    close: async () => {
      await Promise.all(stores.map((store) => store.close()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

for (const scope of [false, true])
  for (const action of ["add", "accept"]) {
    test(
      `memory.${action} cannot activate a replacer during a ${scope ? "group" : "single"} destination commit`,
      async () => {
        const { rival, project, call, add, close } = await fixture();
        try {
          if (scope) await add("probe");
          const { id } = await add("obsolete wren");
          if (scope) await add("another eligible note");
          const input = {
            text: "current wren",
            scope: "general",
            level: "device",
            replaces: [id],
          };
          let attempt: (() => unknown) | undefined;
          const pause = new Error("pause before commit");
          if (action === "add") {
            const write = rival.putMany.bind(rival);
            rival.putMany = (entries, options) => {
              attempt = () => write(entries, options);
              throw pause;
            };
            await expect(call("memory.add", input, rival)).rejects.toBe(pause);
          } else {
            const proposed = (await call("memory.add", {
              ...input,
              tags: ["rule"],
              approval: ownerApproval,
            })) as { id: string };
            const items = await decisionItems(call, [proposed.id]);
            const write = rival.put.bind(rival);
            rival.put = (key, value, options) => {
              attempt = () => write(key, value, options);
              throw pause;
            };
            await expect(
              call("memory.accept", { items, approval: ownerApproval }, rival),
            ).rejects.toBe(pause);
          }
          expect(attempt).toBeDefined();
          const put = project.putMany.bind(project);
          let blocked = false;
          project.putMany = (entries, options) => {
            if (entries.length === (scope ? 5 : 3)) {
              expect(attempt!).toThrow(/locked|busy|another forge process/i);
              blocked = true;
            }
            return put(entries, options);
          };
          expect(
            await call(
              "memory.move",
              scope
                ? { scope: "alpha", to: "project" }
                : { id, to: "project", expectRevision: 1 },
            ),
          ).toMatchObject({ status: "moved" });
          expect(blocked).toBe(true);
        } finally {
          await close();
        }
      },
      timeout,
    );
  }

test(
  "opposite moves release the first writer on contention and both finish",
  async () => {
    const { device, project, reverse, call, add, close } = await fixture();
    try {
      const fromDevice = await add("device wren");
      const fromProject = await add("project robin", "project");
      const hold = device.withWriter!.bind(device);
      const noWait = project.withoutBusyWait!.bind(project);
      let attempts = 0;
      project.withoutBusyWait = (body) => {
        attempts++;
        return noWait(body);
      };
      let contended = false;
      device.withWriter = (body) => {
        if (contended) return hold(body);
        contended = true;
        return reverse.withWriter!(() => hold(body));
      };
      const move = (id: string, to: string) =>
        call("memory.move", { id, to, expectRevision: 1 });
      const results = await Promise.all([
        move(fromDevice.id, "project"),
        move(fromProject.id, "device"),
      ]);
      expect(contended).toBe(true);
      expect(attempts).toBe(2);
      expect(results).toMatchObject([{ status: "moved" }, { status: "moved" }]);
    } finally {
      await close();
    }
  },
  timeout,
);
