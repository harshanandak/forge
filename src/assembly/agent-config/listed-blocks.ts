import { localForgeCommand } from "../../adapters/node-runtime/catalog.ts";
import type { ListedBlock } from "../../blocks/agent-config/index.ts";
import type { ApplyNotice } from "../../blocks/agent-config/plan.ts";
import { quoteDisplayText } from "../../contract/display-text.ts";
import {
  approvalCommands,
  deviceApproval,
  type ReadTrust,
} from "../block-reconcile.ts";

export type OpenBlockTrust = () => Promise<ReadTrust>;

export async function listedBlocks(
  blocks: readonly ListedBlock[],
  openBlockTrust: OpenBlockTrust | undefined,
): Promise<{ states: object[]; notices: ApplyNotice[] }> {
  if (blocks.length === 0) return { states: [], notices: [] };
  const readTrust = (await openBlockTrust?.()) ?? (() => undefined);
  const steps: string[] = [];
  const states = blocks.map(({ effects, ...block }) => {
    const { id, package: name, version, digest } = block;
    const approval = deviceApproval(readTrust, digest, effects);
    const { admitted, missingEffects } = approval;
    if (admitted && missingEffects.length === 0)
      return {
        ...block,
        state: approval.deviceOnly ? "device_approved" : "approved",
        missingEffects,
      };
    const commands = approvalCommands(digest, admitted, missingEffects);
    if (!admitted) commands.unshift(localForgeCommand(["block", "add", name]));
    const source = quoteDisplayText(`${name}@${version}`);
    steps.push(
      `${quoteDisplayText(id)} from ${source}: \`${commands.join("`, `")}\``,
    );
    const state = admitted ? "grants_required" : "admission_required";
    return {
      ...block,
      state,
      missingEffects,
      ...(approval.routingRequired && { next: commands }),
    };
  });
  if (steps.length === 0) return { states, notices: [] };
  const instruction = `Install these packages yourself, then run their commands in the project that uses them. ${steps.join("; ")}. Forge does not install or approve listed blocks.`;
  const notice = {
    code: "MANUAL_STEP",
    harness: "all",
    flag: "blocks",
  } as const;
  return { states, notices: [{ ...notice, instruction }] };
}
