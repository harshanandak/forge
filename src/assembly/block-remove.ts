import {
  localForgeCommand,
  uninstallCommand,
} from "../adapters/node-runtime/catalog.ts";
import type { CapturedBlock } from "../core/catalog/index.ts";
import type { BlockSource } from "../generated/types.ts";
import { isPackageName } from "./capture.ts";

export function keptAfterRemoval(
  source: BlockSource,
  capture: (source: BlockSource) => CapturedBlock,
): { what: string; command?: string }[] {
  let block: CapturedBlock | undefined;
  try {
    block = capture(source);
  } catch {
    block = undefined;
  }
  const forge = (verb: string, value: string) =>
    `${localForgeCommand(["block", verb])} ${value}`;
  return [
    "package" in source
      ? {
          what: `The installed package ${source.package}`,
          ...(isPackageName(source.package)
            ? { command: uninstallCommand(source.package) }
            : {}),
        }
      : { what: "The block's folder. Delete it yourself if you want it gone." },
    {
      what: "Admission and effect grants on this device",
      command: forge("revoke", block?.digest ?? "<digest>"),
    },
    {
      what: "Storage approval on this device, if the block had one",
      command: forge("withdraw", block?.manifest.id ?? "<block id>"),
    },
    { what: "Records the block saved. No command deletes them." },
  ];
}
