import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { quoteDisplayText } from "../contract/display-text.ts";
import { refuse } from "../core/trust/index.ts";
import { tailAddress } from "./mesh-tailscale.ts";

import { privateLanIPv4 } from "./mesh-lan.ts";
type Interfaces = Record<
  string,
  { address: string; internal: boolean }[] | undefined
>;
function lanCandidates(current: Interfaces) {
  return Object.entries(current).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter((e) => !e.internal && privateLanIPv4(e.address))
      .map((e) => ({ name, ip: e.address })),
  );
}
export function selectLanAddress(
  address: string | undefined,
  current: Interfaces = networkInterfaces(),
): string {
  const candidates = lanCandidates(current);
  if (!address && candidates.length > 1)
    refuse(
      "INPUT_INVALID",
      `Choose --address <ip>: ${candidates.map((c) => quoteDisplayText(c.name) + " " + c.ip).join(", ")}`,
    );
  const selected = candidates.find(
    (c) => address === undefined || address === c.ip,
  )?.ip;
  if (!selected)
    refuse(
      "INPUT_INVALID",
      "Choose a private IPv4 address on this device with --address.",
    );

  return selected;
}
export function listenAddresses(
  on: string[],
  address: string | undefined,
  tail: () => Promise<string | undefined>,
  interfaces: () => Interfaces = networkInterfaces,
): () => Promise<string[]> {
  let selected: string | undefined;
  let first = true;
  return async () => {
    const result: string[] = [];
    if (on.includes("lan")) {
      const current = interfaces();
      if (first) selected = selectLanAddress(address, current);
      if (selected && lanCandidates(current).some((c) => c.ip === selected))
        result.push(selected);
    }
    if (on.includes("tailscale")) {
      const self = await tail().catch(() => undefined);
      const ip =
        self &&
        isIPv4(self) &&
        tailAddress(self) &&
        Object.entries(interfaces()).some(
          ([name, entries]) =>
            /^(?:tailscale[0-9]*|utun[0-9]+)$/i.test(name) &&
            entries?.some((entry) => !entry.internal && entry.address === self),
        )
          ? self
          : undefined;
      if (first && !ip)
        refuse(
          "UNAVAILABLE",
          "No local Tailscale interface has the reported IPv4 address. Start Tailscale, sign in and try again.",
        );
      if (ip && (address === undefined || on.includes("lan") || address === ip))
        result.push(ip);
    }
    if (first && address !== undefined && !result.includes(address))
      refuse(
        "INPUT_INVALID",
        "Choose an address on the requested network of this device.",
      );
    first = false;
    return result;
  };
}
