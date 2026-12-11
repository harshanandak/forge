import { reportFields } from "../blocks/report/show.ts";
import { ForgeFailure as Failure } from "../contract/failure.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse } from "../core/trust/index.ts";
import { dispatch, record } from "../surface/dispatch.ts";
import type { Assembly } from "./index.ts";
import { openReportJournal } from "./report-journal.ts";
import * as reportSettings from "./report-settings.ts";
import type { TrackerGuard } from "./report-tracker.ts";
import { REPORT_ACTOR } from "./reports.ts";
const REPORTS = "~builtin/forge-report-v1";
export async function promoteReport(
  owner: StateOwner | undefined,
  home: string | undefined,
  signal: AbortSignal | undefined,
  open: (root: string, guard: TrackerGuard) => Promise<Assembly>,
  fingerprint: string,
): Promise<object> {
  if (!reportSettings.FINGERPRINT.test(fingerprint))
    refuse("INPUT_INVALID", "Promote requires a device report fingerprint.");
  if (!owner) refuse("UNAVAILABLE", "Device report store is unavailable.");
  const row = reportSettings.reportSettingsRecord(owner);
  const revision = row?.revision ?? 0;
  const settings = reportSettings.readReportSettings(row?.value);
  const pin = settings.tracker;
  if (settings.level !== "debug" || !pin)
    refuse("INPUT_INVALID", "Promote requires a configured debug tracker.");
  const saved = owner.get(REPORTS, fingerprint);
  if (!saved) refuse("NOT_FOUND", "Device report was not found.");
  const report = reportFields(saved.value, fingerprint);
  if (!report) refuse("UNAVAILABLE", "Stored report is invalid.");
  const linked: string | undefined = settings.links[fingerprint];
  const verify = () => {
    if (reportSettings.reportSettingsRecord(owner)?.revision !== revision)
      refuse("INPUT_CONFLICT", "Report settings changed during promote.");
  };
  const journal = openReportJournal(owner, `promote/${fingerprint}`);
  const body = `${fingerprint}\ncount: ${report.count}\n${report.summary}`;
  const claim = {
    revision: Number(journal.previous?.revision ?? 0) + 1,
    target: digest(JSON.stringify([pin, fingerprint])),
    hash: digest(body),
  };
  const p = journal.previous;
  const prior =
    p?.target === claim.target && typeof p.issue === "string"
      ? p.issue
      : undefined;
  const link = reportSettings.linkPromotedReport;
  const resolve = reportSettings.resolveTracker;
  const samePin = reportSettings.requireSamePin;
  const isId = reportSettings.isIssueId;
  const read = reportSettings.readReportSettings;
  let pinned: Assembly | undefined;
  let allocate: ReturnType<typeof journal.begin> | undefined;
  let acknowledged: string | undefined;
  let created: string | undefined;
  const check = Object.assign(verify, {
    allocated(key: string): undefined {
      if (!allocate) refuse("REVISION_CONFLICT", "Report claim is missing.");
      verify();
      allocate(key);
      acknowledged = key;
    },
  });
  try {
    try {
      samePin(await resolve(owner, pin.storeId, linked, home, signal), pin);
      if (linked) {
        const current = read(reportSettings.reportSettingsRecord(owner)?.value);
        if (current.links[fingerprint] !== linked)
          refuse("INPUT_CONFLICT", "Report settings changed during promote.");
        verify();
        return { issue: linked, created: false, count: report.count };
      }
    } catch (error) {
      if (!(error instanceof Failure) || error.error.code !== "NOT_FOUND")
        throw error;
      samePin(await resolve(owner, pin.storeId, undefined, home, signal), pin);
    }
    allocate = journal.begin(claim);
    pinned = await open(pin.root, check);
    const ops = pinned.catalog.list();
    const find = (name: string) =>
      ops.find(
        (e) => e.builtin && e.blockId === "forge/work" && e.declaredOp === name,
      )?.op;
    const [list, createOp] = [find("issue.list"), find("issue.create")];
    if (!list || !createOp)
      refuse("UNAVAILABLE", "Tracker issue operations are unavailable.");
    const options = {
      caller: "agent" as const,
      context: {
        actor: REPORT_ACTOR,
        project: { id: pin.root, root: pin.root },
      },
      ...(signal && { signal }),
    };
    const rows = await dispatch(pinned.catalog, list, { limit: 1000 }, options);
    if (!rows.ok) throw new Error("Unverified tracker issue list.");
    const listedResult = record(rows.result);
    if (!Array.isArray(listedResult?.items))
      refuse("REVISION_CONFLICT", "Tracker issue list is incomplete.");
    const mapped = listedResult.items.map(record);
    if (prior) {
      const found = mapped.find((item) => item?.id === prior);
      if (found) {
        link(owner, fingerprint, prior, pin, revision);
        journal.save({ ...claim, status: "posted", issue: prior });
        return { issue: prior, created: false, count: report.count };
      }
    }
    const existing = mapped.find(
      (item) =>
        item?.title === `Field report ${fingerprint}` &&
        typeof item?.body === "string" &&
        item.body.startsWith(fingerprint),
    );
    if (existing) {
      if (
        typeof existing.id !== "string" ||
        typeof existing.body !== "string" ||
        !isId(existing.id) ||
        digest(existing.body) !== claim.hash
      )
        refuse("INPUT_CONFLICT", "Existing issue does not match.");
      link(owner, fingerprint, existing.id, pin, revision);
      journal.save({ ...claim, status: "posted", issue: existing.id });
      return { issue: existing.id, created: false, count: report.count };
    }
    if (listedResult?.truncated === true)
      refuse("REVISION_CONFLICT", "Tracker issue list is incomplete.");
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
    if (typeof issue !== "string" || !acknowledged || !isId(issue))
      throw new Error("Unverified tracker issue.");
    if (!issue.endsWith(`-${acknowledged.slice("issue:work-".length)}`))
      throw new Error("Unverified tracker issue.");
    created = issue;
    journal.save({ ...claim, status: "appending", issue });
    link(owner, fingerprint, issue, pin, revision);
    return { issue, created: true, count: report.count };
  } catch (error) {
    const code = error instanceof Failure ? error.error.code : "UNAVAILABLE";
    if (allocate)
      journal.save({
        ...claim,
        status: "uncertain",
        code: "DELIVERY_UNCERTAIN",
        ...(acknowledged && { commentId: acknowledged }),
        ...(prior && { issue: prior }),
        ...(created && { issue: created }),
      });
    throw new Failure({
      code,
      message: "Could not promote the report.",
      retry: allocate ? "reconcile_first" : "never",
    });
  } finally {
    await pinned?.close();
  }
}
