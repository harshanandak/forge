# Agent block

`forge route get <role> --project <project> [--size small|normal|hard] [--explicit '["<targetId>"]'] --json` uses the running Node executable with an absolute routing catalog path from `FORGE_MODELS_MJS` (Windows default `E:/Personal-Projects/tools/automation/models.mjs`) as an argument-array subprocess through the process port. Each `explicit` entry is forwarded as a repeated `--explicit <id>` flag. The external executables are `node` and that configured catalog script. Forge passes through the catalog's JSON target, including its `quota` diagnostics when present; catalog failure is closed and never falls back to a default route.

`unknownCandidates` lists the primary and fallbacks without an unambiguous quota classification by provider instance and model. `chosenWithoutUsage` is true when the primary is on that list. A catalog without quota diagnostics leaves all targets unknown. Unknown usage gives no evidence of spare capacity.
