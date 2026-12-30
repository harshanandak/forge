import { hosted } from "./hosted-registration.ts";
// issue.link at the project authority, for a caller that holds the issue's live lease. It follows the local
// handler: the input is checked against the declared schema, the id resolves to a stored issue that must
// exist, then the URL pattern is applied, as the local handler does and with no other URL policy. The link
// is numbered by the state owner above every link number ever accepted for the issue and written once through
// it, fenced on the issue's lease. The check refusals are recorded; the fence, revision and
// readback refusals run in the transaction that also writes the event and the receipt, so they roll
// back and are not recorded. The answer is the whole stored record, and a replay checks the lease again.
import { canonicalJson } from "../../src/core/config/pointer.ts";
import type { StateOwner } from "../../src/core/state/index.ts";
import type { StateRecord } from "../../src/generated/types.ts";
import type { SqlDatabase } from "../../src/ports/store.ts";
import { fail, minted, storedId } from "./issue-read.ts";
import { fence, heldLease } from "./issue-update.ts";
import { receipted, type WriteCall } from "./issue-write.ts";

const NAMESPACE = "forge/work";
interface Fields {
  id: string;
  relation: string;
  url: string;
}
/** Appends one link to an existing issue, or returns the recorded record while the caller still holds its lease. */
export function linkIssue(
  db: SqlDatabase,
  owner: StateOwner,
  call: WriteCall,
): StateRecord {
  return receipted(
    db,
    owner,
    "issue.link",
    call,
    (input, prefix): Fields => {
      if (!hosted.records("work").writes.linkValid(input))
        throw fail(
          "INPUT_INVALID",
          "input must be { id, relation, url } with a valid issue id, relation and URL",
        );
      const fields = input as Fields;
      const id = storedId(fields.id, prefix, minted(db));
      // The local order: an absent issue is named, as the caller wrote it, before the URL is read.
      if (owner.get(NAMESPACE, `issue:${id}`) === undefined)
        throw fail("NOT_FOUND", `Issue ${fields.id} was not found`);
      if (!hosted.records("work").writes.urlValid(fields.url))
        throw fail("INPUT_INVALID", "Links require an http or https URL");
      return { ...fields, id };
    },
    (fields, actor, _prefix, context) => {
      const held = fence(context, fields.id, "issue.link");
      const written = owner.putNext(
        NAMESPACE,
        `link:${fields.id}:`,
        () => ({ value: fields }),
        actor,
        { fence: held },
      );
      if (
        canonicalJson(owner.get(NAMESPACE, written.key)) !==
        canonicalJson(written)
      )
        throw fail(
          "INTERNAL",
          "Accepted write did not match its readback; reconcile before retrying",
        );
      if (!hosted.records("work").writes.recordValid(written))
        throw fail("INTERNAL", "Link result is not valid");
      return written;
    },
    // The recorded record names its issue in its stored value. The whole record is checked against the output schema,
    // and its value against the input schema and the URL pattern, first.
    (prior, context) => {
      if (
        !hosted.records("work").writes.recordValid(prior) ||
        !hosted.records("work").writes.linkValid(prior.value) ||
        !hosted.records("work").writes.urlValid((prior.value as Fields).url)
      )
        throw fail("INTERNAL", "Stored link is not valid");
      heldLease(owner, context, (prior.value as Fields).id, "issue.link");
    },
  );
}
