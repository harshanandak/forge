import { requireReport } from "../registration.ts";
import { resolveIn } from "../adapters/fs/index.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse } from "../core/trust/index.ts";
import { dispatch, record } from "../surface/dispatch.ts";
import { refuseUnsupportedProjectWrite } from "./cloud-authority.ts";
import type { Assembly } from "./index.ts";
import { readProjectManifest } from "./project-manifest.ts";
import { matchesReportComment, openReportJournal } from "./report-journal.ts";
import {
  FINGERPRINT,
  readReportSettings,
  reportSettingsRecord,
} from "./report-settings.ts";
import { REPORT_ACTOR } from "./reports.ts";
import { LocalState } from "./state.ts";
const REPORTS = "~builtin/forge-report-v1";
const WORK = "forge/work";
const deliveries = new Map<string, Promise<void>>();
const refused =
  /^(?:ADMISSION_REQUIRED|GRANT_REQUIRED|INPUT_INVALID|NOT_FOUND|UNKNOWN_COMMAND)$/u;
export type TrackerGuard = ((opened?: StateOwner) => void) & {
  allocated(this: void, commentId: string): undefined;
};
interface Host {
  deviceState: LocalState;
  deviceRoot: string;
  home: string | undefined;
  signal: AbortSignal | undefined;
  open(root: string, guard: TrackerGuard): Promise<Assembly>;
}

type Commit = [key: string, revision: number, settingRevision: number];
export async function postReport(host: Host, commit: Commit): Promise<void> {
  const [key, revision] = commit;
  if (!FINGERPRINT.test(key) || !Number.isSafeInteger(revision) || revision < 1)
    return;
  const lock = `${host.deviceRoot}\0${key}`;
  const run = Promise.resolve(deliveries.get(lock))
    .then(() => deliver(host, commit))
    .catch(() => undefined);
  deliveries.set(lock, run);
  await run;
  if (deliveries.get(lock) === run) deliveries.delete(lock);
}

async function deliver(host: Host, [key, revision, settingRevision]: Commit) {
  const owner = (await host.deviceState.open(true, host.signal))!;
  const setting = reportSettingsRecord(owner);
  const { level, tracker, links } = readReportSettings(setting?.value);
  if (setting?.revision !== settingRevision || level !== "debug") return;
  const bundle = owner.get(REPORTS, `bundle/${key}`)?.value as
    | Parameters<ReturnType<typeof requireReport>["renderReportBundle"]>[0]
    | undefined;
  if (
    owner.get(REPORTS, key)?.revision !== revision ||
    bundle?.fingerprint !== key ||
    bundle.revision !== revision
  )
    return;
  const journal = openReportJournal(owner, key);
  const save = journal.save.bind(journal);
  const prior = Number(journal.previous?.revision ?? 0);
  if (journal.active || prior >= revision) return;
  const fail = (code: string) => save({ revision, status: "failed", code });
  const issue = links[key];
  if (!issue || !tracker) return void save({ status: "unlinked", revision });
  const { root, storeId, projectId } = tracker;
  const target = digest(JSON.stringify([tracker, issue]));
  let refusal: "APPROVAL_CHANGED" | "TRACKER_REFUSED" | undefined;
  const verify = (opened?: StateOwner) => {
    if (reportSettingsRecord(owner)?.revision !== settingRevision) {
      refusal = "APPROVAL_CHANGED";
      refuse("INPUT_CONFLICT", "Report approval changed");
    }
    refusal = "TRACKER_REFUSED";
    const registration = owner.get("forge/core-projects", `project/${storeId}`);
    if (
      record(registration?.value)?.root !== root ||
      resolveIn(root, ".", "refuse-all") !== root ||
      (readProjectManifest(root)?.id ?? storeId) !== projectId
    )
      refuse("INPUT_CONFLICT", "Report tracker identity changed");
    refuseUnsupportedProjectWrite(root, host.home, root);
    const row = opened?.get("forge/core-project", "identity");
    const identity = record(row?.value);
    if (
      opened &&
      (identity?.id !== storeId ||
        (identity.projectId ?? projectId) !== projectId)
    )
      refuse("INPUT_CONFLICT", "Report tracker store changed");
    refusal = undefined;
  };
  let state: LocalState | undefined;
  let pinned: Assembly | undefined;
  let reader: StateOwner | undefined;
  let allocate: ReturnType<typeof journal.begin> | undefined;
  let acknowledged: string | undefined;
  const check = Object.assign(verify, {
    allocated(commentId: string): undefined {
      if (!allocate) refuse("REVISION_CONFLICT", "Report claim is missing");
      verify(reader);
      allocate(commentId);
      acknowledged = commentId;
    },
  });
  const hash = digest(JSON.stringify(bundle)).slice(7);
  const body = requireReport().renderReportBundle(bundle, hash);
  const claim = { revision, target, hash: digest(body) };
  try {
    verify();
    const path = resolveIn(root, ".forge/state.sqlite", "refuse-all");
    state = new LocalState(path);
    reader = await state.open(false, host.signal);
    if (!reader) refuse("UNAVAILABLE", "Report tracker store is missing");
    verify(reader);
    const earlier = journal.reconcile(reader, target, issue);
    if (earlier)
      save({ revision: prior, status: "posted", commentId: earlier });
    pinned = await host.open(root, check);
    const op = pinned.catalog
      .list()
      .find(
        ({ builtin, blockId, declaredOp }) =>
          builtin && blockId === WORK && declaredOp === "issue.comment",
      )?.op;
    if (!op) return void fail("COMMENT_REFUSED");
    allocate = journal.begin(claim);
    const context = { actor: REPORT_ACTOR, project: { id: root, root } };
    const { signal } = host;
    const caller = "agent" as const;
    const options = { caller, context, ...(signal && { signal }) };
    const input = { id: issue, body };
    const result = await dispatch(pinned.catalog, op, input, options);
    if (refusal) return void fail(refusal);
    if (!result.ok && refused.test(result.error.code))
      return void fail("COMMENT_REFUSED");
    verify(reader);
    const commentId = result.ok && record(result.result)?.commentId;
    if (
      typeof commentId !== "string" ||
      commentId !== acknowledged ||
      !matchesReportComment(reader, issue, commentId, claim.hash)
    )
      throw new Error("Unverified report comment");
    save({ ...claim, status: "posted", commentId });
  } catch {
    if (allocate)
      save({
        ...claim,
        status: "uncertain",
        code: "DELIVERY_UNCERTAIN",
        ...(acknowledged && { commentId: acknowledged }),
      });
    else fail(refusal ?? "TRACKER_REFUSED");
  } finally {
    await Promise.all([state?.close(), pinned?.close()]);
  }
}
