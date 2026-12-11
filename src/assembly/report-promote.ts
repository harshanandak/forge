import { reportFields } from "../blocks/report/show.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse } from "../core/trust/index.ts";
import { dispatch, record } from "../surface/dispatch.ts";
import { refuseUnsupportedProjectWrite } from "./cloud-authority.ts";
import type { Assembly } from "./index.ts";
import { openReportJournal } from "./report-journal.ts";
import {
  FINGERPRINT,
  linkPromotedReport,
  readReportSettings,
  reportSettingsRecord,
  requireSamePin,
  resolveTracker,
} from "./report-settings.ts";
import type { TrackerGuard } from "./report-tracker.ts";
import { REPORT_ACTOR } from "./reports.ts";
const REPORTS = "~builtin/forge-report-v1";
interface Host {
  owner: StateOwner | undefined;
  home: string | undefined;
  signal: AbortSignal | undefined;
  open(root: string, guard: TrackerGuard): Promise<Assembly>;
}
export async function promoteReport(
  host: Host,
  fingerprint: string,
): Promise<object> {
  if (!FINGERPRINT.test(fingerprint))
    refuse("INPUT_INVALID", "Promote requires a device report fingerprint.");
  if (!host.owner) refuse("UNAVAILABLE", "Device report store is unavailable.");
  const owner = host.owner;
  const row = reportSettingsRecord(owner);
  const revision = row?.revision ?? 0;
  const settings = readReportSettings(row?.value);
  const pin = settings.tracker;
  if (settings.level !== "debug" || !pin)
    refuse("INPUT_INVALID", "Promote requires a configured debug tracker.");
  const saved = owner.get(REPORTS, fingerprint);
  if (!saved) refuse("NOT_FOUND", "Device report was not found.");
  const report = reportFields(saved.value, fingerprint);
  if (!report) refuse("UNAVAILABLE", "Stored report is invalid.");
  const linked = settings.links[fingerprint];
  const verify = () => {
    if (reportSettingsRecord(owner)?.revision !== revision)
      refuse("INPUT_CONFLICT", "Report settings changed during promote.");
    refuseUnsupportedProjectWrite(pin.root, host.home, pin.root);
  };
  const journal = openReportJournal(owner, `promote/${fingerprint}`);
  if (journal.active)
    refuse("REVISION_CONFLICT", "Report promote claim is active.");
  const body = `${fingerprint}\ncount: ${report.count}\n${report.summary}`;
  const claim = {
    revision: Number(journal.previous?.revision ?? 0) + 1,
    target: digest(JSON.stringify([pin, fingerprint])),
    hash: digest(body),
  };
  let pinned: Assembly | undefined;
  let allocate: ReturnType<typeof journal.begin> | undefined;
  let acknowledged: string | undefined;
  const check = Object.assign(verify, {
    allocated(key: string): undefined {
      if (!allocate) refuse("REVISION_CONFLICT", "Report claim is missing.");
      verify();
      allocate(key);
      acknowledged = key;
    },
  });
  try {
    let live = false;
    try {
      requireSamePin(
        await resolveTracker(
          owner,
          pin.storeId,
          linked,
          host.home,
          host.signal,
        ),
        pin,
      );
      live = linked !== undefined;
    } catch (error) {
      if (!(error instanceof ForgeFailure) || error.error.code !== "NOT_FOUND")
        throw error;
      requireSamePin(
        await resolveTracker(
          owner,
          pin.storeId,
          undefined,
          host.home,
          host.signal,
        ),
        pin,
      );
    }
    if (live) return { issue: linked!, created: false, count: report.count };
    pinned = await host.open(pin.root, check);
    const ops = pinned.catalog.list();
    const find = (name: string) =>
      ops.find(
        ({ builtin, blockId, declaredOp }) =>
          builtin && blockId === "forge/work" && declaredOp === name,
      )?.op;
    const [listOp, createOp] = [find("issue.list"), find("issue.create")];
    if (!listOp || !createOp)
      refuse("UNAVAILABLE", "Tracker issue operations are unavailable.");
    const options = {
      caller: "agent" as const,
      context: {
        actor: REPORT_ACTOR,
        project: { id: pin.root, root: pin.root },
      },
      ...(host.signal && { signal: host.signal }),
    };
    const listed = await dispatch(
      pinned.catalog,
      listOp,
      { limit: 1000 },
      options,
    );
    if (!listed.ok) throw new Error("Unverified tracker issue list.");
    const items = record(listed.result)?.items;
    const existing = (Array.isArray(items) ? items : [])
      .map(record)
      .find(
        (item) =>
          typeof item?.body === "string" && item.body.includes(fingerprint),
      );
    if (existing && typeof existing.id === "string") {
      linkPromotedReport(owner, fingerprint, existing.id, pin, revision);
      return { issue: existing.id, created: false, count: report.count };
    }
    allocate = journal.begin(claim);
    const result = await dispatch(
      pinned.catalog,
      createOp,
      { title: `Field report ${fingerprint}`, body },
      options,
    );
    if (!result.ok && !acknowledged)
      refuse(result.error.code, "Tracker refused the promote.");
    if (!result.ok) throw new Error("Unverified tracker issue.");
    const issue = record(result.result)?.id;
    if (typeof issue !== "string" || !acknowledged)
      throw new Error("Unverified tracker issue.");
    if (!issue.endsWith(`-${acknowledged.slice("issue:work-".length)}`))
      throw new Error("Unverified tracker issue.");
    linkPromotedReport(owner, fingerprint, issue, pin, revision);
    journal.save({
      ...claim,
      status: "posted",
      commentId: acknowledged,
      issue,
    });
    return { issue, created: true, count: report.count };
  } catch (error) {
    const code =
      error instanceof ForgeFailure ? error.error.code : "UNAVAILABLE";
    if (allocate)
      journal.save({
        ...claim,
        status: "uncertain",
        code: "DELIVERY_UNCERTAIN",
        ...(acknowledged && { commentId: acknowledged }),
      });
    throw new ForgeFailure({
      code,
      message: "Could not promote the report.",
      retry: allocate ? "reconcile_first" : "never",
    });
  } finally {
    await pinned?.close();
  }
}
