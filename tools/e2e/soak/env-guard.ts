import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface IsolatedEnvOptions {
  readonly baseDir: string;
  readonly deviceDirName?: string;
  readonly homeDirName?: string;
  readonly userProfileDirName?: string;
  readonly xdgConfigDirName?: string;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly extra?: Readonly<Record<string, string>>;
}

function inside(parent: string, target: string): boolean {
  const delta = relative(parent, target);
  return (
    delta === "" ||
    (delta !== ".." &&
      !delta.startsWith(`..${sep}`) &&
      !isAbsolute(delta))
  );
}

function realOrResolved(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function assertSafeRoot(root: string, label: string): string {
  if (!root || root.trim() === "")
    throw new Error(`Refusing to start Forge: ${label} is missing or empty`);
  const abs = realOrResolved(root);
  const sysTmp = realOrResolved(tmpdir());
  if (inside(sysTmp, abs))
    throw new Error(
      `Refusing to start Forge: ${label} must not be inside system temp directory`,
    );
  const cwd = realOrResolved(process.cwd());
  if (inside(cwd, abs))
    throw new Error(
      `Refusing to start Forge: ${label} must not be inside the current repository/worktree`,
    );
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (home) {
    const realForge = realOrResolved(resolve(home, ".forge"));
    if (inside(realForge, abs))
      throw new Error(
        `Refusing to start Forge: ${label} must not point to the real device store`,
      );
  }
  return abs;
}

export function assertSafeDeviceEnv(
  env: Readonly<Record<string, string | undefined>>,
): void {
  const required = [
    "FORGE_DEVICE_ROOT",
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
  ] as const;
  for (const key of required) {
    const value = env[key];
    if (!value || value.trim() === "")
      throw new Error(`Refusing to spawn Forge process without ${key}`);
    assertSafeRoot(value, key);
  }
}

export function buildIsolatedEnv(
  options: IsolatedEnvOptions,
): Record<string, string> {
  const base = assertSafeRoot(options.baseDir, "baseDir");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const deviceRoot = resolve(base, options.deviceDirName ?? "device");
  const home = resolve(base, options.homeDirName ?? "home");
  const userProfile = resolve(
    base,
    options.userProfileDirName ?? "userprofile",
  );
  const xdg = resolve(base, options.xdgConfigDirName ?? "xdg-config");
  for (const dir of [home, userProfile, xdg])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeRoot(deviceRoot, "FORGE_DEVICE_ROOT");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    FORGE_DEVICE_ROOT: deviceRoot,
    HOME: home,
    USERPROFILE: userProfile,
    XDG_CONFIG_HOME: xdg,
    FORGE_DEVICE_ID: options.deviceId,
    FORGE_SESSION: options.sessionId,
    FORGE_DAEMON: "0",
    FORGE_CLOUD_REPLY_REFRESH_DISABLE: "1",
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  if (process.env.PATHEXT) env.PATHEXT = process.env.PATHEXT;
  if (process.env.TEMP) env.TEMP = process.env.TEMP;
  if (process.env.TMP) env.TMP = process.env.TMP;
  if (options.extra) Object.assign(env, options.extra);
  assertSafeDeviceEnv(env);
  return env;
}

export function assertStoreFileExists(deviceRoot: string): string {
  const recordsPath = resolve(deviceRoot, "records.sqlite");
  if (!existsSync(recordsPath))
    throw new Error(`Expected isolated records.sqlite at ${recordsPath}`);
  return recordsPath;
}
