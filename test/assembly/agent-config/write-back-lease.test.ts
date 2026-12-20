import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  settleClaims,
  stop,
  type LeaseReader,
} from "../../../src/assembly/agent-config/orientation.ts";

const id = "demo-1";

function fixture() {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "write-back-lease-")),
  );
  const project = (name: string) => {
    const dir = join(base, name);
    mkdirSync(join(dir, ".forge"), { recursive: true });
    writeFileSync(
      join(dir, ".forge", "config.yaml"),
      "schemaVersion: forge.config/1\n",
    );
    return dir;
  };
  const device = join(base, "device");
  mkdirSync(device);
  return {
    device,
    outer: project("a"),
    tool: project("b"),
    done: () => rmSync(base, { recursive: true, force: true }),
  };
}

function call(
  cwd: string,
  workdir: string,
  command: string,
  op: string,
  result: object,
) {
  return {
    session_id: "lease-dir",
    cwd,
    tool_name: "Bash",
    tool_input: { command, workdir },
    tool_response: { stdout: JSON.stringify({ ok: true, op, result }) },
  };
}

function blocked(device: string, cwd: string): boolean {
  return (
    (
      stop(cwd, device, { session_id: "lease-dir", cwd }) as {
        decision: string;
      }
    ).decision === "block"
  );
}

test("a delayed write-back in another project reads that project's lease and keeps its live claim pending", async () => {
  const f = fixture();
  try {
    const seen: string[] = [];
    const leases: LeaseReader = (project) => {
      seen.push(project);
      return Promise.resolve(project === f.tool ? 3 : undefined);
    };
    await settleClaims(
      f.outer,
      f.device,
      call(f.outer, f.tool, "forge-next issue claim " + id, "issue.claim", {
        id,
        generation: 3,
      }),
      leases,
    );
    await settleClaims(
      f.outer,
      f.device,
      call(
        f.outer,
        f.tool,
        "forge-next issue comment " + id + " --body Done",
        "issue.comment",
        { id },
      ),
      leases,
    );
    expect(seen).toEqual([f.tool]);
    expect(blocked(f.device, f.tool)).toBe(true);
  } finally {
    f.done();
  }
}, 5000);

test("a delayed write-back in the same project settles its claim once the lease is gone", async () => {
  const f = fixture();
  try {
    const seen: string[] = [];
    const leases: LeaseReader = (project) => {
      seen.push(project);
      return Promise.resolve(undefined);
    };
    await settleClaims(
      f.tool,
      f.device,
      call(f.tool, f.tool, "forge-next issue claim " + id, "issue.claim", {
        id,
        generation: 3,
      }),
      leases,
    );
    await settleClaims(
      f.tool,
      f.device,
      call(
        f.tool,
        f.tool,
        "forge-next issue comment " + id + " --body Done",
        "issue.comment",
        { id },
      ),
      leases,
    );
    expect(seen).toEqual([f.tool]);
    expect(blocked(f.device, f.tool)).toBe(false);
  } finally {
    f.done();
  }
}, 5000);

test("a failed lease lookup leaves the live claim pending", async () => {
  const f = fixture();
  try {
    const leases: LeaseReader = () => Promise.resolve(null);
    await settleClaims(
      f.tool,
      f.device,
      call(f.tool, f.tool, "forge-next issue claim " + id, "issue.claim", {
        id,
        generation: 3,
      }),
      leases,
    );
    await settleClaims(
      f.tool,
      f.device,
      call(
        f.tool,
        f.tool,
        "forge-next issue comment " + id + " --body Done",
        "issue.comment",
        { id },
      ),
      leases,
    );
    expect(blocked(f.device, f.tool)).toBe(true);
  } finally {
    f.done();
  }
}, 5000);

test("a claim recorded while the lease lookup is in flight stays pending", async () => {
  const f = fixture();
  try {
    const leases: LeaseReader = (project) =>
      settleClaims(
        project,
        f.device,
        call(project, project, "forge-next issue claim " + id, "issue.claim", {
          id,
          generation: 4,
        }),
        () => Promise.resolve(undefined),
      ).then(() => undefined);
    await settleClaims(
      f.tool,
      f.device,
      call(f.tool, f.tool, "forge-next issue claim " + id, "issue.claim", {
        id,
        generation: 3,
      }),
      () => Promise.resolve(undefined),
    );
    await settleClaims(
      f.tool,
      f.device,
      call(
        f.tool,
        f.tool,
        "forge-next issue comment " + id + " --body Done",
        "issue.comment",
        { id },
      ),
      leases,
    );
    const pending = stop(f.tool, f.device, {
      session_id: "lease-dir",
      cwd: f.tool,
    }) as { decision: string; message: string };
    expect(pending.decision).toBe("block");
    expect(pending.message).toContain("generation 4");
  } finally {
    f.done();
  }
}, 5000);
