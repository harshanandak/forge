import { hostRuntimeVersions } from "../adapters/process/index.ts";
import {
  buildReportBundle,
  emptyObservations,
} from "../blocks/report/bundle.ts";
import type { PreparedOccurrence } from "../blocks/report/store.ts";
import { ForgeFailure } from "../contract/failure.ts";
import type { StateOwner } from "../core/state/index.ts";
import { buildIdentity } from "../version.ts";
import {
  readReportSettings,
  reportSettingsRecord,
  requireReportSettingsRevision,
} from "./report-settings.ts";
import { REPORT_ACTOR } from "./reports.ts";

export function saveReportBundle(
  owner: StateOwner,
  namespace: string,
  occurrence: PreparedOccurrence,
  project: string | undefined,
  hasKind: boolean,
): boolean {
  let setting;
  let value;
  try {
    setting = reportSettingsRecord(owner);
    if (!setting || readReportSettings(setting.value).level !== "debug")
      return false;
    value = buildReportBundle(
      occurrence,
      emptyObservations(),
      {
        forge: buildIdentity.version,
        sha: buildIdentity.commit,
        runtime: hostRuntimeVersions(),
      },
      project,
      hasKind,
    );
  } catch {
    return false;
  }
  const key = `bundle/${occurrence.key}`;
  const revision = setting.revision;
  try {
    owner.putMany(
      namespace,
      [
        occurrence,
        {
          key,
          value,
          expectRevision: owner.get(namespace, key)?.revision ?? 0,
        },
      ],
      REPORT_ACTOR,
      { admit: () => requireReportSettingsRevision(owner, revision) },
    );
    return true;
  } catch (error) {
    if (
      error instanceof ForgeFailure &&
      error.error.code === "REVISION_CONFLICT"
    )
      return false;
    throw error;
  }
}
