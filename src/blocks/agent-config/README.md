# Agent configuration

The Agent configuration block keeps one set of instructions, skills and MCP servers for every coding agent you use.
Keep them in their own folder and enable the block in that folder's `.forge/config.yaml`.

```yaml
blocks:
  agent-config:
    source:
      builtin: forge/agent-config
```

`agent-config.yaml` in the same folder names what each agent gets:

```yaml
schemaVersion: forge.agent-config/1
profile:
  name: personal
  dataRule: discount
  harnesses: [claude, codex]
  instructions: [instructions/shared/behavior.md]
  skills: [skills/*]
  mcp: mcp/servers.json
```

Keep each kind of file in its own folder: `instructions/`, `skills/`, `mcp/`, `routing/`, `workflows/`, `hooks/` and `secrets/`.

`forge setup check` checks the folder and compares the result with your home folder. It writes nothing.

- `files` lists each instruction file. Your copy is `missing`, `same`, `different` or `unreadable`. A linked file counts as unreadable.
- `servers` lists the MCP servers each agent would get. They are not compared with your settings yet.
- `skills` lists the skills the folder holds.
- `variables` lists the environment variables that remote MCP servers need. Forge does not read their values.
- `unsupported` lists the agents that get no MCP servers from this folder.

The check fails if a file contains a secret. Write a reference such as `secret://personal/docs` instead.
