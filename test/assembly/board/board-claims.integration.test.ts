import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ClaimedTask } from "board-claims";

type Request = {
  op:
    "create" | "claim" | "inspect" | "renew" | "complete" | "fail" | "release";
  id: string;
  lease?: number;
};
type Reply =
  | { code: string; status: number; issued: false }
  | {
      id: string;
      state: string;
      actor?: string;
      until: string;
      epoch: number;
      issued: boolean;
    };

function success(reply: Reply) {
  if ("code" in reply)
    throw new Error("Board refused: " + reply.status + " " + reply.code);
  return reply;
}

async function serve(dir: string, profile: string) {
  const { board, BoardError } = await import("board-claims");
  const { local } = await import("board-claims/backend-local");
  const backend = local({ dir });
  const client = board({ backend }).as(profile);
  const held = new Map<string, ClaimedTask>();
  async function act({ op, id, lease = 300 }: Request) {
    if (op === "create") return (await client.tasks.create("claims", id)).task;
    if (op === "inspect") return (await client.thread(id)).message;
    if (op === "claim") {
      const claim = await client.tasks.claim(id, { lease });
      held.set(id, claim);
      return claim.task;
    }
    const claim = held.get(id);
    if (!claim) throw new Error("Missing local claim");
    if (op === "renew") return (await claim.renew()).task;
    if (op === "fail") return claim.fail("late failure");
    return claim[op]();
  }
  try {
    for await (const line of createInterface(process.stdin)) {
      const request = JSON.parse(line) as Request;
      try {
        const message = await act(request);
        const task = message.task;
        if (!task) throw new Error("Missing task");
        const issued =
          request.op === "claim" && Boolean(held.get(message.id)?.token);
        console.log(
          JSON.stringify({
            id: message.id,
            state: task.state,
            actor: task.claim?.actor,
            until: task.claim?.until,
            epoch: task.epoch,
            issued,
          }),
        );
      } catch (error) {
        if (!(error instanceof BoardError)) throw error;
        console.log(
          JSON.stringify({
            code: error.code,
            status: error.status,
            issued: false,
          }),
        );
      }
    }
  } finally {
    await backend.close();
  }
}

function agent(dir: string, profile: string) {
  const child = spawn("node", [fileURLToPath(import.meta.url), dir, profile], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dir,
      USERPROFILE: dir,
      FORGE_HOME: dir,
      VERCEL_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
    },
  });
  const closed = once(child, "close");
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  return {
    async send(request: Request): Promise<Reply> {
      child.stdin.write(JSON.stringify(request) + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("Board agent exited before replying");
      return JSON.parse(line.value) as Reply;
    },
    async stop(kill = false) {
      if (kill) child.kill("SIGKILL");
      else child.stdin.end();
      return (await closed)[0] as number | null;
    },
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await closed;
    },
  };
}

if (!process.versions.bun) {
  const [dir, profile] = process.argv.slice(2);
  if (!dir || !profile) throw new Error("Expected a board folder and profile");
  await serve(dir, profile);
} else {
  const { expect, test } = await import("bun:test");
  test("local Board fences competing agents through expiry, process death and restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-claims-"));
    const agents: ReturnType<typeof agent>[] = [];
    function open(profile: string) {
      const worker = agent(dir, profile);
      agents.push(worker);
      return worker;
    }
    const first = open("first");
    const second = open("second");
    async function ready(text: string) {
      const task = success(await first.send({ op: "create", id: text }));
      expect(task.state).toBe("ready");
      return task.id;
    }
    const refused = {
      status: 409,
      code: "task_claimed",
      issued: false,
    } as const;
    async function race(id: string) {
      const results = await Promise.all(
        [first, second].map((worker) => worker.send({ op: "claim", id })),
      );
      const winners = results.filter((reply) => reply.issued);
      expect(winners).toHaveLength(1);
      expect(results.filter((reply) => !reply.issued)).toEqual([refused]);
      const winner = success(winners[0]!);
      expect(winner).toMatchObject({
        id,
        state: "claimed",
        actor:
          results[0] === winner ? "board:client:first" : "board:client:second",
      });
      return winner;
    }
    try {
      const expiring = await ready("expiry");
      expect(
        success(await second.send({ op: "inspect", id: expiring })).state,
      ).toBe("ready");
      for (let i = 0; i < 25; i++) await race(await ready("race-" + i));
      const abandoned = await ready("abandoned");
      const holder = open("holder");
      const old = success(
        await first.send({ op: "claim", id: expiring, lease: 30 }),
      );
      const dead = success(
        await holder.send({ op: "claim", id: abandoned, lease: 30 }),
      );
      expect(old.issued).toBe(true);
      expect(dead.issued).toBe(true);
      await holder.stop(true);
      for (const worker of [first, second]) {
        expect(await worker.send({ op: "claim", id: abandoned })).toEqual(
          refused,
        );
      }
      expect(Date.now()).toBeLessThan(Date.parse(dead.until));
      const deadline = Math.max(Date.parse(old.until), Date.parse(dead.until));
      while (Date.now() < deadline) await delay(deadline - Date.now());
      const expectClaimLost = async () => {
        for (const op of ["renew", "complete", "fail", "release"] as const) {
          expect(await first.send({ op, id: expiring })).toEqual({
            status: 409,
            code: "claim_lost",
            issued: false,
          });
        }
      };
      await expectClaimLost();
      const next = success(await second.send({ op: "claim", id: expiring }));
      expect(next.issued).toBe(true);
      expect(next.epoch).toBeGreaterThan(old.epoch);
      await expectClaimLost();
      const survivor = await race(abandoned);
      expect(survivor.epoch).toBeGreaterThan(dead.epoch);
      expect(await Promise.all([first.stop(), second.stop()])).toEqual([0, 0]);
      const reopened = open("observer");
      for (const claim of [next, survivor]) {
        expect(await reopened.send({ op: "inspect", id: claim.id })).toEqual({
          ...claim,
          issued: false,
        });
        expect(await reopened.send({ op: "claim", id: claim.id })).toEqual(
          refused,
        );
      }
      expect(await reopened.stop()).toBe(0);
    } finally {
      await Promise.all(agents.map((worker) => worker.cleanup()));
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90000);
}
