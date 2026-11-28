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
  env: string[];
};

export const startup = /^(node|bun)_options$/i;
export function envFaults(env: NodeJS.ProcessEnv | undefined): string[] {
  if (env === undefined) return ["inherited"];
  const keys = new Set([...Object.keys(process.env), ...Object.keys(env)]);
  return [...keys]
    .filter((key) =>
      startup.test(key) ? key in env : env[key] !== process.env[key],
    )
    .sort();
}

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
      env: envFaults(options.env),
    });
    return respond(request);
  };
  const guard = (deps: Partial<ProtectionDeps> = {}) =>
    createPathProtection({ platform: "win32", now, execute, ...deps });
  return { launches, guard };
}
