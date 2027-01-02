import type { Overview } from "./mesh-overview.ts";
import type { LeaseHolder } from "../generated/types.ts";
import type { SurfaceCatalog } from "../surface/catalog.ts";
type Edge = { id?: string; holder?: LeaseHolder };
type Row = Edge & {
  title: string;
  leaseState: string;
  expiresAt: string;
  blockers: Edge[];
  blockersTotal?: number;
  dependents: unknown[];
  dependentsTotal?: number;
  notReadyBecause: (Edge & { code: string; expiresAt?: string })[];
};

const who = ({ holder: h }: Edge) =>
  h ? `${h.session.id}/${h.session.agent ?? h.actor.id}` : "-";
const edge = (e: Edge) => (e.holder ? `${e.id} (${who(e)})` : e.id);

type Renderer = NonNullable<SurfaceCatalog["textLines"]>;
export const boardText: Renderer = (entry, input, result) => {
  if (
    entry.builtin &&
    entry.blockId === "forge/mesh" &&
    entry.declaredOp === "mesh.status"
  )
    return overviewLines(result);
  if (
    entry.builtin &&
    entry.blockId === "forge/cloud" &&
    entry.declaredOp === "cloud.remote-edits"
  )
    return (result as { lines: string[] }).lines;
  if (!entry.builtin || entry.declaredOp !== "issue.board") return;
  if (entry.blockId !== "forge/work") return;
  const { items, cursor } = result as { items: Row[]; cursor?: string };
  if (!Array.isArray(items)) return;
  if ((input as Edge).id) {
    if (!items[0]) return;
    const reasons = items[0].notReadyBecause;
    if (!reasons.length) return ["READY"];
    return reasons.map((r) => {
      if (r.code === "HELD") return `HELD ${who(r)} ${r.expiresAt}`;
      return r.id ? `${r.code} ${edge(r)}` : r.code;
    });
  }
  const lines = items.map((row) => {
    const blockers = row.blockers.map(edge).join(", ") || "-";
    const more = row.blockersTotal ? ` of ${row.blockersTotal}` : "";
    const count = row.dependentsTotal ?? row.dependents.length;
    return `${row.id} ${row.title} | ${who(row)} ${row.leaseState} ${row.expiresAt} | blockers ${blockers}${more} | dependents ${count}`;
  });
  if (cursor) lines.push(`cursor ${cursor}`);
  return lines;
};

function overviewLines(value: unknown) {
  const { local, home, peers, next } = value as Overview;
  if (!local) return;
  const build = (b: Overview["local"]["build"] | null) =>
    b
      ? [b.version, b.commit?.slice(0, 8), b.modified ? "modified" : ""]
          .filter(Boolean)
          .join(" ")
      : "unknown";
  return [
    `Here  ${local.name} (${local.role})  Forge ${build(local.build)}  listening ${local.listening}  configuration ${local.configuration}  tools ${local.tools}`,
    home
      ? `Home  ${home.project}  reachable ${home.reachable}  access until ${home.expiresAt ?? "unknown"}  waiting edits ${home.waiting ?? "unknown"}`
      : "Home  none",
    ...peers.map(
      (p) =>
        `${p.name}  ${p.status}  Forge ${build(p.build)}  shared from here: files ${p.files}, tools ${p.tools}, settings ${p.settings}`,
    ),
    ...next.map((command) => "Next  " + command),
  ];
}
