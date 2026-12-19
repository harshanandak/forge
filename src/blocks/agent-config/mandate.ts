export const FORGE_MANDATE = `# FORGE MANDATE

In repositories with .forge/config.yaml, use Forge for scope, ownership, dependencies, decisions and progress. Keep issue context in issue comments.

- Read .agents/skills/forge-loop/SKILL.md first. Run forge skills sync if it is missing. Use forge <noun> <verb> --help --json for command contracts.
- Orient before acting. Check forge issue ready, forge issue show <id> and forge issue comments <id>. Stop on a scope or zone mismatch. Propose changes to existing decisions explicitly.
- Before filing or briefing work, fetch the default branch and check its history, open issues, pull requests, lanes and claims. Comment on existing work instead of duplicating it.
- Set FORGE_SESSION and claim the issue with forge issue claim <id>. Record purpose, acceptance criteria, constraints, edge cases and exclusions before implementing or delegating. Delegates must return evidence.
- Recheck the claim lease before release, closure or irreversible work. Respect human checkpoints.
- Before pushing or declaring completion, comment on the claimed issue or close it with a receipt. Record the summary, decisions, artifacts and next steps at each stage exit.
- Use Forge device memory for durable preferences and references. Verify recalled facts before relying on them.`;
