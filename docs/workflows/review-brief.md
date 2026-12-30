# Review PR #<number> at <full commit id>

## Expected result

Describe the behavior a user should observe.

## Edge cases and failures

List boundary inputs and the expected response to each failure.

## Tests

Name the tests that demonstrate the change and any gaps.

## Reused work

Point to existing implementations and contracts the change relies on.

## Scope

Identify the files and behaviors in scope and any explicit exclusions.

## Risk cases

Describe the most consequential regressions to check.

## Acceptance

List the commands and observable outcomes that establish success.

## Evidence

Link to results and artifacts for this commit.

## How to work

Give everyone in the round this same brief. Edit approved changes into this file and share the update with everyone. Omit reviewer-specific instructions and other reviewers’ conclusions.

Check the full commit id before reviewing. Start your answer with `APPROVE <full commit id>` or `REJECT <full commit id>`. Then write one line per finding, choosing one severity and one evidence label. Use `ran` for a case you executed and `read` for one you identified by inspection.

```text
- [blocking|later] <path>:<line> | <case in one sentence> | ran|read
```
