import { mock, spyOn } from "bun:test";
import { ok } from "node:assert/strict";
import { open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { hasSecretPattern } from "../../src/contract/errors.ts";
import { adminWith } from "../../src/remote/admin.ts";
import { mainFixture } from "../main/main-fixture.ts";

export const create = (kind: string, path: string, person = "per_a") => [
  kind,
  "create",
  "--person=" + person,
  "--label=fixture",
  "--output=" + path,
];
export function output(status: number, stdout = "", stderr = "") {
  return { status, stdout, stderr };
}

export const refusal = (reason: string) => output(1, "", reason + "\n");

export async function adminFixture(temp: string) {
  const root = await realpath(temp);
  const { config: defaults, core } = mainFixture();
  const config = { ...defaults };
  const state = { failAt: "" };
  let file: FileHandle | undefined;
  const sizes: number[] = [];
  const registeredFds: (number | undefined)[] = [];
  const register = mock(() => {
    registeredFds.push(file?.fd);
    if (state.failAt === "register") throw new Error("Registration failed");
    return undefined;
  });
  core.createToken = core.createHostKey = register;
  const protectPath = mock(() => state.failAt !== "parent");
  const readStdin = () => Promise.resolve("");
  const deps = { config, core, protectPath, readStdin };
  const afterClose = mock(() => Promise.resolve());
  const removeFile = mock(unlink);
  const paths = {
    removeFile,
    protectDirectoryChain: () => true,
    createPrivateDirectory: () => Promise.resolve(false),
    async createPrivateFile(path: string) {
      if (state.failAt === "file") return null;
      file = await open(path, "wx", 0o600);
      sizes.push((await file.stat()).size);
      const close = file.close.bind(file);
      file.close = () => close().then(afterClose);
      if (state.failAt === "write")
        file.writeFile = () => Promise.reject(new Error("Write failed"));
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
    afterClose,
    config,
    core,
    protectPath,
    removeFile,
    register,
    registeredFds,
    sizes,
    state,
    run,
    path: (name: string) => join(root, name),
  };
}
