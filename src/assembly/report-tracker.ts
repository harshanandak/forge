import { resolveIn } from "../adapters/fs/index.ts";
import { renderReportBundle } from "../blocks/report/bundle.ts";
import type { StateOwner } from "../core/state/index.ts";
import { digest, refuse } from "../core/trust/index.ts";
import { dispatch, record } from "../surface/dispatch.ts";
import { refuseUnsupportedProjectWrite } from "./cloud-authority.ts";
import type { Assembly } from "./index.ts";
import { readProjectManifest } from "./project-manifest.ts";
import {
  FINGERPRINT,
  readReportSettings,
  reportSettingsRecord,
} from "./report-settings.ts";
import { REPORT_ACTOR } from "./reports.ts";
import { LocalState } from "./state.ts";

const REPORTS = "~builtin/forge-report-v1";
const POSTING = "~builtin/forge-report-posting-v1";
const WORK = "forge/work";
const deliveries = new Map<string, Promise<void>>();
const refused =
  /^(?:ADMISSION_REQUIRED|GRANT_REQUIRED|INPUT_INVALID|NOT_FOUND|UNKNOWN_COMMAND)$/u;
export type TrackerGuard = (opened?: StateOwner) => void;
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
  if (setting?.revision !== settingRevision) return;
  const { level, tracker, links } = readReportSettings(setting.value);
  if (level !== "debug") return;
  const bundle = owner.get(REPORTS, `bundle/${key}`)?.value as
    Parameters<typeof renderReportBundle>[0] | undefined;
  if (
    owner.get(REPORTS, key)?.revision !== revision ||
    bundle?.fingerprint !== key ||
    bundle.revision !== revision
  )
    return;
  let prior = owner.get(POSTING, key);
  const save = (value: object) =>
    (prior = owner.put(POSTING, key, value, REPORT_ACTOR, {
      expectRevision: prior?.revision ?? 0,
    }));
  const fail = (code: string) => save({ revision, status: "failed", code });
  const previous = record(prior?.value);
  if (Number(previous?.revision) >= revision) return;
  const unsettled =
    previous && ["pending", "uncertain"].includes(String(previous.status));
  const issue = links[key];
  if (!issue || !tracker) {
    if (!unsettled) save({ status: "unlinked", revision });
    return;
  }
  const { root, storeId, projectId } = tracker;
  const target = digest(JSON.stringify([tracker, issue]));
  const check: TrackerGuard = (opened) => {
    const registration = owner.get("forge/core-projects", `project/${storeId}`);
    if (
      reportSettingsRecord(owner)?.revision !== settingRevision ||
      record(registration?.value)?.root !== root ||
      resolveIn(root, ".", "refuse-all") !== root ||
      (readProjectManifest(root)?.id ?? storeId) !== projectId
    )
      refuse("INPUT_CONFLICT", "Report tracker identity changed");
    refuseUnsupportedProjectWrite(root, host.home, root);
    if (!opened) return;
    const row = opened.get("forge/core-project", "identity");
    const identity = record(row?.value);
    if (
      identity?.id !== storeId ||
      (identity.projectId ?? projectId) !== projectId
    )
      refuse("INPUT_CONFLICT", "Report tracker store changed");
  };
  const id = `work-${issue.slice(issue.lastIndexOf("-") + 1)}`;
  const prefix = `comment:${id}:`;
  const matches = (value: unknown, hash: unknown) => {
    const { id: issue, body } = record(value) ?? {};
    return issue === id && typeof body === "string" && digest(body) === hash;
  };
  let state: LocalState | undefined;
  let pending: object | undefined;
  let pinned: Assembly | undefined;
  try {
    check();
    state = new LocalState(
      resolveIn(root, ".forge/state.sqlite", "refuse-all"),
    );
    const reader = await state.open(false, host.signal);
    if (!reader) refuse("UNAVAILABLE", "Report tracker store is missing");
    check(reader);
    if (unsettled) {
      if (previous?.target !== target) return;
      const range = { from: prefix, to: `comment:${id};`, limit: 64 };
      const rows = reader.listRange(WORK, range);
      const found = rows.find((row) => matches(row.value, previous.hash));
      if (found) save({ ...previous, status: "posted", commentId: found.key });
      if (
        previous.status === "pending" ||
        (!found && rows.length === range.limit)
      )
        return;
    }
    const hash = digest(JSON.stringify(bundle)).slice(7);
    const body = renderReportBundle(bundle, hash);
    const claim = { revision, target, hash: digest(body) };
    pinned = await host.open(root, check);
    const op = pinned.catalog
      .list()
      .find(
        ({ builtin, blockId, declaredOp }) =>
          builtin && blockId === WORK && declaredOp === "issue.comment",
      )?.op;
    if (!op) return void fail("COMMENT_REFUSED");
    save({ ...claim, status: "pending" });
    pending = claim;
    const context = { actor: REPORT_ACTOR, project: { id: root, root } };
    const { signal } = host;
    const options = {
      caller: "agent" as const,
      context,
      ...(signal && { signal }),
    };
    const result = await dispatch(
      pinned.catalog,
      op,
      { id: issue, body },
      options,
    );
    if (!result.ok && refused.test(result.error.code))
      return void fail("COMMENT_REFUSED");
    check(reader);
    const commentId = result.ok && record(result.result)?.commentId;
    if (
      typeof commentId !== "string" ||
      !commentId.startsWith(prefix) ||
      !matches(reader.get(WORK, commentId)?.value, claim.hash)
    )
      throw new Error("Unverified report comment");
    save({ ...claim, status: "posted", commentId });
  } catch {
    if (pending)
      save({ ...pending, status: "uncertain", code: "DELIVERY_UNCERTAIN" });
    else if (!unsettled) fail("TRACKER_REFUSED");
  } finally {
    await Promise.all([state?.close(), pinned?.close()]);
  }
}
