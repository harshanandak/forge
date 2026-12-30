import { expect, test } from "bun:test";
import { ForgeFailure } from "../../../src/contract/failure.ts";
import { failureOf, makeProject, starter } from "./lib/project.ts";

test("removing a template that supplied required commands keeps main's advice", () => {
  const project = makeProject({
    configSchema: (name) =>
      name === "check"
        ? {
            type: "object",
            required: ["commands"],
            properties: {
              commands: { type: "object" },
              timeoutMs: { type: "number" },
            },
          }
        : undefined,
  });
  try {
    project.installed.set("forge/required", {
      ...starter(),
      id: "forge/required",
      config: {
        schemaVersion: "forge.config/1",
        blocks: {
          check: {
            source: { builtin: "forge/check" },
            config: { commands: { test: "node --test" } },
          },
        },
      },
    });
    const imported = project.templates.importTemplate({
      template: "forge/required",
    });
    const edited = project.config.apply({
      patch: [{ op: "set", path: "check.timeoutMs", value: 1000 }],
      expectRevision: imported.revision,
    });
    const original = project.read();
    let failure: unknown;
    try {
      project.templates.remove({
        template: "forge/required",
        expectRevision: edited.revision,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ForgeFailure);
    if (!(failure instanceof ForgeFailure))
      throw new Error("expected a missing-value refusal");
    expect(failure.error.pointer).toBe("/blocks/check/config/commands");
    expect(failure.error.repair).toBe(
      "set /blocks/check/config/commands in the same edit",
    );
    expect(project.read()).toBe(original);
  } finally {
    project.cleanup();
  }
}, 30_000);

test("a detected script without a package manager explains how to finish importing", () => {
  const p = makeProject({
    detections: () => [
      {
        key: "/blocks/project/detected/node/scripts",
        value: { test: "node --test" },
        origin: {
          detector: "project.detect",
          file: "package.json",
          pointer: "/scripts",
        },
      },
    ],
    configSchema: (name) =>
      name === "check"
        ? {
            type: "object",
            properties: { commands: { type: "object" } },
            required: ["commands"],
          }
        : undefined,
  });
  try {
    const failure = failureOf(() =>
      p.templates.importTemplate({ template: "forge/starter" }),
    );
    expect(failure?.message).toContain("packageManager");
    expect(failure?.message).toContain("lockfile");
    expect(failure).toHaveProperty(
      "repair",
      expect.stringContaining(
        "forge template import forge/starter --expect-revision <revision>",
      ),
    );
    expect(p.read()).toBeUndefined();
  } finally {
    p.cleanup();
  }
}, 30_000);
