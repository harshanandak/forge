import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { quoteDisplayText } from "../contract/display-text.ts";
import { refuse } from "../core/trust/index.ts";
import { tailAddress } from "./mesh-tailscale.ts";

export function listenAddresses(
  on: string[],
  address: string | undefined,
  tail: () => Promise<string | undefined>,
  interfaces: () => Record<
    string,
    { address: string; internal: boolean }[] | undefined
  > = networkInterfaces,
): () => Promise<string[]> {
  let selected: string | undefined;
  let first = true;
  return async () => {
    const result: string[] = [];
    if (on.includes("lan")) {
      const candidates = Object.entries(interfaces()).flatMap(
        ([name, entries]) =>
          (entries ?? [])
            .filter(
              (e) =>
                !e.internal &&
                isIPv4(e.address) &&
                /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(e.address),
            )
            .map((e) => ({ name, ip: e.address })),
      );
      if (first) {
        if (!address && candidates.length > 1)
          refuse(
            "INPUT_INVALID",
            `Choose --address <ip>: ${candidates.map((c) => quoteDisplayText(c.name) + " " + c.ip).join(", ")}`,
          );
        selected = candidates.find(
          (c) => address === undefined || address === c.ip,
        )?.ip;
        if (!selected)
          refuse(
            "INPUT_INVALID",
            "Choose a private IPv4 address on this device with --address.",
          );
      }
      if (selected && candidates.some((c) => c.ip === selected))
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
