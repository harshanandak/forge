import { hostRuntimeVersions } from "../adapters/process/index.ts";
import {
  buildReportBundle,
  emptyObservations,
} from "../blocks/report/bundle.ts";
import type { PreparedOccurrence } from "../blocks/report/store.ts";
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
): [string, number, number] | undefined {
  const key = `bundle/${occurrence.key}`;
  try {
    const setting = reportSettingsRecord(owner);
    if (!setting || readReportSettings(setting.value).level !== "debug")
      return undefined;
    const bundle = {
      key,
      value: buildReportBundle(
        occurrence,
        emptyObservations(),
        {
          forge: buildIdentity.version,
          sha: buildIdentity.commit,
          runtime: hostRuntimeVersions(),
        },
        project,
        hasKind,
      ),
      expectRevision: owner.get(namespace, key)?.revision ?? 0,
    };
    owner.putMany(namespace, [occurrence, bundle], REPORT_ACTOR, {
      admit: () => requireReportSettingsRevision(owner, setting.revision),
    });
    return [occurrence.key, occurrence.expectRevision + 1, setting.revision];
  } catch {
    return undefined;
  }
}
