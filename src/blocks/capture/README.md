# Extract memory candidates

Review pasted notes before deciding what belongs in memory. After building, copy
the built capture folder from dist/src/blocks into your project and follow the
[local block admission guide](../../../docs/writing-a-block.md). Invoke
`capture.extract` with `{"text":"I prefer tabs.\nGoal: ship today"}`.
Nothing is saved. The operation reads no files or sessions, uses no model or
network and has no automatic trigger. Stop calling it or remove the block with
`forge block remove capture`.

Pass up to 16,000 characters and an optional source label of up to 80 characters.
The label participates in secret screening and is never echoed. The classifier
checks the entire input before matching. A finding masks the whole affected
line. Ambiguous normalized offsets or findings in a combined label and text
scan mask all matches. Detection has the [classifier's limits](../../core/classify/README.md).

Use one plain English statement per line starting with I prefer, Always use,
Decision:, We decided, Goal:, Fixed by or Root cause was. Matching ignores case.
The rules skip fences, quotes, indentation, questions, common negatives and
conditional wording. They deliberately miss complex punctuation and cannot
infer intent. Treat all output as unreviewed data with no authority.

Offsets are zero-based UTF-16 positions in the original text, excluding trailing
whitespace and the end position. Only the first 20 matches up to 400 units each
are returned. The omitted count includes oversized and excess matches.
