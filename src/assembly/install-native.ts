export { stockInstallScript } from "../adapters/package-manager/install-script.ts";
export {
  isPackageLauncher,
  packageLauncherCandidates,
  patchPackageLauncher,
} from "../adapters/package-manager/windows-launcher.ts";
import { probeExecutable } from "../adapters/process/probe.ts";

export function nativeBinaryWorks(target: string, version: string): boolean {
  const run = probeExecutable(target, ["--version"], 5_000);
  return !run.failed && run.status === 0 && run.stdout.trim() === version;
}
