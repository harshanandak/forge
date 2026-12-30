import { requireWorkReads, type OrientPacket } from "../registration.ts";
import { buildProjectOrientPacket } from "./context-resources.ts";

export interface OrientClaim {
  readonly owner: string;
  readonly sessionId: string;
  readonly expiresAt: string;
}

export interface OrientItem {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly kind?: string;
  readonly labels: readonly string[];
  readonly dependsOn: readonly string[];
  readonly claim?: OrientClaim;
}

export interface OrientLink {
  readonly relation: string;
  readonly url: string;
}

export function projectOrientPacket(
  projectRoot: string,
  target: string,
  accepted: readonly string[],
): OrientPacket {
  return buildProjectOrientPacket(projectRoot, target, accepted);
}

function oneLine(value: string): string {
  return value.replace(/\r\n|\r|\n/g, " ");
}

function recordOf(
  value: unknown,
): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function stringsOf(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function orientItemFromShow(result: unknown): OrientItem | undefined {
  const item = recordOf(result);
  if (
    item === undefined ||
    typeof item.id !== "string" ||
    item.id === "" ||
    typeof item.title !== "string" ||
    typeof item.status !== "string" ||
    item.status === ""
  )
    return undefined;
  const lease = recordOf(item.lease);
  const holder = lease === undefined ? undefined : recordOf(lease.holder);
  const session = holder === undefined ? undefined : recordOf(holder.session);
  const actor = holder === undefined ? undefined : recordOf(holder.actor);
  const owner =
    session?.agent !== undefined && typeof session.agent === "string"
      ? session.agent
      : typeof actor?.id === "string"
        ? actor.id
        : undefined;
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    ...(typeof item.kind === "string" && item.kind !== ""
      ? { kind: item.kind }
      : {}),
    labels: stringsOf(item.labels),
    dependsOn: stringsOf(item.dependsOn),
    ...(owner !== undefined &&
    typeof session?.id === "string" &&
    typeof lease?.expiresAt === "string"
      ? {
          claim: {
            owner,
            sessionId: session.id,
            expiresAt: lease.expiresAt,
          },
        }
      : {}),
  };
}

export function orientLinksFromRecords(result: unknown): readonly OrientLink[] {
  const records = recordOf(result)?.records;
  if (!Array.isArray(records)) return [];
  const links: OrientLink[] = [];
  for (const row of records) {
    const value = recordOf(recordOf(row)?.value);
    if (
      value !== undefined &&
      typeof value.relation === "string" &&
      value.relation !== "" &&
      typeof value.url === "string" &&
      value.url !== ""
    )
      links.push({ relation: value.relation, url: value.url });
  }
  return links;
}

export function formatIssueOrientPack(
  item: OrientItem,
  links: readonly OrientLink[],
  packet: OrientPacket | undefined,
  recheck?: string,
): string {
  const lines: string[] = [
    `# ${oneLine(item.id)}: ${oneLine(item.title)}`,
    "",
    `- Status: ${oneLine(item.status)}`,
  ];
  if (item.kind !== undefined) lines.push(`- Kind: ${oneLine(item.kind)}`);
  lines.push(
    `- Labels: ${item.labels.length > 0 ? item.labels.map(oneLine).join(", ") : "none"}`,
    `- Depends on: ${item.dependsOn.length > 0 ? item.dependsOn.map(oneLine).join(", ") : "none"}`,
  );
  if (links.length > 0) {
    lines.push("- Links:");
    for (const link of links)
      lines.push(`  - ${oneLine(link.relation)}: ${oneLine(link.url)}`);
  }
  if (item.claim !== undefined)
    lines.push(
      `- Claim: ${oneLine(item.claim.owner)} (${oneLine(item.claim.sessionId)}), expires ${oneLine(item.claim.expiresAt)}`,
    );
  let pack = `${lines.join("\n")}\n`;
  if (packet !== undefined && packet.entries.length > 0)
    pack += `\n${requireWorkReads().context.formatOrientPacket(packet)}`;
  if (recheck !== undefined) pack += `\n${recheck}`;
  return pack;
}
