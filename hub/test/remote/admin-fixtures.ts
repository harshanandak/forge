import { mock, spyOn } from "bun:test";
import { ok } from "node:assert/strict";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { hasSecretPattern } from "../../src/contract/errors.ts";
import { adminWith } from "../../src/remote/admin.ts";
import { fakeHostCore } from "../core/base-fakes.ts";
import { configFixture } from "../core/config-fixture.ts";

export const create = (kind: string, path: string, person = "per_a") => [
  kind,
  "create",
  "--person=" + person,
  "--label=fixture",
  "--output=" + path,
];
export const output = (status: number, stdout = "", stderr = "") => ({
  status,
  stdout,
  stderr,
});

export async function adminFixture(temp: string) {
  const root = await realpath(temp);
  const config = { ...configFixture(), hooks: { enabled: true } };
  const unused = (): never => {
    throw new Error("Unexpected fixture call");
  };
  let file: FileHandle | undefined;
  const sizes: number[] = [];
  const registeredFds: (number | undefined)[] = [];
  const register = mock(() => {
    registeredFds.push(file?.fd);
    return undefined;
  });
  const core = {
    ...fakeHostCore({ hookMode: unused, hookSession: unused }),
    createToken: register,
    createHostKey: register,
  };
  const state = { private: true, fileAllowed: true, failWrite: false };
  const deps = {
    config,
    core,
    readStdin: unused,
    protectPath: mock(() => state.private),
  };
  const paths = {
    protectDirectoryChain: () => true,
    createPrivateDirectory: async () => false,
    async createPrivateFile(path: string) {
      if (!state.fileAllowed) return null;
      file = await open(path, "wx", 0o600);
      sizes.push((await file.stat()).size);
      if (state.failWrite)
        file.writeFile = async () => {
          throw new Error("Write failed");
        };
      return file;
    },
  };
  async function run(args: string[]) {
    const output = { stdout: "", stderr: "" };
    const spies = (["stdout", "stderr"] as const).map((stream) =>
      spyOn(process[stream], "write").mockImplementation((chunk) => {
        output[stream] += String(chunk);
        return true;
      }),
    );
    try {
      const status = await adminWith(args, deps, paths);
      ok(
        !hasSecretPattern(output.stdout + output.stderr),
        "Unexpected credential output",
      );
      return { status, ...output };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }
  return {
    config,
    core,
    deps,
    register,
    registeredFds,
    sizes,
    state,
    run,
    path: (name: string) => join(root, name),
  };
}
