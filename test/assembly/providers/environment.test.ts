import { expect, test } from "bun:test";
import { createAssemblyProviders } from "../../../src/assembly/providers.ts";

test("environment.select returns matched variables under the requested name with host case rules", () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  const scope = {
    op: "sample.env",
    effects: ["environment:read"],
    signal: new AbortController().signal,
    deadline: Date.now() + 10_000,
    processContainment: "supervised" as const,
  };
  const env = {
    Forge_Models_Mjs: "C:/catalog.mjs",
    SystemRoot: "C:\\Windows",
  };
  try {
    Object.defineProperty(process, "platform", {
      ...original,
      value: "win32",
    });
    const windows = createAssemblyProviders("/project", { env }).environment(
      scope,
    );
    expect(windows.select(["FORGE_MODELS_MJS"])).toEqual({
      FORGE_MODELS_MJS: "C:/catalog.mjs",
    });
    expect(windows.select(["SYSTEMROOT", "SystemRoot"])).toEqual({
      SYSTEMROOT: "C:\\Windows",
    });
    Object.defineProperty(process, "platform", {
      ...original,
      value: "linux",
    });
    const posix = createAssemblyProviders("/project", { env }).environment(
      scope,
    );
    expect(posix.select(["FORGE_MODELS_MJS"])).toEqual({});
    expect(posix.select(["FORGE_MODELS_MJS", "Forge_Models_Mjs"])).toEqual({
      Forge_Models_Mjs: "C:/catalog.mjs",
    });
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}, 5000);
