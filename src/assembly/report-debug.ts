import { hostRuntimeVersions } from "../adapters/process/index.ts";
import {
  buildReportBundle,
  emptyObservations,
} from "../blocks/report/bundle.ts";
import type { PreparedOccurrence } from "../blocks/report/store.ts";
import { ForgeFailure } from "../contract/failure.ts";
import { jsonEqual } from "../contract/schema.ts";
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
  const key = `bundle/${occurrence.key}`;
  let setting;
  let value;
  let bundleRevision;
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
    bundleRevision = owner.get(namespace, key)?.revision ?? 0;
  } catch {
    return false;
  }
  const revision = setting.revision;
  try {
    owner.putMany(
      namespace,
      [
        occurrence,
        {
          key,
          value,
          expectRevision: bundleRevision,
        },
      ],
      REPORT_ACTOR,
      { admit: () => requireReportSettingsRevision(owner, revision) },
    );
    return true;
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    const saved = owner.get(namespace, occurrence.key);
    if ((saved?.revision ?? 0) === occurrence.expectRevision) return false;
    if (
      !(
        error instanceof ForgeFailure &&
        error.error.code === "REVISION_CONFLICT"
      ) &&
      saved?.revision === occurrence.expectRevision + 1 &&
      jsonEqual(saved.value, occurrence.value)
    )
      return true;
    throw error;
  }
}
