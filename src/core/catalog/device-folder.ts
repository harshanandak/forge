import type { BlockManifest } from "../../generated/types.ts";
import { refuse } from "../trust/index.ts";

export const DEVICE_FOLDER = "forge.device-folder@1.0.0";
export const DEVICE_FOLDER_EFFECT = "device-folder:read";

export function isDeviceFolder(name: string): boolean {
  return name.startsWith("forge.device-folder@");
}

export function requireDeviceFolderRules(manifest: BlockManifest): void {
  const requires = (manifest.requires ?? []).map((slot) => slot.interface);
  const service = requires.find(isDeviceFolder);
  if (service === undefined) return;
  const problems: string[] = [];
  for (const other of requires)
    if (!isDeviceFolder(other))
      problems.push(`it must require no other service, but requires ${other}`);
  for (const { interface: provided } of manifest.provides ?? [])
    problems.push(`it must provide no interface, but provides ${provided}`);
  for (const field of ["distribution", "enforces"] as const)
    if (manifest[field] !== undefined)
      problems.push(`it must not declare ${field}`);
  for (const [op, declared] of Object.entries(manifest.operations)) {
    if (declared.foregroundOnly !== true)
      problems.push(`${op} must set foregroundOnly: true`);
    if (declared.callers.some((caller) => caller !== "human"))
      problems.push(`${op} must set callers: ["human"]`);
    if (declared.context !== "device")
      problems.push(`${op} must use device context, not ${declared.context}`);
    if (declared.retryKey === true)
      problems.push(`${op} must not set retryKey`);
    for (const effect of declared.effects)
      if (effect !== DEVICE_FOLDER_EFFECT)
        problems.push(
          `${op} may only have the effect ${DEVICE_FOLDER_EFFECT}, not ${effect}`,
        );
  }
  if (problems.length > 0)
    refuse(
      "INPUT_INVALID",
      `Block ${manifest.id} cannot use ${service}: ${problems.join("; ")}.`,
    );
}
