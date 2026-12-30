import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeMeshNodeConfig } from "../../../src/assembly/mesh-config.ts";
import { PROJECT_ID_PATTERN } from "../../../src/assembly/project-manifest.ts";
import { runBlockPackage } from "../../../tools/check-block-package.ts";
import { packedConsumer } from "../packed-consumer.ts";

const root = resolve(import.meta.dirname, "../../..");
const forgeBin = (): string =>
  join(packedConsumer(), "node_modules/@southbrick/forge/dist/bin/forge.js");

test("the packed example block installs and runs, and a changed file needs a new admission", () => {
  let ran = false;
  runBlockPackage(join(root, "examples/hello-block"), forgeBin(), (block) => {
    ran = true;
    expect(block.result).toEqual({ message: "Hello, World!" });
    appendFileSync(join(block.installed, "index.cjs"), "\n");
    const checked = block.forge("block", "check", "@example/hello-block");
    const { digest } = checked.result as { digest: string };
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digest).not.toBe(block.digest);
    const refused = block.forge("hello", "say", "--name", "World");
    expect(refused.error?.code).toBe("ADMISSION_REQUIRED");
  });
  expect(ran).toBe(true);
}, 90_000);

test("a block that needs the project id gets one in the test project", () => {
  const block = mkdtempSync(join(tmpdir(), "forge-block-identity-"));
  try {
    cpSync(join(root, "examples/hello-block"), block, { recursive: true });
    const path = join(block, "forge.block.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as {
      requires?: object[];
      operations: { "hello.say": { context: string; effects: string[] } };
    };
    manifest.requires = [{ slot: "state", interface: "forge.project-state@1" }];
    Object.assign(manifest.operations["hello.say"], {
      context: "project",
      effects: ["hello:write"],
    });
    writeFileSync(path, JSON.stringify(manifest));
    writeFileSync(
      join(block, "index.cjs"),
      'module.exports = { "hello.say": async ({ services }) => ({ message: (await services.state.project()).projectId }) };',
    );
    let result: unknown;
    runBlockPackage(block, forgeBin(), (installed) => {
      result = installed.result;
    });
    expect(result).toEqual({
      message: expect.stringMatching(PROJECT_ID_PATTERN) as string,
    });
  } finally {
    rmSync(block, { recursive: true, force: true });
  }
}, 90_000);

function setupRouting(project: string, env: NodeJS.ProcessEnv, digest: string) {
  const target = { provider: "codex", model: "alpha" };
  mkdirSync(join(project, "routing"));
  writeFileSync(
    join(project, "agent-config.yaml"),
    JSON.stringify({
      schemaVersion: "forge.agent-config/1",
      profile: {
        name: "personal",
        dataRule: "zdr",
        deniedProviders: ["opencode"],
        harnesses: ["claude"],
        routing: "routing/policy.json",
        routingScope: {
          user: "owner",
          project: "project",
          zoneOrOrg: "personal",
          placements: { first: { ...target, zoneOrOrg: "personal" } },
        },
      },
    }),
  );
  writeFileSync(
    join(project, "routing/policy.json"),
    JSON.stringify({
      schemaVersion: "forge.routing-policy/2",
      providers: {},
      roles: { build: { target: "first" } },
      targets: { first: target },
    }),
  );
  execFileSync(
    Bun.which("node")!,
    [
      join(root, "test/assembly/agent-config/router-driver.mjs"),
      forgeBin(),
      digest,
    ],
    { cwd: project, env, timeout: 30000, windowsHide: true },
  );
}

const blocks = join(root, "blocks");
for (const name of existsSync(blocks) ? readdirSync(blocks) : [])
  test(`the packed ${name} block installs and runs`, () => {
    runBlockPackage(
      join(blocks, name),
      forgeBin(),
      undefined,
      name === "routing" ? setupRouting : undefined,
    );
  }, 90_000);

test("the packed artifacts block keeps, offers and withdraws a file, and explains each refusal", () => {
  runBlockPackage(join(blocks, "artifacts"), forgeBin(), (block) => {
    const project = resolve(block.installed, "../../..");
    execFileSync("git", ["init", "-q", project]);
    const publicKeyPem = generateKeyPairSync("ed25519").publicKey.export({
      format: "pem",
      type: "spki",
    });
    writeMeshNodeConfig(resolve(project, "../device"), {
      v: 1,
      peers: [{ nodeId: "laptop", role: "worker", publicKeyPem }],
    });
    const artifact = (name: string, input: object = {}) =>
      block.forge("artifact", name, "--input", JSON.stringify(input));
    writeFileSync(join(project, "a.txt"), "plain words");
    const put = artifact("put", { path: "a.txt" });
    expect(put.error).toBeUndefined();
    const { id, digest } = (
      put.result as { artifact: { id: string; digest: string } }
    ).artifact;
    expect(artifact("get", { id, output: "copy.txt" }).ok).toBe(true);
    expect(readFileSync(join(project, "copy.txt"), "utf8")).toBe("plain words");
    const offer = (to: string) =>
      artifact("offer", { id, to: [to], from: "desktop" });
    expect(offer("tablet").error?.message).toContain(
      'does not know a device named "tablet"',
    );
    expect(offer("laptop").ok).toBe(true);
    expect(artifact("offers").result).toMatchObject({
      offers: [{ id, devices: ["laptop"] }],
    });
    expect(artifact("withdraw", { id }).result).toEqual({
      id,
      withdrawn: true,
    });
    expect(artifact("offers").result).toEqual({ offers: [] });
    expect(artifact("delete", { id }).ok).toBe(true);
    expect(
      artifact("fetch", { digest, device: "laptop", name: "b.txt" }).error
        ?.message,
    ).toBe("This device trusts no other device yet.");
    writeFileSync(join(project, "big.bin"), Buffer.alloc(16_777_217));
    expect(artifact("put", { path: "big.bin" }).error?.message).toBe(
      "An artifact can be at most 16 MiB",
    );
    expect(artifact("list").result).toEqual({ artifacts: [], total: 0 });
  });
}, 90_000);
