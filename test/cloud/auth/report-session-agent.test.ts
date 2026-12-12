import { expect, test } from "bun:test";
import { sha256 } from "../../../cloud/src/tokens.ts";
import { watchAgentAudit } from "./agent-audit.fixture.ts";
import {
  active,
  begin,
  callback,
  Jar,
  noStore,
  reportFixture,
} from "./report-fixture.ts";

test("report sign-in refuses a verified agent session", async () => {
  const agent = "agt_report_test";
  const task = "task_report_test";
  const f = reportFixture({ agt: { id: agent, tsk: task } });
  const jar = new Jar();
  const url = await begin(f, jar);
  const audit = watchAgentAudit();
  try {
    const reply = await f.send(callback(url.searchParams.get("state")!), jar);
    expect(reply.status).toBe(403);
    noStore(reply);
    expect(jar.has(active)).toBe(false);
    expect(f.trace.exchanges).toHaveLength(1);
    expect(f.trace.durable).toHaveLength(1);
    expect(
      [...f.objects.keys()].some((key) =>
        key.startsWith("forge-report-session:v1:"),
      ),
    ).toBe(false);
    const rows = audit.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "web",
      action: "report-login",
      decision: "denied",
      agentHash: await sha256(agent),
      taskHash: await sha256(task),
    });
    expect(JSON.stringify(rows[0])).not.toContain(agent);
    expect(JSON.stringify(rows[0])).not.toContain(task);
  } finally {
    audit.restore();
  }
}, 15_000);
