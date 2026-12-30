import { hosted } from "./hosted-registration.ts";
// issue.create at the project authority. The authority picks the id and writes the issue, its event
// and the command receipt in one transaction. Nothing the caller sends names a key, a namespace or
// an id: the input is checked against the work block's declared schema and only bound as values.
import type { StateOwner } from "../../src/core/state/index.ts";
import type { TrackerItem } from "../../src/generated/types.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, shownItem } from "./issue-read.ts";
import { boundedResult, receipted, type WriteCall } from "./issue-write.ts";

const NAMESPACE = "forge/work";
const FLOOR_MISSING =
  "This project has issue history but no saved issue number, so creating issues is not available for it yet";
const KINDS = ["task", "bug", "feature", "epic"];
export const CREATE_GRAPH =
  "Parent and dependencies are not supported in cloud yet";
export const CREATE_SCHEMA = "input must be a valid issue.create input";
export const KIND_REFUSED = `kind must be one of ${KINDS.join(", ")}`;
import type { CreateItemInput as Fields } from "../../src/generated/types.ts";
function withoutGraph(input: unknown): Fields {
  if (
    typeof input === "object" &&
    input !== null &&
    ("parent" in input || "dependsOn" in input)
  )
    throw fail("INPUT_INVALID", CREATE_GRAPH);
  return checked(input);
}

export function checked(input: unknown): Fields {
  const fields = hosted.records("work").writes.create(input);
  if (fields === undefined) throw fail("INPUT_INVALID", CREATE_SCHEMA);
  if (typeof fields === "string") throw fail("INPUT_INVALID", fields);
  return fields;
}

/** Creates one open issue, or returns the recorded answer for a repeated request. */
export function createIssue(
  db: SqlDatabase,
  owner: StateOwner,
  call: WriteCall,
): TrackerItem {
  return receipted(
    db,
    owner,
    "issue.create",
    call,
    withoutGraph,
    (fields, actor, prefix) => {
      const now = Date.now();
      const written = owner.putNext(
        NAMESPACE,
        "issue:work-",
        (_key, number) => ({
          value: hosted
            .records("work")
            .writes.createValue(fields, number, prefix, now),
        }),
        actor,
        { refuseMissing: FLOOR_MISSING },
      );
      const id = `work-${written.key.slice("issue:work-".length)}`;
      return boundedResult(
        "issue.create",
        shownItem({ ...written }, id, undefined, now, prefix),
        written.value as Fields,
      );
    },
  );
}
