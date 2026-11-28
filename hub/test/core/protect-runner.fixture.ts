import {
  createPathProtection,
  type ProtectionDeps,
} from "../../src/core/protect.ts";

export type Result = ReturnType<ProtectionDeps["execute"]>;
export type Request = {
  path: string;
  kind: string;
  operation: string;
  end: number;
};
export type Launch = Request & {
  file: string;
  args: string[];
  shell: boolean;
  windowsHide: boolean;
  maxBuffer: number;
  timeout: number;
};

export const ok = (stdout: string): Result => ({
  status: 0,
  stdout,
  stderr: "",
});
export const refused: Result = { status: 1, stdout: "", stderr: "" };
export const fail = (): never => {
  throw new Error("injected");
};

export function recorder(
  respond: (request: Request) => Result,
  now = () => 100,
) {
  const launches: Launch[] = [];
  const execute: ProtectionDeps["execute"] = (file, args, options) => {
    const input = typeof options.input === "string" ? options.input : "";
    const request = JSON.parse(
      Buffer.from(input, "base64").toString("utf8"),
    ) as Request;
    launches.push({
      file: file === process.execPath ? "runtime" : file,
      args: [...args],
      shell: options.shell === true,
      windowsHide: options.windowsHide === true,
      maxBuffer: options.maxBuffer ?? 0,
      ...request,
      timeout: options.timeout ?? 0,
    });
    return respond(request);
  };
  const guard = (deps: Partial<ProtectionDeps> = {}) =>
    createPathProtection({ platform: "win32", now, execute, ...deps });
  return { launches, guard };
}
